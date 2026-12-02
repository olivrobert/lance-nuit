// What opening a run writes, in order: the snapshots and the journal events a
// new run, a resumed run, a run a crash left behind and a composed child resumed
// on its own leave in the runs database before the first step runs. A snapshot
// commits with the journal events that trace it, in that order, so the order is
// part of the contract, not an implementation detail.

import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { builtinRegistries } from "../../../tests/builtin-registries.ts";
import { readRunRowOf, readRunState } from "../../../tests/runs-db.ts";
import { buildPipelineContext } from "../../definition/pipeline/context.js";
import { NULL_RUN_OUTPUT } from "../../execution/run-output.js";
import { loadOrCreateRun } from "../../execution/step/load-or-create-run.js";
import { executeRunSteps, stepLoopDeps } from "../../execution/step/step-loop.js";
import type { RunJournalEvent } from "../../run/journal.js";
import type { PersistedRun } from "../../run/persisted.js";
import { openAttempt } from "../../run/record/attempt-lifecycle.js";
import { writable } from "../../run/record/run.js";
import { readRunEvents } from "../../run/record/run-journal.js";
import { selectExplicitRun } from "../../run/record/run-selection.js";
import { abortRun, finalizeRun, stopRun, updateStep } from "../../run/record/run-transitions.js";
import { allocateRunDir } from "../../run/record/stores/run-storage.js";
import { SqliteRunStore } from "../../run/record/stores/sqlite-run-store.js";
import type { PipelineContext } from "../../shared/language/context.js";

/** Every snapshot and journal write a store receives, interleaved. */
type Write = string;

/** Records each commit: its snapshot, then the events it carries. */
class RecordingStore extends SqliteRunStore {
  readonly writes: Write[];

  constructor(context: PipelineContext, writes: Write[]) {
    super({ context });
    this.writes = writes;
  }

  override saveAt(run: PersistedRun, logDir: string | null, events: readonly RunJournalEvent[] = []): void {
    this.writes.push(`snapshot ${run.status}`, ...events.map((event) => event.type));
    super.saveAt(run, logDir, events);
  }

  override append(runId: string, event: RunJournalEvent): void {
    this.writes.push(event.type);
    super.append(runId, event);
  }
}

function recordingStores(context: PipelineContext, writes: Write[]) {
  const store = new RecordingStore(context, writes);
  return { stateStore: store, eventStore: store };
}

function pipelineFile(root: string, name = "p"): string {
  const path = join(root, `${name}.ts`);
  writeFileSync(
    path,
    `export default ({ pipeline, actionStep }) => pipeline(${JSON.stringify(name)})
  .add(actionStep({ id: "a", name: "a", run: () => {}, describe: "a", rerunOnResume: true }))
  .add(actionStep({ id: "b", name: "b", run: () => {}, describe: "b", rerunOnResume: true }))
  .build();`,
  );
  return path;
}

interface Fixture {
  root: string;
  ctx: PipelineContext;
  path: string;
  dir: string;
}

function fixture(prefix: string, ticket: string): Fixture {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const ctx = buildPipelineContext({ ...builtinRegistries(), cwd: root, ticket });
  const path = pipelineFile(root);
  const dir = allocateRunDir("p", ticket, ctx);
  return { root, ctx, path, dir };
}

/** Open the run at `dir` through recording stores; returns the run and its writes. */
async function open(
  f: Fixture,
  ticket: string,
  extra: { allowUnmetered?: boolean; maxCostUsd?: number; budgetApproved?: boolean; ctx?: PipelineContext } = {},
) {
  const writes: Write[] = [];
  const ctx = extra.ctx ?? f.ctx;
  const { run, resumed } = await loadOrCreateRun({
    pipelinePath: f.path,
    ticket,
    runDir: f.dir,
    fresh: false,
    context: ctx,
    ...recordingStores(ctx, writes),
    allowUnmetered: extra.allowUnmetered,
    maxCostUsd: extra.maxCostUsd,
    budgetApproved: extra.budgetApproved,
    worktree: false,
  });
  return { run, resumed, writes };
}

const snapshotAt = (dir: string) => readRunState(dir)!;
const journalTypes = (dir: string) => readRunEvents(dir).map((event) => event.type);

test("opening a new run writes its snapshot, then journals the start", async () => {
  const f = fixture("open-new-", "T-new");
  const { run, writes } = await open(f, "T-new", { maxCostUsd: 3, budgetApproved: true });

  expect(writes).toEqual(["snapshot RUNNING", "run.started"]);
  const snapshot = snapshotAt(f.dir);
  expect(snapshot).toMatchObject({
    schemaVersion: 2,
    runId: basename(f.dir),
    status: "RUNNING",
    max_cost_usd: 3,
    rootRunId: basename(f.dir),
    budgetScopeId: basename(f.dir),
    worktree: false,
    cwd: f.root,
  });
  // `--budget` on a fresh top-level run only sets its ceiling: no overrun to approve.
  expect(snapshot.budget_approved).toBeUndefined();
  expect(snapshot.allow_unmetered).toBeUndefined();
  expect(snapshot.steps.map((step) => [step.id, step.status])).toEqual([
    ["a", "pending"],
    ["b", "pending"],
  ]);
  expect(run.steps.every((step) => step.attempts.length === 0)).toBe(true);
});

test("an explicit directory whose name is the id of a run stored elsewhere is refused, never adopted", async () => {
  const first = fixture("open-clash-a-", "T-clash");
  await open(first, "T-clash");
  const other = fixture("open-clash-b-", "T-clash");
  const clashing = { ...other, dir: join(other.root, basename(first.dir)) };

  await expect(open(clashing, "T-clash")).rejects.toThrow(`already belongs to`);
  expect(readRunState(first.dir)?.cwd).toBe(first.root);
});

test("opening a new authorized run journals the authorization after the start", async () => {
  const f = fixture("open-new-unmetered-", "T-newu");
  const { run, writes } = await open(f, "T-newu", { allowUnmetered: true });

  expect(writes).toEqual(["snapshot RUNNING", "run.started", "run.unmetered.authorized"]);
  expect(run.allow_unmetered).toBe(true);
  expect(snapshotAt(f.dir).allow_unmetered).toBe(true);
});

test("resuming an interrupted run rewrites the snapshot as running, then journals the resume", async () => {
  const f = fixture("open-interrupted-", "T-int");
  const { run } = await open(f, "T-int");
  updateStep(run, run.steps[0]!, "done");
  abortRun(run, "SIGINT");
  expect(snapshotAt(f.dir).status).toBe("ABORTED");
  const before = journalTypes(f.dir);

  const { run: resumed, writes } = await open(f, "T-int");

  expect(writes).toEqual(["snapshot RUNNING", "run.resumed"]);
  expect(journalTypes(f.dir)).toEqual([...before, "run.resumed"]);
  const snapshot = snapshotAt(f.dir);
  expect(snapshot.status).toBe("RUNNING");
  expect(snapshot.aborted).toBe(false);
  expect(snapshot.outcome).toBeUndefined();
  expect(snapshot.stopped_reason).toBeUndefined();
  expect(resumed.steps.map((step) => step.status)).toEqual(["done", "pending"]);
});

test("resuming after a crash during an attempt settles it in the one save, then journals the resume and the settled attempt", async () => {
  const f = fixture("open-crash-", "T-crash");
  const run = writable((await open(f, "T-crash")).run);
  const step = run.steps[0]!;
  updateStep(run, step, "running");
  openAttempt(run, step, { kind: "step", command: "" });

  const { run: resumed, writes } = await open(f, "T-crash");

  expect(writes).toEqual(["snapshot RUNNING", "run.resumed", "step.attempt.finished"]);
  expect(resumed.steps[0]!.attempts.map((attempt) => [attempt.status, attempt.interrupted])).toEqual([
    ["failed", true],
  ]);
  expect(snapshotAt(f.dir).steps[0]!.attempts).toMatchObject([{ attempt: 1, status: "failed", interrupted: true }]);
  // Loading it again finds the attempt closed: only the resume is recorded.
  const { writes: again } = await open(f, "T-crash");
  expect(again).toEqual(["snapshot RUNNING", "run.resumed"]);
});

test("reopening a passed run writes nothing and opens it read-only", async () => {
  const f = fixture("open-terminal-", "T-pass");
  const { run } = await open(f, "T-pass");
  for (const step of run.steps) updateStep(run, step, "done");
  finalizeRun(run, {});
  const bytes = readRunRowOf(f.dir)?.stateJson;

  const { run: reopened, writes } = await open(f, "T-pass");

  expect(writes).toEqual([]);
  expect(reopened.status).toBe("PASS");
  expect(reopened.readOnly).toBe(true);
  expect(readRunRowOf(f.dir)?.stateJson).toBe(bytes);
});

test("reopening a passed run from another place keeps the place it ran from", async () => {
  const f = fixture("open-terminal-moved-", "T-moved");
  const { run } = await open(f, "T-moved");
  for (const step of run.steps) updateStep(run, step, "done");
  finalizeRun(run, {});
  const elsewhere = mkdtempSync(join(tmpdir(), "open-terminal-moved-wt-"));
  const ctx = buildPipelineContext({ ...builtinRegistries(), cwd: elsewhere, ticket: "T-moved" });

  const { writes } = await open(f, "T-moved", { ctx });

  expect(writes).toEqual([]);
  expect(snapshotAt(f.dir)).toMatchObject({ status: "PASS", cwd: f.root });
});

test("reopening a finished run that did not pass from another place records the new place without journaling a resume", async () => {
  const f = fixture("open-terminal-failed-moved-", "T-fmoved");
  const { run } = await open(f, "T-fmoved");
  for (const step of run.steps) updateStep(run, step, "done");
  stopRun(run, run.steps[1]!, "stopped at the last step");
  finalizeRun(run, {});
  expect(snapshotAt(f.dir).status).toBe("STOPPED");
  const elsewhere = mkdtempSync(join(tmpdir(), "open-terminal-failed-moved-wt-"));
  const ctx = buildPipelineContext({ ...builtinRegistries(), cwd: elsewhere, ticket: "T-fmoved" });

  const { writes } = await open(f, "T-fmoved", { ctx });

  expect(writes).toEqual(["snapshot STOPPED"]);
  expect(snapshotAt(f.dir)).toMatchObject({ status: "STOPPED", cwd: elsewhere });
});

test("resuming with a new authorization saves once, then journals the resume and the authorization", async () => {
  const f = fixture("open-authorize-", "T-auth");
  const { run } = await open(f, "T-auth");
  abortRun(run, "SIGINT");

  const { run: resumed, writes } = await open(f, "T-auth", { allowUnmetered: true });

  expect(writes).toEqual(["snapshot RUNNING", "run.resumed", "run.unmetered.authorized"]);
  expect(resumed.allow_unmetered).toBe(true);
  // Applied once: the next resume finds it persisted and journals nothing new.
  const { writes: again } = await open(f, "T-auth", { allowUnmetered: true });
  expect(again).toEqual(["snapshot RUNNING", "run.resumed"]);
});

test("a composed child resumed on its own with --run keeps its lineage and refuses an authorization its scope withheld", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-child-run-"));
  const ctx = buildPipelineContext({ ...builtinRegistries(), cwd: root, ticket: "C-1" });
  const childPath = pipelineFile(root, "child");
  const dir = allocateRunDir("child", "C-1", ctx);
  const { run: child } = await loadOrCreateRun({
    pipelinePath: childPath,
    ticket: "C-1",
    runDir: dir,
    fresh: false,
    context: ctx,
    maxCostUsd: 2,
    parentRunId: "parent-1",
    parentNodeId: "node",
    rootRunId: "root-1",
    budgetScopeId: "root-1",
    budgetApproved: true,
    worktree: false,
  });
  expect(child.budget_approved).toBe(true);
  updateStep(child, child.steps[0]!, "done");
  abortRun(child, "SIGTERM");

  // What the entry point does for `--run <id>`: a strict selection, then the boot.
  const explicit = selectExplicitRun("child", "C-1", basename(dir), ctx);
  const writes: Write[] = [];
  const { run: resumed } = await loadOrCreateRun({
    pipelinePath: childPath,
    ticket: "C-1",
    runDir: explicit.dir,
    fresh: false,
    context: ctx,
    ...recordingStores(ctx, writes),
    allowUnmetered: true,
    strictSnapshot: explicit.strictSnapshot,
    worktree: false,
  });
  explicit.commit();

  expect(writes).toEqual(["snapshot RUNNING", "run.resumed"]);
  expect(resumed).toMatchObject({
    status: "RUNNING",
    parentRunId: "parent-1",
    parentNodeId: "node",
    rootRunId: "root-1",
    budgetScopeId: "root-1",
    max_cost_usd: 2,
    budget_approved: true,
  });
  expect(resumed.allow_unmetered).toBeUndefined();
  expect(resumed.steps.map((step) => step.status)).toEqual(["done", "pending"]);
});

test("a composed child records the worktree its parent runs in", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-child-worktree-"));
  pipelineFile(root, "child");
  const parentPath = join(root, "parent.ts");
  writeFileSync(
    parentPath,
    `export default ({ pipeline, runPipeline }) => pipeline("parent")
  .add(runPipeline({ id: "call", name: "Call", pipeline: "./child.ts" }))
  .build();`,
  );
  const ctx = buildPipelineContext({ ...builtinRegistries(), cwd: root, ticket: "W-1" });
  const previous = process.env.RUNNER_IN_WORKTREE;
  // The worktree boot step sets the flag after its `chdir`, and the entry point
  // passes the same answer to the parent's boot.
  process.env.RUNNER_IN_WORKTREE = "1";
  try {
    const { run: parent } = await loadOrCreateRun({
      pipelinePath: parentPath,
      ticket: "W-1",
      runDir: join(root, `parent-run-${basename(root)}`),
      fresh: true,
      context: ctx,
      worktree: true,
    });
    finalizeRun(parent, await executeRunSteps(parent, { resuming: false }, stepLoopDeps(NULL_RUN_OUTPUT), ctx));
    expect(parent.status).toBe("PASS");
    const ref = parent.steps[0]!.orchestration!.children[0]!;
    const child = readRunState(ref.runId!)!;
    expect(child).toMatchObject({ worktree: true, cwd: root, parentRunId: parent.runId });
  } finally {
    if (previous === undefined) delete process.env.RUNNER_IN_WORKTREE;
    else process.env.RUNNER_IN_WORKTREE = previous;
  }
});

test("the opening says whether it resumed: a new run, then the same run reopened, live or terminal", async () => {
  const f = fixture("open-resumed-", "T-res");
  const created = await open(f, "T-res");
  expect(created.resumed).toBe(false);

  const live = await open(f, "T-res");
  expect(live.resumed).toBe(true);
  expect(live.run.runId).toBe(created.run.runId);

  for (const step of live.run.steps) updateStep(live.run, step, "done");
  finalizeRun(live.run, {});
  const terminal = await open(f, "T-res");
  expect(terminal).toMatchObject({ resumed: true, run: { status: "PASS", readOnly: true } });
});

test("the opening records the location its caller gives, never the worktree flag of the environment", async () => {
  const f = fixture("open-location-", "T-loc");
  const previous = process.env.RUNNER_IN_WORKTREE;
  process.env.RUNNER_IN_WORKTREE = "1";
  try {
    await loadOrCreateRun({ pipelinePath: f.path, ticket: "T-loc", runDir: f.dir, context: f.ctx, worktree: false });
    expect(snapshotAt(f.dir).worktree).toBe(false);
    await loadOrCreateRun({ pipelinePath: f.path, ticket: "T-loc", runDir: f.dir, context: f.ctx, worktree: true });
    expect(snapshotAt(f.dir).worktree).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.RUNNER_IN_WORKTREE;
    else process.env.RUNNER_IN_WORKTREE = previous;
  }
});
