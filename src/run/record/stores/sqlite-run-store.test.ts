import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunsDb, readRunEventRows, readRunLock, readRunRow } from "../../db/index.js";
import type { RunJournalEvent } from "../../journal.js";
import type { PersistedRun } from "../../persisted.js";
import { runMetrics } from "../run-metrics.js";
import { SqliteRunStore } from "./sqlite-run-store.js";

let db: Database;
let cwd: string;

beforeEach(() => {
  db = openRunsDb({ path: ":memory:" });
  cwd = mkdtempSync(join(tmpdir(), "sqlite-run-store-"));
});

afterEach(() => {
  db.close();
});

function state(runId: string, extra: Partial<PersistedRun> = {}): PersistedRun {
  return {
    schemaVersion: 2,
    runId,
    name: "dev",
    pipeline: "dev",
    ticket: "T-1",
    status: "RUNNING",
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:01.000Z",
    steps: [{ id: "a", status: "done", retries: 0, control: { duration_ms: 5, total_cost_usd: 0.5 } }],
    ...extra,
  };
}

const started = (runId: string): RunJournalEvent =>
  ({ ts: "2026-11-28T00:00:00.000Z", type: "run.started", runId, pipeline: "dev", ticket: "T-1" }) as RunJournalEvent;

const store = (options: { metrics?: boolean; cwd?: string } = {}) =>
  new SqliteRunStore({ db, cwd: options.cwd ?? cwd, ...(options.metrics ? { metrics: runMetrics } : {}) });

test("a saved snapshot loads back, with the figures the store computes beside it", () => {
  const runs = store({ metrics: true });
  runs.saveAt(state("r1", { status: "PASS" }), join(cwd, "r1"));

  expect(runs.load("r1")).toMatchObject({ runId: "r1", status: "PASS", steps: [{ id: "a", status: "done" }] });
  expect(readRunRow(db, "r1")).toMatchObject({
    projectRoot: realpathSync(cwd),
    logDir: join(realpathSync(cwd), "r1"),
    isLatest: false,
    metrics: { costUsd: 0.5, durationMs: 1000 },
  });
  expect(runs.load("absent")).toBeNull();
});

test("a store without figures keeps the ones already stored", () => {
  store({ metrics: true }).saveAt(state("r1"), null);
  store().save(state("r1", { status: "FAIL" }));
  expect(readRunRow(db, "r1")).toMatchObject({ status: "FAIL", metrics: { costUsd: 0.5 } });
});

test("the log directory is recorded through its symlinks, and kept by a save that names none", () => {
  const target = join(cwd, "clone", "r1");
  mkdirSync(target, { recursive: true });
  symlinkSync(join(cwd, "clone"), join(cwd, "worktree-link"));
  const runs = store();
  runs.saveAt(state("r1"), join(cwd, "worktree-link", "r1"));
  runs.save(state("r1", { status: "PASS" }));

  expect(readRunRow(db, "r1")?.logDir).toBe(realpathSync(target));
  expect(runs.runIdAt(join(cwd, "worktree-link", "r1"))).toBe("r1");
});

test("saveWithEvents commits the snapshot and its events together, or neither", () => {
  const runs = store();
  runs.saveWithEvents(state("r1"), [started("r1")]);
  expect(runs.read("r1").map((event) => event.type)).toEqual(["run.started"]);

  // An event the journal cannot take (here, a payload JSON refuses) aborts the
  // whole commit: the snapshot does not move without its events.
  const broken = { ...started("r1"), type: "run.finished", cycle: 1n } as unknown as RunJournalEvent;
  expect(() => runs.saveWithEvents(state("r1", { status: "PASS" }), [started("r1"), broken])).toThrow();
  expect(runs.load("r1")?.status).toBe("RUNNING");
  expect(readRunEventRows(db, "r1")).toHaveLength(1);
});

test("insertAt records a new run with its lock and its latest selection, in one commit", () => {
  const runs = store();
  const holder = { pid: process.pid, pidStart: null, nonce: "n" };
  runs.insertAt(state("old"), join(cwd, "old"), [], { latest: true, lock: holder });
  runs.insertAt(state("new"), join(cwd, "new"), [started("new")], { latest: true, lock: holder });

  expect(runs.readLatest("dev", "T-1")).toMatchObject({ kind: "valid", run: { runId: "new", isLatest: true } });
  expect(readRunRow(db, "old")?.isLatest).toBe(false);
  expect(readRunLock(db, "new")).toMatchObject({ pid: process.pid, nonce: "n" });
  expect(runs.read("new").map((event) => event.type)).toEqual(["run.started"]);
  expect(runs.loadLatest("dev", "T-1")?.runId).toBe("new");
});

test("readStored judges a damaged row instead of hiding it", () => {
  const runs = store();
  runs.save(state("r1"));
  db.query("UPDATE runs SET state_json = ? WHERE run_id = ?").run('{"schemaVersion":99}', "r1");

  expect(runs.readStored("r1")).toMatchObject({ kind: "incompatible" });
  expect(runs.readStored("ghost")).toMatchObject({ kind: "absent" });
  expect(runs.load("r1")).toBeNull();
});

test("listSnapshots lists the runs of the store's project only, by ticket when asked", () => {
  const runs = store();
  runs.saveAt(state("a"), join(cwd, "a"));
  runs.saveAt(state("b", { ticket: "T-2", updatedAt: "2026-11-28T00:00:09.000Z" }), join(cwd, "b"));
  store({ cwd: mkdtempSync(join(tmpdir(), "sqlite-run-store-other-")) }).save(state("elsewhere"));

  expect(runs.listSnapshots().map((snapshot) => snapshot.state.runId)).toEqual(["b", "a"]);
  expect(runs.listSnapshots("T-1")).toMatchObject([{ state: { runId: "a" }, logDir: join(realpathSync(cwd), "a") }]);
});

test("the journal keeps unknown and invalid entries apart from the contracted events", () => {
  const runs = store();
  runs.save(state("r1"));
  runs.append("r1", started("r1"));
  runs.append("r1", { ts: "t", type: "not.contracted" } as unknown as RunJournalEvent);
  runs.append("r1", { ts: "t", type: "step.attempt.started" } as unknown as RunJournalEvent);

  expect(runs.read("r1").map((event) => event.type)).toEqual(["run.started"]);
  expect(runs.readJournal("r1")).toMatchObject({ skipped: 0, invalid: 1, unknown: 1 });
});

test("an append for a run the database does not hold is reported, never thrown", () => {
  expect(() => store().append("ghost", started("ghost"))).not.toThrow();
});
