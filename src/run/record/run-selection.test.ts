import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetRun, readRunRowOf, runLockPid, type SeedRunOptions, seedRun } from "../../../tests/runs-db.ts";
import type { PipelineContext } from "../../shared/language/context.js";
import type { PersistedRun } from "../persisted.js";
import { discardedResumeNotice, resolveExplicitRunDir, selectExplicitRun } from "./run-selection.js";
import { pipelineRunsDir, resolveRunSelection, wouldResumeLatest } from "./stores/run-storage.js";

function fixtureContext(): PipelineContext {
  const cwd = mkdtempSync(join(tmpdir(), "run-selection-"));
  return { cwd, config: { specPath: ".lance-nuit/work-items" } } as unknown as PipelineContext;
}

function writeRun(
  context: PipelineContext,
  pipeline: string,
  ticket: string,
  runId: string,
  state: Record<string, unknown>,
  options: Omit<SeedRunOptions, "cwd" | "specPath"> = {},
): string {
  forgetRun(runId);
  return seedRun({ schemaVersion: 2, runId, name: pipeline, pipeline, ticket, ...state } as PersistedRun, {
    cwd: context.cwd,
    specPath: context.config.specPath,
    ...options,
  }).logDir;
}

const ABORTED_LOT_RUN = {
  status: "ABORTED",
  aborted: true,
  outcome: { phase: "implement-lots", reason: "SIGINT", logPath: null, resumable: false },
  steps: [
    { id: "plan", status: "done" },
    { id: "implement-lots", status: "aborted" },
    { id: "create-mr", status: "pending" },
  ],
};

const isLatest = (runId: string) => readRunRowOf(runId)?.isLatest;

test("run-selection: --run selects the named run's directory", () => {
  const context = fixtureContext();
  const runDir = writeRun(context, "feature", "DEMO-1", "run-abort", ABORTED_LOT_RUN);

  expect(resolveExplicitRunDir("feature", "DEMO-1", "run-abort", context)).toBe(runDir);
});

test("--run takes the run lock and refuses a run held by a live runner", () => {
  const context = fixtureContext();
  // `process.ppid` is alive and is not us: the same shape as a second runner
  // holding the run (a worktree sharing its project with the main clone).
  writeRun(context, "feature", "DEMO-1", "run-abort", ABORTED_LOT_RUN, { lock: { pid: process.ppid } });

  expect(() => resolveExplicitRunDir("feature", "DEMO-1", "run-abort", context)).toThrow(
    /already held by another runner process \(pid \d+\)/,
  );
});

test("--run claims the lock so a second process cannot write the same run", () => {
  const context = fixtureContext();
  const runDir = writeRun(context, "feature", "DEMO-1", "run-abort", ABORTED_LOT_RUN, { lock: { pid: 2147483646 } });

  expect(resolveExplicitRunDir("feature", "DEMO-1", "run-abort", context)).toBe(runDir);
  expect(runLockPid("run-abort")).toBe(process.pid);
});

test("an implicit resume of a latest held by a live runner fails instead of starting over", () => {
  const context = fixtureContext();
  const live = {
    status: "RUNNING",
    steps: [
      { id: "plan", status: "done" },
      { id: "build", status: "pending" },
    ],
  };
  writeRun(context, "feature", "DEMO-1", "run-live", live, { latest: true });

  expect(wouldResumeLatest("feature", "DEMO-1", false, context)).toBe(true);
  expect(wouldResumeLatest("feature", "DEMO-1", true, context)).toBe(false);

  // Held by a live runner: starting over would replay paid work, so the operator
  // decides. The invocation still counts as a resume, so the clean-tree guard does
  // not mask the held error with an unrelated one.
  writeRun(context, "feature", "DEMO-1", "run-live", live, { latest: true, lock: { pid: process.ppid } });
  expect(wouldResumeLatest("feature", "DEMO-1", false, context)).toBe(true);
  expect(() => resolveRunSelection("feature", "DEMO-1", false, context)).toThrow(
    /held by another runner process \(pid \d+\).*--run.*--fresh/,
  );
  expect(readdirSync(pipelineRunsDir("feature", "DEMO-1", context))).toEqual(["run-live"]);
  expect(isLatest("run-live")).toBe(true);
});

test("an implicit resume claims the latest run's lock and reports whether it took it", () => {
  const context = fixtureContext();
  const runDir = writeRun(
    context,
    "feature",
    "DEMO-1",
    "run-resume",
    { status: "RUNNING", steps: [{ id: "plan", status: "pending" }] },
    { latest: true },
  );

  expect(resolveRunSelection("feature", "DEMO-1", false, context)).toMatchObject({
    kind: "resume",
    dir: runDir,
    acquiredRunLock: true,
  });
  expect(runLockPid("run-resume")).toBe(process.pid);
  // Re-entrant: this process already owns it.
  expect(resolveRunSelection("feature", "DEMO-1", false, context)).toMatchObject({ acquiredRunLock: false });
});

test("run-storage rejects reserved pipeline names before path normalization", () => {
  const context = fixtureContext();

  for (const name of [".", ".."]) {
    expect(() => pipelineRunsDir(name, "DEMO-1", context)).toThrow(/Invalid pipeline name/);
  }
});

test("--run makes the selected run latest only once committed", () => {
  const context = fixtureContext();
  writeRun(context, "feature", "DEMO-1", "run-neuf", { steps: [{ id: "plan", status: "pending" }] }, { latest: true });
  writeRun(context, "feature", "DEMO-1", "run-abort", ABORTED_LOT_RUN);

  const selection = selectExplicitRun("feature", "DEMO-1", "run-abort", context);
  expect(isLatest("run-neuf")).toBe(true);
  selection.commit();

  expect(isLatest("run-abort")).toBe(true);
  expect(isLatest("run-neuf")).toBe(false);
});

test("--run: a run that is not stored is not found", () => {
  const context = fixtureContext();
  writeRun(context, "feature", "DEMO-1", "run-abort", ABORTED_LOT_RUN);

  expect(() => resolveExplicitRunDir("feature", "DEMO-1", "absent", context)).toThrow(/not found/);
});

test("--run: a run of another project is not found", () => {
  const context = fixtureContext();
  writeRun(context, "feature", "DEMO-1", "run-elsewhere", ABORTED_LOT_RUN);

  expect(() => resolveExplicitRunDir("feature", "DEMO-1", "run-elsewhere", fixtureContext())).toThrow(/not found/);
});

test("--run: a run id that is not a plain name is refused", () => {
  const context = fixtureContext();
  writeRun(context, "feature", "DEMO-1", "run-abort", ABORTED_LOT_RUN);

  expect(() => resolveExplicitRunDir("feature", "DEMO-1", "../other-pipeline/run-abort", context)).toThrow(
    /invalid run identity/,
  );
});

test("--run: a finished run has nothing to resume", () => {
  const context = fixtureContext();
  writeRun(context, "feature", "DEMO-1", "run-finished", {
    status: "PASS",
    steps: [
      { id: "plan", status: "done" },
      { id: "create-mr", status: "skipped" },
    ],
  });

  expect(() => resolveExplicitRunDir("feature", "DEMO-1", "run-finished", context)).toThrow(/no remaining step/);
});

test("--run resumes a run whose only missing piece is the verdict", () => {
  // Crash between the last step snapshot and finalizeRun: nothing left to
  // execute, but the run still owes its verdict. Automatic resume accepts it,
  // so the explicit path must too.
  const running = fixtureContext();
  const runningDir = writeRun(running, "feature", "DEMO-1", "run-crash", {
    status: "RUNNING",
    steps: [
      { id: "plan", status: "done" },
      { id: "create-mr", status: "skipped" },
    ],
  });
  expect(resolveExplicitRunDir("feature", "DEMO-1", "run-crash", running)).toBe(runningDir);

  const aborted = fixtureContext();
  const abortedDir = writeRun(aborted, "feature", "DEMO-1", "run-sigint", {
    status: "ABORTED",
    aborted: true,
    outcome: { phase: "create-mr", reason: "SIGINT", logPath: null, resumable: true },
    steps: [
      { id: "plan", status: "done" },
      { id: "create-mr", status: "done" },
    ],
  });
  expect(resolveExplicitRunDir("feature", "DEMO-1", "run-sigint", aborted)).toBe(abortedDir);
});

test("--run reads what is left from the snapshot alone: a step the journal finished is still owed", () => {
  // The journal is a trace: a `done` it holds beyond the snapshot is never read
  // back, so the notice counts the step the snapshot owes.
  const context = fixtureContext();
  const runDir = writeRun(
    context,
    "feature",
    "DEMO-1",
    "run-dead",
    {
      status: "RUNNING",
      outcome: { phase: "create-mr", reason: null, logPath: null, resumable: false },
      steps: [
        { id: "plan", status: "done" },
        { id: "create-mr", status: "running" },
      ],
    },
    {
      latest: true,
      events: [{ ts: "2026-09-05T08:00:00.000Z", type: "step.status.changed", stepId: "create-mr", status: "done" }],
    },
  );

  expect(discardedResumeNotice("feature", "DEMO-1", context)).toContain("1 step(s) remained");
  expect(resolveExplicitRunDir("feature", "DEMO-1", "run-dead", context)).toBe(runDir);
});

test("--run rejects a snapshot whose persisted identity differs from the one named", () => {
  const context = fixtureContext();
  writeRun(context, "feature", "DEMO-1", "run-mismatch", {
    pipeline: "other-pipeline",
    ticket: "OTHER-1",
    steps: [{ id: "plan", status: "pending" }],
  });

  expect(() => resolveExplicitRunDir("feature", "DEMO-1", "run-mismatch", context)).toThrow(
    /snapshot identity mismatch/,
  );
});

test("a latest run its outcome opted out of resuming is announced with the --run that reaches it", () => {
  const context = fixtureContext();
  writeRun(context, "feature", "DEMO-1", "run-abort", ABORTED_LOT_RUN, { latest: true });

  const notice = discardedResumeNotice("feature", "DEMO-1", context);

  expect(notice).toContain("--run run-abort");
  expect(notice).toContain("interrupted manually");
  expect(notice).toContain("2 step(s)");
});

test("no warning is emitted for resumable or completed latest runs: validates the contract", () => {
  const context = fixtureContext();
  writeRun(
    context,
    "feature",
    "DEMO-1",
    "run-ok",
    {
      status: "FAIL",
      steps: [
        { id: "plan", status: "done" },
        { id: "implement", status: "failed" },
      ],
    },
    { latest: true },
  );
  expect(discardedResumeNotice("feature", "DEMO-1", context)).toBeUndefined();

  const other = fixtureContext();
  writeRun(
    other,
    "feature",
    "DEMO-2",
    "run-finished",
    { status: "PASS", steps: [{ id: "plan", status: "done" }] },
    {
      latest: true,
    },
  );
  expect(discardedResumeNotice("feature", "DEMO-2", other)).toBeUndefined();
});

test("a damaged latest snapshot fails without creating a run or moving latest", () => {
  const context = fixtureContext();
  writeRun(context, "feature", "DEMO-1", "run-damaged", ABORTED_LOT_RUN, {
    latest: true,
    rawState: JSON.stringify({ schemaVersion: 2, runId: "run-damaged", pipeline: "feature", ticket: "DEMO-1" }),
  });

  expect(() => wouldResumeLatest("feature", "DEMO-1", false, context)).toThrow(/malformed run snapshot/);
  expect(() => resolveRunSelection("feature", "DEMO-1", false, context)).toThrow(/malformed run snapshot/);
  expect(isLatest("run-damaged")).toBe(true);
  expect(readdirSync(pipelineRunsDir("feature", "DEMO-1", context))).toEqual(["run-damaged"]);
});

test("an incompatible latest snapshot fails, while --fresh deliberately starts over", () => {
  const context = fixtureContext();
  const runDir = writeRun(context, "feature", "DEMO-1", "run-old", ABORTED_LOT_RUN, {
    latest: true,
    rawState: JSON.stringify({ schemaVersion: 99, runId: "run-old", pipeline: "feature", ticket: "DEMO-1" }),
  });

  expect(() => resolveRunSelection("feature", "DEMO-1", false, context)).toThrow(/unsupported schema version/);
  const fresh = resolveRunSelection("feature", "DEMO-1", true, context);
  expect(fresh.kind).toBe("new");
  expect(fresh.dir).not.toBe(runDir);
  // The new run becomes latest with its first save, not with its directory.
  expect(isLatest("run-old")).toBe(true);
});

test("an invalid explicit selection preserves the existing latest target", () => {
  const context = fixtureContext();
  writeRun(context, "feature", "DEMO-1", "run-live", ABORTED_LOT_RUN, { latest: true });
  forgetRun("run-broken");

  expect(() => resolveExplicitRunDir("feature", "DEMO-1", "run-broken", context)).toThrow(/not found/);
  expect(isLatest("run-live")).toBe(true);
});

test("selectExplicitRun: a finished run has nothing to resume", () => {
  const context = fixtureContext();
  const runDir = writeRun(context, "feature", "DEMO-1", "run-finished", {
    status: "PASS",
    steps: [
      { id: "plan", status: "done" },
      { id: "create-mr", status: "done" },
    ],
  });

  expect(runDir).toContain("run-finished");
  expect(() => selectExplicitRun("feature", "DEMO-1", "run-finished", context)).toThrow(/no remaining step/);
});
