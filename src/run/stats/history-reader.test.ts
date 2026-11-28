import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregateHistory, filterHistory, type HistoryEntry, type HistoryRun } from "./history-aggregate.js";
import { readHistoryRuns, readRunBranches, summarizeHistory } from "./history-reader.js";
import { seedRuns } from "./test-harness.js";

const SPEC_PATH = ".lance-nuit/work-items";

function project(): string {
  return mkdtempSync(join(tmpdir(), "history-reader-"));
}

/** A database of its own: run ids are unique across the whole table. */
function database(): { env: NodeJS.ProcessEnv } {
  return { env: { LANCENUIT_DB: join(project(), "runs.sqlite") } };
}

const at = (cwd: string) => ({ cwd, specPath: SPEC_PATH });
const ids = (runs: readonly HistoryRun[]): string[] => runs.map((run) => run.entry.runId);
const pass = (createdAt: string, updatedAt = createdAt) => ({ status: "PASS", createdAt, updatedAt });

function entry(overrides: Partial<HistoryEntry> & { runId: string }): HistoryEntry {
  return {
    pipeline: "feature",
    ticket: "PROJ-1",
    parentRunId: null,
    status: "PASS",
    startedAt: "2026-01-10T10:00:00.000Z",
    endedAt: "2026-01-10T10:05:00.000Z",
    durationMs: 300_000,
    failPhase: null,
    totals: { in: 100, out: 20, cacheRead: 0, cacheWrite: 0 },
    profiles: {},
    branch: null,
    commit: null,
    ...overrides,
  };
}

function run(
  overrides: Partial<HistoryEntry> & { runId: string },
  spend: HistoryRun["spend"] = { estimated: false, lowerBound: false },
): HistoryRun {
  return { entry: entry(overrides), spend, location: at("/nowhere") };
}

test("readHistoryRuns: a database not created yet reads as empty and is not created", () => {
  const path = join(project(), "absent", "runs.sqlite");

  expect(readHistoryRuns(at(project()), {}, { env: { LANCENUIT_DB: path } })).toEqual([]);
  expect(readRunBranches(project(), { env: { LANCENUIT_DB: path } }).size).toBe(0);
  expect(existsSync(path)).toBe(false);
});

test("readHistoryRuns: the project's rows only, newest first, with the figures their columns hold", () => {
  const cwd = project();
  const db = database();
  seedRuns(
    [
      { runId: "old", project: cwd, state: pass("2026-01-01T00:00:00.000Z"), costUsd: 1, durationMs: 60_000 },
      {
        runId: "recent",
        project: cwd,
        state: { ...pass("2026-02-01T00:00:00.000Z", "2026-02-01T01:00:00.000Z"), ticket: "PROJ-2" },
        costUsd: 2.5,
        costEstimated: true,
        costUnknown: true,
        durationMs: 3_600_000,
        tokens: { in: 10, out: 5, cacheRead: 3, cacheWrite: 1 },
        branch: "feat/x",
        commitSha: "abc1234",
      },
      { runId: "elsewhere", project: project(), state: pass("2026-03-01T00:00:00.000Z"), costUsd: 9 },
    ],
    db.env,
  );

  const runs = readHistoryRuns(at(cwd), {}, db);

  expect(ids(runs)).toEqual(["recent", "old"]);
  expect(runs[0]?.entry).toEqual({
    runId: "recent",
    pipeline: "feature",
    ticket: "PROJ-2",
    parentRunId: null,
    status: "PASS",
    startedAt: "2026-02-01T00:00:00.000Z",
    endedAt: "2026-02-01T01:00:00.000Z",
    durationMs: 3_600_000,
    failPhase: null,
    totals: { in: 10, out: 5, cacheRead: 3, cacheWrite: 1 },
    profiles: {},
    branch: "feat/x",
    commit: "abc1234",
  });
  expect(runs[0]?.spend).toEqual({ usd: 2.5, estimated: true, lowerBound: true });
  expect(runs[1]?.entry.totals).toBeNull();
});

test("readHistoryRuns: a run the history alone kept counts, with its recorded status and no snapshot read", () => {
  const cwd = project();
  const db = database();
  seedRuns(
    [
      {
        runId: "imported",
        project: cwd,
        historyOnly: true,
        state: { status: "FAIL", createdAt: "2025-06-01T00:00:00.000Z", outcome: { phase: "tests" } },
        costUsd: 0.75,
      },
    ],
    db.env,
  );

  const [imported] = readHistoryRuns(at(cwd), {}, db);

  expect(imported?.read).toBeUndefined();
  expect(imported?.entry).toMatchObject({ status: "FAIL", failPhase: "tests" });
  expect(imported?.spend.usd).toBe(0.75);
});

test("readHistoryRuns: a run no process holds any more reads as interrupted, as every reader shows it", () => {
  const cwd = project();
  const db = database();
  seedRuns(
    [{ runId: "dead", project: cwd, state: { status: "RUNNING", createdAt: "2026-01-01T00:00:00.000Z" } }],
    db.env,
  );

  const [dead] = readHistoryRuns(at(cwd), {}, db);

  expect(dead?.read?.interrupted).toBe(true);
  expect(dead?.entry.status).toBe("ABORTED");
});

test("readHistoryRuns: pipeline, work item and start window narrow the rows in SQL", () => {
  const cwd = project();
  const db = database();
  seedRuns(
    [
      { runId: "a", project: cwd, pipeline: "feature", state: { ...pass("2026-01-10T00:00:00.000Z"), ticket: "P-1" } },
      { runId: "b", project: cwd, pipeline: "bugfix", state: { ...pass("2026-01-12T00:00:00.000Z"), ticket: "P-2" } },
      { runId: "c", project: cwd, pipeline: "feature", state: { ...pass("2026-01-14T00:00:00.000Z"), ticket: "P-2" } },
      { runId: "undated", project: cwd, pipeline: "feature", state: { status: "PASS" } },
    ],
    db.env,
  );

  expect(ids(readHistoryRuns(at(cwd), { pipeline: "feature" }, db))).toEqual(["c", "a", "undated"]);
  expect(ids(readHistoryRuns(at(cwd), { ticket: "P-2" }, db))).toEqual(["c", "b"]);
  // An undated run cannot be placed in the window: it is left out.
  expect(ids(readHistoryRuns(at(cwd), { sinceMs: Date.parse("2026-01-11T00:00:00.000Z") }, db))).toEqual(["c", "b"]);
});

test("readHistoryRuns: several projects in one read, each run tagged with the location it belongs to", () => {
  const first = project();
  const second = project();
  const db = database();
  seedRuns(
    [
      { runId: "one", project: first, state: pass("2026-01-01T00:00:00.000Z") },
      { runId: "two", project: second, state: pass("2026-01-02T00:00:00.000Z") },
    ],
    db.env,
  );

  const runs = readHistoryRuns([at(first), at(second)], {}, db);

  expect(runs.map((found) => [found.entry.runId, found.location.cwd])).toEqual([
    ["two", second],
    ["one", first],
  ]);
  expect(readHistoryRuns([])).toEqual([]);
});

test("readHistoryRuns: per-profile spend comes from the snapshot's steps, the work-item folder from the logs", () => {
  const cwd = project();
  const logDir = join(cwd, SPEC_PATH, "PROJ-9.archive", "runs", "feature", "r");
  mkdirSync(logDir, { recursive: true });
  const db = database();
  const usage = { input_tokens: 10, output_tokens: 4, cache_read_tokens: 0, cache_creation_tokens: 0 };
  seedRuns(
    [
      {
        runId: "r",
        project: cwd,
        logDir,
        state: {
          ...pass("2026-01-01T00:00:00.000Z"),
          steps: [
            { id: "plan", status: "done", retries: 0, profile: "planner", usage, control: { total_cost_usd: 0.5 } },
            { id: "code", status: "done", retries: 0, profile: "coder", usage, control: { total_cost_usd: 1 } },
            { id: "fix", status: "done", retries: 0, profile: "coder", usage },
            { id: "lint", status: "done", retries: 0, profile: "coder" },
          ],
        },
      },
    ],
    db.env,
  );

  const [found] = readHistoryRuns(at(cwd), {}, db);

  expect(found?.folder).toBe("PROJ-9.archive");
  expect(found?.entry.profiles).toEqual({
    planner: { steps: 1, tokens: { in: 10, out: 4, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.5 },
    coder: { steps: 2, tokens: { in: 20, out: 8, cacheRead: 0, cacheWrite: 0 }, costUsd: 1 },
  });
});

test("readRunBranches: the branch each run finished on, runs without one left out", () => {
  const cwd = project();
  const db = database();
  seedRuns(
    [
      { runId: "with", project: cwd, branch: "feat/a" },
      { runId: "without", project: cwd },
    ],
    db.env,
  );

  expect([...readRunBranches(cwd, db)]).toEqual([["with", "feat/a"]]);
});

test("summarizeHistory: reports the nested runs the same filter would have kept", () => {
  const cwd = project();
  const db = database();
  seedRuns(
    [
      { runId: "parent", project: cwd, pipeline: "feature", state: pass("2026-01-01T00:00:00.000Z") },
      {
        runId: "child",
        project: cwd,
        pipeline: "feature",
        state: { ...pass("2026-01-01T00:01:00.000Z"), parentRunId: "parent" },
      },
      {
        runId: "other-child",
        project: cwd,
        pipeline: "bugfix",
        state: { ...pass("2026-01-01T00:02:00.000Z"), parentRunId: "elsewhere" },
      },
    ],
    db.env,
  );

  const { runs, aggregate } = summarizeHistory(at(cwd), { pipeline: "feature" }, db);

  expect(ids(runs)).toEqual(["parent"]);
  // Only the `feature` child counts: the summary must explain itself, not the table.
  expect(aggregate.childrenSkipped).toBe(1);
});

test("filterHistory: drops nested runs by default because the parent already counts them", () => {
  const runs = [run({ runId: "parent" }), run({ runId: "child", parentRunId: "parent" })];

  expect(ids(filterHistory(runs))).toEqual(["parent"]);
  expect(filterHistory(runs, { includeChildren: true })).toHaveLength(2);
});

test("filterHistory: --failures keeps every run that did not pass", () => {
  const runs = [
    run({ runId: "a", status: "PASS" }),
    run({ runId: "b", status: "FAIL" }),
    run({ runId: "c", status: "ABORTED" }),
  ];

  expect(ids(filterHistory(runs, { failuresOnly: true }))).toEqual(["b", "c"]);
});

test("aggregateHistory: sums tokens and per-pipeline status without inventing a cost", () => {
  const aggregate = aggregateHistory([
    run({ runId: "a", pipeline: "feature", status: "PASS" }, { usd: 1.5, estimated: false, lowerBound: false }),
    run(
      { runId: "b", pipeline: "feature", status: "FAIL", failPhase: "implement" },
      { usd: 0.5, estimated: false, lowerBound: false },
    ),
    run({ runId: "c", pipeline: "bugfix", status: "PASS", durationMs: null }),
  ]);

  expect(aggregate.runs).toBe(3);
  expect(aggregate.byStatus).toEqual({ PASS: 2, FAIL: 1 });
  expect(aggregate.costUsd).toBeCloseTo(2);
  // The third run reported no amount: it is reported as unpriced instead of
  // counted as free.
  expect(aggregate.costMissing).toBe(1);
  expect(aggregate.costEstimated).toBe(0);
  expect(aggregate.tokens).toEqual({ in: 300, out: 60, cacheRead: 0, cacheWrite: 0 });
  expect(aggregate.byPipeline.feature).toMatchObject({ runs: 2, durationMs: 600_000, durationSamples: 2 });
  expect(aggregate.byPipeline.feature?.costUsd).toBeCloseTo(2);
  expect(aggregate.byPipeline.bugfix).toMatchObject({ costMissing: 1, durationSamples: 0 });
  expect(aggregate.byFailPhase).toEqual({ implement: 1 });
  expect(aggregate.firstStartedAt).toBe("2026-01-10T10:00:00.000Z");
});

test("aggregateHistory: an estimated figure and a lower bound are counted apart", () => {
  const aggregate = aggregateHistory([
    run({ runId: "a" }, { usd: 2, estimated: false, lowerBound: false }),
    run({ runId: "b" }, { usd: 1, estimated: true, lowerBound: false }),
    run({ runId: "c" }, { usd: 1, estimated: true, lowerBound: true }),
  ]);

  expect(aggregate.costUsd).toBeCloseTo(4);
  expect(aggregate.costEstimated).toBe(2);
  expect(aggregate.costUnderCounted).toBe(1);
  expect(aggregate.byPipeline.feature?.costUnderCounted).toBe(1);
});

test("aggregateHistory: per-profile totals accumulate across runs", () => {
  const aggregate = aggregateHistory([
    run({
      runId: "a",
      profiles: { coder: { steps: 2, tokens: { in: 10, out: 5, cacheRead: 0, cacheWrite: 0 }, costUsd: 1 } },
    }),
    run({
      runId: "b",
      profiles: { coder: { steps: 1, tokens: { in: 4, out: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.5 } },
    }),
  ]);

  expect(aggregate.byProfile.coder).toEqual({
    steps: 3,
    tokens: { in: 14, out: 6, cacheRead: 0, cacheWrite: 0 },
    costUsd: 1.5,
  });
});
