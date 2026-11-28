import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScanRecord } from "../scan-record.js";
import { openRunsDb } from "./connection.js";
import {
  backupRunsDb,
  previewRunsPurge,
  purgeRuns,
  type RunsPurgeCriteria,
  rebindProjectRoot,
} from "./runs-maintenance.js";
import {
  appendRunEventRows,
  claimRunLock,
  markLatest,
  readRunLock,
  readRunRow,
  type RunRowWrite,
  upsertRun,
} from "./runs-table.js";
import { listScans, writeStoredScan } from "./sqlite-scan-store.js";

const OLD = "2026-01-01T00:00:00.000Z";
const RECENT = "2026-11-27T00:00:00.000Z";
const CUTOFF_MS = Date.parse("2026-06-01T00:00:00.000Z");
const FINISHED = ["PASS", "FAIL", "STOPPED", "ABORTED", "SUPERSEDED"];
const alive = () => true;
const dead = () => false;

let db: Database;
let dirs: string[] = [];

beforeEach(() => {
  db = openRunsDb({ path: ":memory:" });
});

afterEach(() => {
  db.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ln-db-ops-"));
  dirs.push(dir);
  return dir;
}

interface RunSpec {
  readonly root?: string;
  readonly status?: string;
  readonly updatedAt?: string;
  readonly parent?: string;
  readonly ticket?: string;
  readonly pipeline?: string;
}

function row(runId: string, spec: RunSpec = {}): RunRowWrite {
  const root = spec.root ?? "/work/app";
  return {
    runId,
    projectRoot: root,
    projectName: root.split("/").pop()!,
    logDir: `${root}/.lance-nuit/work-items/T-1/runs/dev/${runId}`,
    stateJson: JSON.stringify({
      runId,
      pipeline: spec.pipeline ?? "dev",
      ticket: spec.ticket ?? "T-1",
      status: spec.status ?? "PASS",
      createdAt: spec.updatedAt ?? OLD,
      updatedAt: spec.updatedAt ?? OLD,
      cwd: `${root}/sub`,
      steps: [],
      ...(spec.parent ? { parentRunId: spec.parent } : {}),
    }),
  };
}

function seed(runId: string, spec: RunSpec = {}, options: { latest?: boolean; events?: number } = {}): void {
  upsertRun(db, row(runId, spec), "replace");
  if (options.latest) markLatest(db, runId);
  const events = Array.from({ length: options.events ?? 0 }, (_, index) => ({
    ts: OLD,
    type: "step.started",
    payloadJson: JSON.stringify({ ts: OLD, type: "step.started", index }),
  }));
  appendRunEventRows(db, runId, events);
}

function lock(runId: string, pid: number): void {
  expect(claimRunLock(db, runId, { pid, pidStart: null, nonce: `n-${pid}` }, dead).kind).toBe("acquired");
}

function scan(scanId: string, root: string, record: Partial<ScanRecord>): void {
  writeStoredScan(db, {
    scanId,
    projectRoot: root,
    projectName: root.split("/").pop()!,
    record: {
      version: 1,
      pipeline: "fix-bugs",
      provider: "jira",
      project: "DEMO",
      queue: "ready",
      startedAt: OLD,
      finishedAt: null,
      limit: 2,
      discovered: null,
      tickets: {},
      abort: null,
      ...record,
    },
  });
}

function count(table: string): number {
  return db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;
}

function runIds(): string[] {
  return db
    .query<{ run_id: string }, []>("SELECT run_id FROM runs ORDER BY run_id")
    .all()
    .map((raw) => raw.run_id);
}

describe("backupRunsDb", () => {
  test("copies every table, the frames still in the WAL included, into a readable database", () => {
    const dir = tempDir();
    const writer = openRunsDb({ path: join(dir, "runs.sqlite") });
    try {
      writer.exec("PRAGMA wal_autocheckpoint = 0");
      upsertRun(writer, row("r1"), "replace");
      appendRunEventRows(writer, "r1", [{ ts: OLD, type: "x", payloadJson: "{}" }]);
      const reader = openRunsDb({ path: join(dir, "runs.sqlite"), readonly: true });
      try {
        backupRunsDb(reader, join(dir, "copy.sqlite"));
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
    const copy = new Database(join(dir, "copy.sqlite"), { readonly: true });
    try {
      expect(copy.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(copy.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
      expect(copy.query("SELECT run_id, status FROM runs").all()).toEqual([{ run_id: "r1", status: "PASS" }]);
      expect(copy.query("SELECT COUNT(*) AS n FROM run_events").get()).toEqual({ n: 1 });
    } finally {
      copy.close();
    }
  });

  test("refuses a target that already holds data", () => {
    const target = join(tempDir(), "taken.sqlite");
    writeFileSync(target, "not a database");
    expect(() => backupRunsDb(db, target)).toThrow();
  });
});

describe("rebindProjectRoot", () => {
  const remap = { from: "/work/app", to: "/home/me/app" };

  function seedProject(): void {
    seed("r1", {}, { latest: true });
    seed("r0", { status: "FAIL" });
    seed("nested", { root: "/work/app/sub", pipeline: "lint" }, { latest: true });
    seed("sibling", { root: "/work/apple" }, { latest: true });
    scan("s1", "/work/app", {});
    scan("s2", "/work/apple", {});
  }

  test("moves the roots, names, log directories, cwd and scans, nested projects included, keeping latest", () => {
    seedProject();
    expect(rebindProjectRoot(db, remap, dead)).toEqual({ kind: "rebound", runs: 3, scans: 1 });
    const moved = readRunRow(db, "r1")!;
    expect(moved.projectRoot).toBe("/home/me/app");
    expect(moved.projectName).toBe("app");
    expect(moved.logDir).toBe("/home/me/app/.lance-nuit/work-items/T-1/runs/dev/r1");
    expect(JSON.parse(moved.stateJson).cwd).toBe("/home/me/app/sub");
    expect(moved.isLatest).toBe(true);
    expect(readRunRow(db, "nested")).toMatchObject({ projectRoot: "/home/me/app/sub", projectName: "sub" });
    expect(readRunRow(db, "sibling")!.projectRoot).toBe("/work/apple");
    expect(listScans(db, "/home/me/app").map((stored) => stored.scanId)).toEqual(["s1"]);
    expect(listScans(db, "/work/apple").map((stored) => stored.scanId)).toEqual(["s2"]);
  });

  test("is idempotent: a second call moves nothing and changes nothing", () => {
    seedProject();
    rebindProjectRoot(db, remap, dead);
    const before = db.query("SELECT * FROM runs ORDER BY run_id").all();
    expect(rebindProjectRoot(db, remap, dead)).toEqual({ kind: "rebound", runs: 0, scans: 0 });
    expect(db.query("SELECT * FROM runs ORDER BY run_id").all()).toEqual(before);
  });

  test("moves nothing when the new root already selects a latest run of the same pipeline", () => {
    seedProject();
    seed("there", { root: "/home/me/app" }, { latest: true });
    const before = db.query("SELECT * FROM runs ORDER BY run_id").all();
    expect(rebindProjectRoot(db, remap, dead)).toEqual({
      kind: "conflict",
      conflicts: [{ ticket: "T-1", pipeline: "dev", projectRoot: "/home/me/app" }],
    });
    expect(db.query("SELECT * FROM runs ORDER BY run_id").all()).toEqual(before);
    expect(listScans(db, "/work/app").map((stored) => stored.scanId)).toEqual(["s1"]);
  });

  test("moves nothing while a live runner holds one of the runs", () => {
    seedProject();
    lock("r0", 4242);
    expect(rebindProjectRoot(db, remap, alive)).toEqual({ kind: "held", runIds: ["r0"] });
    expect(readRunRow(db, "r1")!.projectRoot).toBe("/work/app");
    expect(rebindProjectRoot(db, remap, dead).kind).toBe("rebound");
  });
});

describe("purgeRuns", () => {
  const criteria = (extra: Partial<RunsPurgeCriteria> = {}): RunsPurgeCriteria => ({
    statuses: FINISHED,
    beforeMs: CUTOFF_MS,
    isAlive: dead,
    ...extra,
  });

  test("removes old finished runs with their journal and dead lock, and keeps the others", () => {
    seed("old-pass", {}, { events: 3 });
    lock("old-pass", 4242);
    seed("old-running", { status: "RUNNING", ticket: "T-2" });
    seed("old-unknown", { status: "UNKNOWN", ticket: "T-3" });
    seed("recent", { updatedAt: RECENT, ticket: "T-4" });
    seed("no-date", { updatedAt: "yesterday", ticket: "T-5" });

    const purge = purgeRuns(db, criteria());

    expect(purge).toMatchObject({ runs: 1, events: 3, scans: 0, projectRoots: ["/work/app"] });
    expect(purge.logDirs).toEqual([
      { runId: "old-pass", logDir: "/work/app/.lance-nuit/work-items/T-1/runs/dev/old-pass" },
    ]);
    expect(runIds()).toEqual(["no-date", "old-running", "old-unknown", "recent"]);
    expect(count("run_events")).toBe(0);
    expect(readRunLock(db, "old-pass")).toBeNull();
  });

  test("never removes a run a live process holds, nor the lineage around it", () => {
    seed("parent");
    seed("child", { parent: "parent" });
    lock("child", 4242);
    expect(purgeRuns(db, criteria({ isAlive: alive })).runs).toBe(0);
    expect(runIds()).toEqual(["child", "parent"]);
  });

  test("removes a lineage whole or not at all", () => {
    seed("parent");
    seed("child", { parent: "parent", status: "RUNNING" });
    seed("done-parent", { ticket: "T-2" });
    seed("done-child", { parent: "done-parent", ticket: "T-2" });
    seed("orphan", { parent: "gone", ticket: "T-3" });
    expect(purgeRuns(db, criteria()).runs).toBe(3);
    expect(runIds()).toEqual(["child", "parent"]);
  });

  test("keeps the statuses left out of the criteria", () => {
    seed("pass");
    seed("fail", { status: "FAIL", ticket: "T-2" });
    purgeRuns(db, criteria({ statuses: ["PASS", "SUPERSEDED"] }));
    expect(runIds()).toEqual(["fail"]);
  });

  test("stays within the projects asked for, or the projects gone from the disk", () => {
    seed("a", { root: "/work/a" });
    seed("b", { root: "/work/b" });
    seed("c", { root: "/work/c" });
    purgeRuns(db, criteria({ projectRoots: ["/work/a"] }));
    expect(runIds()).toEqual(["b", "c"]);
    purgeRuns(db, criteria({ projectGone: (root) => root === "/work/c" }));
    expect(runIds()).toEqual(["b"]);
  });

  test("removes the old finished scans and keeps the unfinished ones", () => {
    scan("old-done", "/work/app", { finishedAt: OLD });
    scan("old-open", "/work/app", { finishedAt: null });
    scan("recent", "/work/app", { startedAt: RECENT, finishedAt: RECENT });
    scan("elsewhere", "/work/b", { finishedAt: OLD });
    expect(purgeRuns(db, criteria({ projectRoots: ["/work/app"] })).scans).toBe(1);
    expect(listScans(db).map((stored) => stored.scanId)).toEqual(["recent", "old-open", "elsewhere"]);
  });

  test("the preview reports what the purge removes and writes nothing", () => {
    seed("old-pass", {}, { events: 2 });
    seed("old-running", { status: "RUNNING", ticket: "T-2" });
    scan("old-done", "/work/app", { finishedAt: OLD });
    const changes = db.query<{ n: number }, []>("SELECT total_changes() AS n");
    const before = changes.get()!.n;
    const preview = previewRunsPurge(db, criteria());
    expect(changes.get()!.n).toBe(before);
    expect(runIds()).toEqual(["old-pass", "old-running"]);
    expect(purgeRuns(db, criteria())).toEqual(preview);
  });
});
