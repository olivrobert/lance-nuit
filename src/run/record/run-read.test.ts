import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { forgetRun, readStoredRun, type SeedRunOptions, seedRun } from "../../../tests/runs-db.ts";
import type { PersistedRun } from "../persisted.js";
import { closeRun, isClosureCurrent, reopenRun } from "./closure.js";
import {
  hasWorkItemRuns,
  lastFeedEvent,
  listWorkItemLatestRuns,
  listWorkItemRootRuns,
  readChildRun,
  readListedRun,
  readRun,
  readRunHistory,
} from "./run-read.js";

/** Above `pid_max` on every supported platform: the lock is unambiguously stale. */
const DEAD_PID = 2147483646;

const LOCATION = { cwd: "/nowhere", specPath: "work-items" };

const JOURNAL = [
  { ts: "2026-09-05T08:00:00.000Z", type: "step.attempt.started", stepId: "coder", attempt: 1, kind: "step" },
  {
    ts: "2026-09-05T08:05:00.000Z",
    type: "step.attempt.finished",
    stepId: "coder",
    attempt: 1,
    kind: "step",
    status: "done",
    control: { duration_ms: 4000, total_cost_usd: 0.4 },
  },
  { ts: "2026-09-05T08:05:01.000Z", type: "step.status.changed", stepId: "coder", status: "done" },
  { ts: "2026-09-05T08:05:02.000Z", type: "not.a.contract.event" },
];

/** A runner that died with `coder` running. Its journal and feed run ahead of
 *  the snapshot: no reader may take a status or a figure from them. Returns its
 *  log directory, named after the run. */
function runningRun(
  state: Partial<PersistedRun> = {},
  options: Pick<SeedRunOptions, "lock" | "events" | "rawState"> = { events: JOURNAL },
): string {
  const dir = mkdtempSync(join(tmpdir(), "run-read-"));
  const runId = state.runId ?? basename(dir);
  forgetRun(runId);
  seedRun(
    {
      schemaVersion: 2,
      name: "feature",
      pipeline: "feature",
      runId,
      status: "RUNNING",
      steps: [
        { id: "plan", status: "done", retries: 0 },
        {
          id: "coder",
          status: "running",
          retries: 0,
          control: { duration_ms: 1000, total_cost_usd: 0.1 },
          attempts: [
            {
              attempt: 1,
              kind: "step",
              status: "running",
              started_at: "2026-09-05T08:00:00.000Z",
              log_path: "steps/coder/attempt-001/output.log",
            },
          ],
        },
        { id: "review", status: "pending", retries: 0 },
      ],
      ...state,
    } as PersistedRun,
    { cwd: dir, logDir: dir, ...options },
  );
  writeFileSync(
    join(dir, "feed.jsonl"),
    `${JSON.stringify({ ts: "2026-09-05T08:05:02.000Z", type: "agent.output", text: "a live-feed line" })}\n`,
  );
  return dir;
}

const statuses = (state: PersistedRun | undefined) => state?.steps.map((step) => [step.id, step.status]);

const SNAPSHOT_STATUSES = [
  ["plan", "done"],
  ["coder", "running"],
  ["review", "pending"],
];

test("readRun: a run whose runner died is read from its snapshot as is, whatever its journal says", () => {
  const dir = runningRun({}, { events: JOURNAL, lock: { pid: DEAD_PID } });

  const run = readRun(dir, LOCATION);

  expect(run).toMatchObject({ runDir: dir, status: "ABORTED", interrupted: true });
  expect(statuses(run?.state)).toEqual(SNAPSHOT_STATUSES);
  expect(run?.state.steps[1]?.control?.total_cost_usd).toBe(0.1);
  expect(run?.state.steps[1]?.attempts).toMatchObject([{ attempt: 1, status: "running" }]);
});

test("readRun: a run a live runner holds is read from its snapshot", () => {
  const dir = runningRun({}, { lock: { pid: process.ppid } });

  const run = readRun(dir, LOCATION);

  expect(run).toMatchObject({ status: "RUNNING", interrupted: false });
  expect(statuses(run?.state)).toEqual(SNAPSHOT_STATUSES);
});

test("readRun: a composed child is held through the run that composed it", () => {
  const parentDir = runningRun({}, { lock: { pid: process.ppid } });
  const childDir = runningRun({ parentRunId: basename(parentDir) }, {});

  expect(readRun(childDir, LOCATION)).toMatchObject({ status: "RUNNING", interrupted: false });
  forgetRun(basename(parentDir));
  expect(readRun(childDir, LOCATION)).toMatchObject({ status: "ABORTED", interrupted: true });
});

test("readRun: a run with a verdict reads its stored status", () => {
  const dir = runningRun({ status: "FAIL" });

  const run = readRun(dir, LOCATION);

  expect(run).toMatchObject({ status: "FAIL", interrupted: false });
  expect(statuses(run?.state)?.[1]).toEqual(["coder", "running"]);
});

test("readRun and readRunHistory: a run without journal costs the timeline only", () => {
  const dir = runningRun({}, { lock: { pid: DEAD_PID } });

  const run = readRun(dir, LOCATION);
  if (!run) throw new Error("fixture not readable");

  expect(run.status).toBe("ABORTED");
  expect(statuses(run.state)?.[1]).toEqual(["coder", "running"]);
  const history = readRunHistory(dir, run.state);
  expect(history.events).toEqual([]);
  expect(history.attempts.get("coder")).toMatchObject([{ attempt: 1, status: "running" }]);
});

test("readRun: a missing, malformed or version 1 snapshot reads as no run", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-read-"));
  expect(readRun(dir, LOCATION)).toBeNull();
  expect(
    readRun(runningRun({}, { rawState: JSON.stringify({ schemaVersion: 2, steps: "none" }) }), LOCATION),
  ).toBeNull();
  expect(readRun(runningRun({ schemaVersion: 1 as never }), LOCATION)).toBeNull();
});

test("readListedRun: a snapshot listed without its directory has no holder", () => {
  const dir = runningRun({}, { lock: { pid: process.ppid } });
  const { state } = readRun(dir, LOCATION) ?? {};
  if (!state) throw new Error("fixture not readable");

  const listed = readListedRun({ state }, LOCATION);

  expect(listed).toMatchObject({ runDir: "", status: "ABORTED", interrupted: true });
  expect(listed.state).toBe(state);
  expect(readListedRun({ state, runDir: dir }, LOCATION)).toMatchObject({ status: "RUNNING", state });
});

test("readRunHistory: attempts from the snapshot, contracted events from the journal", () => {
  const dir = runningRun();
  const { state } = readRun(dir, LOCATION) ?? {};
  if (!state) throw new Error("fixture not readable");

  const history = readRunHistory(dir, state);

  expect(history.attempts.get("coder")).toMatchObject([{ attempt: 1, status: "running" }]);
  expect(history.attempts.get("plan")).toEqual([]);
  expect(history.events.map((event) => event.type)).toEqual([
    "step.attempt.started",
    "step.attempt.finished",
    "step.status.changed",
  ]);
});

test("lastFeedEvent: the last line of the feed, never the journal", () => {
  const dir = runningRun();
  expect(lastFeedEvent(dir, 64 * 1024)).toMatchObject({ type: "agent.output" });
  rmSync(join(dir, "feed.jsonl"));
  expect(lastFeedEvent(dir, 64 * 1024)).toBeUndefined();
});

function createProjectRun(
  cwd: string,
  ticketRelDir: string,
  pipeline: string,
  runId: string,
  state: Partial<PersistedRun> = {},
  options: { latest?: boolean } = {},
): string {
  forgetRun(runId);
  return seedRun(
    {
      schemaVersion: 2,
      name: pipeline,
      pipeline,
      runId,
      status: "PASS",
      steps: [{ id: "plan", status: "done", retries: 0 }],
      ...state,
    },
    { cwd, logDir: join(cwd, "work-items", ticketRelDir, "runs", pipeline, runId), latest: options.latest },
  ).logDir;
}

test("readRun: populates logical identity, logDir, and hydrated closure", () => {
  const dir = runningRun({
    runId: "run-42",
    pipeline: "implement",
    ticket: "PROJ-42",
    status: "FAIL",
    updatedAt: "2026-09-05T09:00:00.000Z",
  });

  const beforeClose = readRun(dir, LOCATION);
  if (!beforeClose) throw new Error("fixture not readable");
  expect(beforeClose).toMatchObject({
    runId: "run-42",
    pipeline: "implement",
    ticket: "PROJ-42",
    logDir: dir,
    runDir: dir,
  });
  expect(beforeClose.closure).toBeUndefined();

  const fixedNow = new Date("2026-09-06T10:00:00.000Z");
  const written = closeRun(beforeClose, "alice", fixedNow);
  expect(written).toEqual({
    schemaVersion: 1,
    closedAt: "2026-09-06T10:00:00.000Z",
    closedBy: "alice",
    runUpdatedAt: "2026-09-05T09:00:00.000Z",
  });
  expect(isClosureCurrent(written, beforeClose.state)).toBe(true);

  const afterClose = readRun(dir, LOCATION);
  expect(afterClose?.closure).toEqual(written);

  // Fallback runId to directory basename when a listed PersistedRun omits runId.
  const noIdDir = mkdtempSync(join(tmpdir(), "run-read-noid-"));
  const noIdRun = readListedRun(
    {
      runDir: noIdDir,
      state: { name: "review", pipeline: "review", status: "PASS", steps: [] },
    },
    LOCATION,
  );
  expect(noIdRun.runId).toBe(basename(noIdDir));
  expect(noIdRun.logDir).toBe(noIdDir);
  expect(noIdRun.ticket).toBeUndefined();
});

test("closeRun and reopenRun: write, remove, and stay idempotent when not closed", () => {
  const dir = runningRun({ status: "FAIL", updatedAt: "2026-09-05T10:00:00.000Z" });
  const run = readRun(dir, LOCATION);
  if (!run) throw new Error("fixture not readable");

  expect(reopenRun(run)).toBe(false);

  const closure = closeRun(run, "bob", new Date("2026-09-05T11:00:00.000Z"));
  expect(readStoredRun(run.runId)?.closure).toEqual(closure);

  expect(reopenRun(run)).toBe(true);
  expect(readStoredRun(run.runId)?.closure).toBeUndefined();
  expect(reopenRun(run)).toBe(false);
});

test("closeRun refuses a run the database does not hold", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-read-unstored-"));
  const state: PersistedRun = { name: "p", pipeline: "p", status: "FAIL", steps: [] };
  expect(() => closeRun({ logDir: dir, state }, "bob")).toThrow("not in the runs database");
});

test("hasWorkItemRuns and listWorkItemLatestRuns: inspect and order latest runs across pipelines", () => {
  const cwd = mkdtempSync(join(tmpdir(), "run-read-proj-"));
  const location = { cwd, specPath: "work-items" };

  expect(hasWorkItemRuns(location, "PROJ-1")).toBe(false);

  createProjectRun(
    cwd,
    "PROJ-1",
    "spec",
    "r-spec-1",
    { ticket: "PROJ-1", updatedAt: "2026-09-05T08:00:00.000Z" },
    { latest: true },
  );
  createProjectRun(
    cwd,
    "PROJ-1",
    "impl",
    "r-impl-1",
    { ticket: "PROJ-1", createdAt: "2026-09-05T12:00:00.000Z" },
    { latest: true },
  );
  // A pipeline without a latest run is ignored by listWorkItemLatestRuns.
  createProjectRun(cwd, "PROJ-1", "qa", "r-qa-1", { ticket: "PROJ-1", updatedAt: "2026-09-05T15:00:00.000Z" });

  expect(hasWorkItemRuns(location, "PROJ-1")).toBe(true);

  const latest = listWorkItemLatestRuns(location, "PROJ-1");
  expect(latest.map((run) => [run.pipeline, run.runId])).toEqual([
    ["impl", "r-impl-1"],
    ["spec", "r-spec-1"],
  ]);

  // A sub-US ticket is its own key, whatever directory its runs live in.
  createProjectRun(
    cwd,
    "PROJ-1/US-01",
    "impl",
    "r-us1",
    { ticket: "PROJ-1-01", updatedAt: "2026-09-05T14:00:00.000Z" },
    { latest: true },
  );
  expect(hasWorkItemRuns(location, "PROJ-1-01")).toBe(true);
  expect(listWorkItemLatestRuns(location, "PROJ-1-01").map((run) => run.runId)).toEqual(["r-us1"]);
  // Another project with the same ticket sees none of them.
  const elsewhere = { cwd: mkdtempSync(join(tmpdir(), "run-read-other-")), specPath: "work-items" };
  expect(hasWorkItemRuns(elsewhere, "PROJ-1")).toBe(false);
});

test("listWorkItemRootRuns: excludes child runs and marks current on the newest latest run", () => {
  const cwd = mkdtempSync(join(tmpdir(), "run-read-roots-"));
  const location = { cwd, specPath: "work-items" };

  createProjectRun(cwd, "PROJ-2", "spec", "r-spec-old", {
    ticket: "PROJ-2",
    updatedAt: "2026-09-05T07:00:00.000Z",
  });
  createProjectRun(
    cwd,
    "PROJ-2",
    "spec",
    "r-spec-latest",
    { ticket: "PROJ-2", updatedAt: "2026-09-05T09:00:00.000Z" },
    { latest: true },
  );
  createProjectRun(
    cwd,
    "PROJ-2",
    "impl",
    "r-impl-latest",
    { ticket: "PROJ-2", updatedAt: "2026-09-05T11:00:00.000Z" },
    { latest: true },
  );
  // Child run composed by r-impl-latest must be excluded even if newer.
  createProjectRun(cwd, "PROJ-2", "sub", "r-child-1", {
    ticket: "PROJ-2",
    parentRunId: "r-impl-latest",
    updatedAt: "2026-09-05T12:00:00.000Z",
  });

  const roots = listWorkItemRootRuns(location, "PROJ-2");
  const byId = new Map(roots.map((run) => [run.runId, run.current]));

  expect(byId.size).toBe(3);
  expect(byId.has("r-child-1")).toBe(false);
  expect(byId.get("r-impl-latest")).toBe(true);
  expect(byId.get("r-spec-latest")).toBe(false);
  expect(byId.get("r-spec-old")).toBe(false);
});

test("readChildRun: resolves child runs on the same ticket and on another ticket", () => {
  const cwd = mkdtempSync(join(tmpdir(), "run-read-child-"));
  const location = { cwd, specPath: "work-items" };

  const parentDir = createProjectRun(cwd, "PROJ-3", "feature", "r-parent", {
    ticket: "PROJ-3",
    updatedAt: "2026-09-05T08:00:00.000Z",
  });
  createProjectRun(cwd, "PROJ-3", "review", "r-same-ticket", {
    ticket: "PROJ-3",
    parentRunId: "r-parent",
    status: "PASS",
  });
  createProjectRun(cwd, "PROJ-3/US-01", "us-impl", "r-other-ticket", {
    ticket: "PROJ-3-01",
    parentRunId: "r-parent",
    status: "FAIL",
  });

  const parent = readRun(parentDir, location);
  if (!parent) throw new Error("parent fixture not readable");

  const sameTicketChild = readChildRun(parent, { pipeline: "review", runId: "r-same-ticket" }, location);
  expect(sameTicketChild).toMatchObject({
    runId: "r-same-ticket",
    pipeline: "review",
    ticket: "PROJ-3",
    status: "PASS",
  });

  const otherTicketChild = readChildRun(
    parent,
    { pipeline: "us-impl", runId: "r-other-ticket", ticket: "PROJ-3-01" },
    location,
  );
  expect(otherTicketChild).toMatchObject({
    runId: "r-other-ticket",
    pipeline: "us-impl",
    ticket: "PROJ-3-01",
    status: "FAIL",
  });

  expect(readChildRun(parent, { pipeline: "review" }, location)).toBeNull();
  expect(readChildRun(parent, { pipeline: "../escape", runId: "r-same-ticket" }, location)).toBeNull();
  expect(readChildRun(parent, { pipeline: "review", runId: "../r-same-ticket" }, location)).toBeNull();
  expect(readChildRun(parent, { pipeline: "review", runId: "missing" }, location)).toBeNull();
});

test("readRunHistory(runRead): accepts a RunRead handle directly", () => {
  const dir = runningRun();
  const run = readRun(dir, LOCATION);
  if (!run) throw new Error("fixture not readable");

  const history = readRunHistory(run);

  expect(history.attempts.get("coder")).toMatchObject([{ attempt: 1, status: "running" }]);
  expect(history.events.map((event) => event.type)).toEqual([
    "step.attempt.started",
    "step.attempt.finished",
    "step.status.changed",
  ]);
});
