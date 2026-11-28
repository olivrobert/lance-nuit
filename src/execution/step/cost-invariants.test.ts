// Cost and attempt invariants of a run, pinned through the phases that move
// money: the attempt lifecycle, the cost gates, the step loop, the signal
// handler's closure, the resume seed and a composed child's reconciliation.
//
// The figures are binary fractions (0.125, 0.25, …) so every sum is exact: an
// equality below states an accounting rule, not a rounding accident.

import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinRegistries } from "../../../tests/builtin-registries.ts";
import { readRunState } from "../../../tests/runs-db.ts";
import type { AgentBackend, AgentBackendFactory, AgentSession } from "../../contracts/backends.ts";
import { AgentBackendRegistry } from "../../contracts/backends.ts";
import type { StepResult } from "../runners.ts";
import type { PipelineContext } from "../../shared/language/context.ts";
import type { PipelineStep } from "../../definition/definition.ts";
import type { PersistedPipelineChildRef } from "../../run/persisted.ts";
import type { Run, RunStep } from "../../run/record/run.ts";
import type { RunStepView } from "../../run/run.ts";
import { buildRunReport } from "../../entry/output/run-report.ts";
import { buildPipelineContext } from "../../definition/pipeline/context.ts";
import { costDecision, type RunBudget } from "../../run/record/budget.ts";
import {
  aggregateControl,
  chargeAttemptToLedger,
  chargeChildReconciliation,
  costIsLowerBound,
  expectAllowances,
  releaseAllowance,
  reserveAllowance,
  runSpend,
} from "../../run/record/cost-accounting.ts";
import { readRunEvents } from "../../run/record/run-journal.ts";
import { saveRun } from "../../run/record/run-repository.ts";
import { closeAttempt } from "../../run/record/attempt-closure.ts";
import { makeRunStep, type StepStateInput } from "../../run/record/run-step.ts";
import { abortRun, finalizeRun, reportLiveCost } from "../../run/record/run-transitions.ts";
import { createAbortScope } from "../abort.ts";
import { NULL_RUN_OUTPUT } from "../run-output.ts";
import { type OnFailureDeps, runOnFailure } from "./on-failure.ts";
import { childLaunchGate } from "./pipeline-orchestration-child.ts";
import { runAttempt, runTrackedAttempt } from "./step-attempt.ts";
import { admitStep } from "./step-admission.ts";
import { executeRunSteps, type StepLoopDeps } from "./step-loop.ts";
import { resolveOutcome } from "./step-outcome.ts";

// Captured and silenced: the warnings are part of what is pinned.
const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
afterEach(() => stderr.mockClear());

function warnings(): string[] {
  return stderr.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("Cost not computable"));
}

/** A run recorded as the runner opens it, so every gate can journal against it. */
function makeRun(steps: RunStep[], maxCost?: number): Run {
  const dir = mkdtempSync(join(tmpdir(), "cost-invariants-"));
  const run: Run = { name: "p", pipeline: "p", pipeline_path: "p.ts", run_dir: dir, max_cost_usd: maxCost, steps };
  saveRun(run);
  return run;
}

function bashStep(id: string, def: Partial<PipelineStep> = {}, state: StepStateInput = {}): RunStep {
  return makeRunStep({ id, name: id, command: `echo ${id}`, runner: "bash", ...def }, state);
}

function agentStep(id: string, state: StepStateInput = {}): RunStep {
  return makeRunStep({ id, name: id, command: "work", runner: "agent", backend: { id: "claude" } }, state);
}

function stepSpend(run: Run): number {
  return aggregateControl(run.steps).total_cost_usd ?? 0;
}

function eventsOf(run: Run, ...types: string[]): Array<Record<string, unknown>> {
  return (readRunEvents(run.run_dir) as unknown as Array<Record<string, unknown>>).filter((event) =>
    types.includes(event.type as string),
  );
}

/** Step loop dependencies whose attempts answer from a script, in order. */
function scriptedDeps(script: Array<Partial<StepResult> | ((step: RunStepView) => Partial<StepResult>)>): StepLoopDeps {
  let index = 0;
  return {
    executeStep: async (step) => {
      const entry = script[index++] ?? { ok: true };
      const r = typeof entry === "function" ? entry(step) : entry;
      return { output: "", ok: r.ok ?? true, stats: r.stats ?? { duration_ms: 1 }, ...r } as StepResult;
    },
    extractErrors: async () => ({ hasErrors: false, errors: "" }),
    runWithAgent: () => Promise.reject(new Error("no fix expected")),
    output: NULL_RUN_OUTPUT,
  };
}

const LOOP = { resuming: false } as const;

/* ------------------------------------------------------------------------- *
 * The ledger and the step totals.
 * ------------------------------------------------------------------------- */

test("every attempt the loop closes reaches the ledger and the step total by the same figure", async () => {
  const run = makeRun([bashStep("a", { on_failure: { max_retries: 1 } }), bashStep("b")], 10);
  const deps = scriptedDeps([
    { ok: false, failReason: "exit 1", stats: { duration_ms: 1, total_cost_usd: 0.125 } },
    { ok: true, stats: { duration_ms: 1, total_cost_usd: 0.25 } },
    { ok: true, stats: { duration_ms: 1, total_cost_usd: 0.5 } },
  ]);

  const outcome = await executeRunSteps(run, LOOP, deps, buildPipelineContext({}));

  expect(stepSpend(run)).toBe(0.875);
  expect(run.steps[0]!.attempts!.map((attempt) => attempt.control?.total_cost_usd)).toEqual([0.125, 0.25]);
  finalizeRun(run, outcome);
  expect(run.total_control?.total_cost_usd).toBe(0.875);
  expect(buildRunReport(run, outcome).budget?.spent).toBe(0.875);
});

test("a resumed run seeds its ledger with the spend its steps carry", async () => {
  const run = makeRun(
    [
      bashStep("a", {}, { status: "done", control: { duration_ms: 1, total_cost_usd: 0.75 } }),
      bashStep("b"),
      bashStep("c"),
    ],
    1,
  );
  const deps = scriptedDeps([{ ok: true, stats: { duration_ms: 1, total_cost_usd: 0.25 } }]);

  const outcome = await executeRunSteps(run, { resuming: true }, deps, buildPipelineContext({}));

  expect(outcome.budgetExceeded).toBe(true);
  expect(runSpend(run).usd).toBe(1);
  expect(run.steps[2]!.status).toBe("pending");
  expect(eventsOf(run, "run.budget.exceeded")).toEqual([
    expect.objectContaining({ stepId: "c", cumulativeUsd: 1, maxCostUsd: 1, estimated: false, remainingSteps: 1 }),
  ]);
});

// The ledger is seeded through `controlForRun`, which prefers a materialized
// total: it stands for spend the step totals do not carry.
test("a materialized run total seeds the ledger in place of the step totals", async () => {
  const run = makeRun([bashStep("a", {}, { status: "done" }), bashStep("b"), bashStep("c")], 1);
  run.total_control = { duration_ms: 1, total_cost_usd: 0.75 };
  const deps = scriptedDeps([{ ok: true, stats: { duration_ms: 1, total_cost_usd: 0.25 } }]);

  const outcome = await executeRunSteps(run, { resuming: true }, deps, buildPipelineContext({}));

  expect(outcome.budgetExceeded).toBe(true);
  // The charge dropped the materialized total; the steps alone say 0.25.
  expect(run.total_control).toBeUndefined();
  expect(stepSpend(run)).toBe(0.25);
});

test("a signal closes the killed attempt on the step total, not on the ledger, and the report shows the step total", async () => {
  const run = makeRun(
    [bashStep("z", {}, { status: "done", control: { duration_ms: 1, total_cost_usd: 0.25 } }), bashStep("a")],
    10,
  );
  const deps = scriptedDeps([
    () => {
      reportLiveCost(run, run.steps[1]!, 0.375);
      abortRun(run, "SIGINT");
      // The backend resolves while its process drains: this figure arrives after
      // the signal handler closed the attempt, and must be charged nowhere.
      return { ok: true, stats: { duration_ms: 1, total_cost_usd: 0.5 } };
    },
  ]);

  const outcome = await executeRunSteps(run, { resuming: true }, deps, buildPipelineContext({}));

  const killed = run.steps[1]!;
  expect(killed.attempts!.map((attempt) => [attempt.status, attempt.control?.total_cost_usd])).toEqual([
    ["aborted", 0.375],
  ]);
  expect(stepSpend(run)).toBe(0.625);
  finalizeRun(run, outcome);
  expect(run.status).toBe("ABORTED");
  expect(run.total_control?.total_cost_usd).toBe(0.625);
  // The report prints the step total, which holds the killed attempt the ledger
  // never saw.
  expect(buildRunReport(run, outcome).budget?.spent).toBe(0.625);
  // The next generation seeds from the step totals, so the estimate is counted.
  expect(runSpend(run).usd).toBe(0.625);
  expect(readRunState(run.run_dir)?.total_control?.total_cost_usd).toBe(0.625);
});

test("a composed child is charged to the parent ledger and the node total by the same difference", () => {
  const node = bashStep("node", {}, { status: "running" });
  const parent = makeRun([
    bashStep("a", {}, { status: "done", control: { duration_ms: 1, total_cost_usd: 0.25 } }),
    node,
  ]);
  const budget: RunBudget = { cumulative: 0.25 };
  const ref = {
    key: "c",
    kind: "main",
    pipeline: "child",
    status: "running",
    accountedCostUsd: 0,
  } as PersistedPipelineChildRef;
  const child = makeRun([bashStep("x", {}, { status: "done", control: { duration_ms: 1, total_cost_usd: 0.5 } })]);
  const reconcile = () => chargeChildReconciliation({ parent, step: node, ref, child, budget });

  expect(reconcile()).toBe(0.5);
  expect(budget.cumulative).toBe(0.75);
  expect(stepSpend(parent)).toBe(0.75);

  // A resumed child re-reports its whole history: only what it added is charged.
  child.steps[0]!.control = { duration_ms: 1, total_cost_usd: 0.625 };
  expect(reconcile()).toBe(0.125);
  expect(reconcile()).toBe(0);
  expect(budget.cumulative).toBe(0.875);
  expect(stepSpend(parent)).toBe(0.875);
  expect(eventsOf(parent, "pipeline.child.cost.reconciled").map((event) => event.deltaCostUsd)).toEqual([
    0.5, 0.125, 0,
  ]);
});

/* ------------------------------------------------------------------------- *
 * Unknown cost: a lower bound, and a stop only on evidence.
 * ------------------------------------------------------------------------- */

test("an unpriced attempt latches the run, warns once, and the next gate stops a capped run", async () => {
  const run = makeRun([bashStep("a"), bashStep("b")], 1);
  const deps = scriptedDeps([
    { ok: true, stats: { duration_ms: 1, cost_unknown: true, input_tokens: 100, model: "m-unpriced" } },
  ]);

  const outcome = await executeRunSteps(run, LOOP, deps, buildPipelineContext({}));

  expect(outcome.costUnaccounted).toBe(true);
  expect(outcome.costUnaccountedStop).toBe(true);
  expect(runSpend(run)).toMatchObject({ lowerBound: true });
  expect(runSpend(run).usd).toBeUndefined();
  expect(run.cost_unaccounted).toBe(true);
  expect(run.steps[1]!.status).toBe("pending");
  expect(warnings()).toHaveLength(1);
  expect(warnings()[0]).toContain("m-unpriced: no pricing entry");
  expect(eventsOf(run, "step.attempt.finished", "step.cost.unaccounted", "run.cost.unaccounted")).toEqual([
    expect.objectContaining({ type: "step.attempt.finished", stepId: "a" }),
    expect.objectContaining({ type: "step.cost.unaccounted", stepId: "a", model: "m-unpriced" }),
    expect.objectContaining({ type: "run.cost.unaccounted", stepId: "b", cumulativeUsd: 0, maxCostUsd: 1 }),
  ]);
  finalizeRun(run, outcome);
  expect(buildRunReport(run, outcome).budget).toEqual({ spent: 0, limit: 1, costUnknown: true });
});

test("a metered attempt that failed before reporting a figure is a lower bound, not a stop", async () => {
  const step = agentStep("a", { status: "running" });
  const run = makeRun([step], 1);
  const budget: RunBudget = { cumulative: 0 };

  await runAttempt(run, step, {
    command: "work",
    context: buildPipelineContext({ cwd: process.cwd() }),
    budget,
    executeStep: async () => ({ output: "", ok: false, failReason: "transport closed" }) as StepResult,
  });

  expect(step.control?.cost_unknown).toBe(true);
  // Nothing charged, nothing latched, nothing still held.
  expect(budget).toEqual({ cumulative: 0, allowances: new Map() });
  expect(run.cost_unaccounted).toBeUndefined();
  expect(costIsLowerBound(run)).toBe(true);
  expect(warnings()).toHaveLength(1);
  expect(warnings()[0]).toContain("no usage reported by the attempt");
  expect(warnings()[0]).toContain("the $1 ceiling is no longer guaranteed");
  expect(eventsOf(run, "step.cost.unaccounted")).toHaveLength(1);
});

test("an attempt the runner died in is settled unpriced on resume and does not stop the replay", async () => {
  // A fix pass is metered whatever the step runs, so the crash leaves `cost_unknown`.
  const step = bashStep("a", {}, { status: "running", attempts: [] });
  step.attempts = [
    {
      attempt: 1,
      kind: "fix",
      status: "running",
      started_at: new Date().toISOString(),
      log_path: "steps/a/attempt-001/output.log",
    },
  ];
  const run = makeRun([step], 1);

  // What opening the run does to an attempt left running (`run-opening.ts`).
  expect(closeAttempt(step, step.attempts[0]!, { status: "failed", interrupted: true })).toBeDefined();
  expect(step.attempts[0]).toMatchObject({ status: "failed", interrupted: true });
  expect(step.control?.cost_unknown).toBe(true);

  const deps = scriptedDeps([{ ok: true, stats: { duration_ms: 1, total_cost_usd: 0.25 } }]);
  const outcome = await executeRunSteps(
    run,
    { resuming: true, replayInterrupted: true },
    deps,
    buildPipelineContext({}),
  );

  expect(outcome.costUnaccounted).toBe(false);
  expect(runSpend(run).usd).toBe(0.25);
  expect(step.status).toBe("done");
  expect(run.cost_unaccounted).toBeUndefined();
  expect(costIsLowerBound(run)).toBe(true);
});

test("a live guard kill records both stops after the attempt's closure, in one order", async () => {
  const step = bashStep("a", {}, { status: "running" });
  const run = makeRun([step, bashStep("b")], 1);
  const budget: RunBudget = { cumulative: 0 };

  await runAttempt(run, step, {
    command: "echo a",
    context: buildPipelineContext({ cwd: process.cwd() }),
    budget,
    executeStep: async () =>
      ({
        output: "",
        ok: false,
        failReason: "process killed",
        budgetExceeded: true,
        costUnaccounted: true,
        stats: { duration_ms: 1, total_cost_usd: 0.125 },
      }) as StepResult,
  });

  expect(budget).toMatchObject({
    cumulative: 0.125,
    exceeded: true,
    costUnknown: true,
    unaccountedStop: true,
    exceededJournaled: true,
    unaccountedJournaled: true,
  });
  expect(run).toMatchObject({ budget_exceeded: true, cost_unaccounted: true });
  expect(readRunEvents(run.run_dir).map((event) => event.type)).toEqual([
    "step.attempt.started",
    "step.attempt.finished",
    "run.budget.exceeded",
    "run.cost.unaccounted",
    "step.cost.unaccounted",
  ]);
  expect(eventsOf(run, "run.budget.exceeded")[0]).toMatchObject({ stepId: "a", cumulativeUsd: 0.125, estimated: true });
  expect(warnings()).toHaveLength(1);
  // The snapshot carries the closure and both latches.
  expect(readRunState(run.run_dir)).toMatchObject({
    budget_exceeded: true,
    cost_unaccounted: true,
    steps: [
      expect.objectContaining({ control: expect.objectContaining({ total_cost_usd: 0.125 }) }),
      expect.anything(),
    ],
  });
});

/* ------------------------------------------------------------------------- *
 * Opening an attempt.
 * ------------------------------------------------------------------------- */

test("an attempt is numbered past the holes of its step and persisted before it spawns", async () => {
  const step = bashStep("a", {}, { status: "running" });
  step.attempts = [
    {
      attempt: 1,
      kind: "step",
      status: "failed",
      started_at: "2026-01-01T00:00:00.000Z",
      log_path: "steps/a/attempt-001/output.log",
    },
    {
      attempt: 3,
      kind: "step",
      status: "failed",
      started_at: "2026-01-01T00:00:00.000Z",
      log_path: "steps/a/attempt-003/output.log",
    },
  ];
  const run = makeRun([step]);
  let persistedBeforeSpawn: unknown;

  await runAttempt(run, step, {
    command: "echo a --flag",
    context: buildPipelineContext({ cwd: process.cwd() }),
    budget: { cumulative: 0 },
    spawn: { session: { provider: "claude", id: "s-1", resumable: true } },
    executeStep: async () => {
      persistedBeforeSpawn = readRunState(run.run_dir)?.steps[0];
      return { output: "", ok: true, stats: { duration_ms: 1 } } as StepResult;
    },
  });

  expect(persistedBeforeSpawn).toMatchObject({
    status: "running",
    attempts: [{ attempt: 1 }, { attempt: 3 }, { attempt: 4, status: "running" }],
  });
  expect(step.attempts.at(-1)).toMatchObject({
    attempt: 4,
    kind: "step",
    status: "done",
    log_path: "steps/a/attempt-004/output.log",
  });
  await expect(Bun.file(join(run.run_dir, "steps/a/attempt-004/command.txt")).text()).resolves.toBe("echo a --flag");
  expect(eventsOf(run, "step.attempt.started")).toEqual([
    expect.objectContaining({
      stepId: "a",
      attempt: 4,
      kind: "step",
      sessionId: "s-1",
      logPath: "steps/a/attempt-004/output.log",
    }),
  ]);
});

test("a fix attempt names only the session it resumes, a step attempt the one it runs in", async () => {
  const session: AgentSession = { provider: "claude", id: "s-step", resumable: true };
  const resumed: AgentSession = { provider: "claude", id: "s-resumed", resumable: true };
  const step = bashStep("a", {}, { status: "running" });
  const run = makeRun([step]);
  const invoke = async () => ({ ok: true, stats: { duration_ms: 1 } });
  const budget: RunBudget = { cumulative: 0 };

  await runTrackedAttempt({ run, step, kind: "fix", command: "fix", budget, spawn: { session }, invoke });
  await runTrackedAttempt({
    run,
    step,
    kind: "fix",
    command: "fix",
    budget,
    spawn: { session, resumeSession: resumed },
    invoke,
  });
  await runTrackedAttempt({
    run,
    step,
    kind: "step",
    command: "run",
    budget,
    spawn: { resumeSession: resumed },
    invoke,
  });

  expect(eventsOf(run, "step.attempt.started").map((event) => event.sessionId)).toEqual([
    null,
    "s-resumed",
    "s-resumed",
  ]);
});

/* ------------------------------------------------------------------------- *
 * The six cost gates: same budget, same record.
 * ------------------------------------------------------------------------- */

type BudgetState = "ceiling" | "guard" | "unaccounted";

function budgetIn(state: BudgetState): RunBudget {
  if (state === "ceiling") return { cumulative: 1 };
  if (state === "guard") return { cumulative: 0.5, exceeded: true };
  return { cumulative: 0.5, costUnknown: true };
}

const EXPECTED: Record<BudgetState, { events: Array<Record<string, unknown>>; budget: Partial<RunBudget> }> = {
  ceiling: {
    events: [{ type: "run.budget.exceeded", stepId: "s", cumulativeUsd: 1, maxCostUsd: 1, estimated: false }],
    budget: { exceededStop: true, exceededJournaled: true },
  },
  guard: {
    events: [{ type: "run.budget.exceeded", stepId: "s", cumulativeUsd: 0.5, maxCostUsd: 1, estimated: true }],
    budget: { exceeded: true, exceededStop: true, exceededJournaled: true },
  },
  unaccounted: {
    events: [{ type: "run.cost.unaccounted", stepId: "s", cumulativeUsd: 0.5, maxCostUsd: 1 }],
    budget: { costUnknown: true, unaccountedStop: true, unaccountedJournaled: true },
  },
};

/** The stop as recorded: its journal events (without `remainingSteps`, which
 *  counts the gate's own run) and the latches on the ledger and the run. */
interface StopRecord {
  events: Array<Record<string, unknown>>;
  budget: Partial<RunBudget>;
  run: Pick<Run, "budget_exceeded" | "cost_unaccounted">;
}

function stopRecord(run: Run, budget: RunBudget): StopRecord {
  return {
    events: eventsOf(run, "run.budget.exceeded", "run.cost.unaccounted").map(
      ({ type, stepId, cumulativeUsd, maxCostUsd, estimated }) => ({
        type,
        stepId,
        cumulativeUsd,
        maxCostUsd,
        ...(estimated !== undefined ? { estimated } : {}),
      }),
    ),
    budget: {
      exceeded: budget.exceeded,
      exceededStop: budget.exceededStop,
      exceededJournaled: budget.exceededJournaled,
      costUnknown: budget.costUnknown,
      unaccountedStop: budget.unaccountedStop,
      unaccountedJournaled: budget.unaccountedJournaled,
    },
    run: { budget_exceeded: run.budget_exceeded, cost_unaccounted: run.cost_unaccounted },
  };
}

function expectedRecord(state: BudgetState): StopRecord {
  const { events, budget } = EXPECTED[state];
  return {
    events,
    budget: {
      exceeded: undefined,
      exceededStop: undefined,
      exceededJournaled: undefined,
      costUnknown: undefined,
      unaccountedStop: undefined,
      unaccountedJournaled: undefined,
      ...budget,
    },
    run: { budget_exceeded: undefined, cost_unaccounted: undefined },
  };
}

function fakeFixBackend(id: string): AgentBackendFactory {
  const capabilities = {
    structuredOutput: true,
    streaming: true,
    resume: true,
    usageTokens: true,
    cost: "exact" as const,
    configurationAxes: ["model", "effort"] as const,
  };
  const backend: AgentBackend = {
    id,
    capabilities,
    sessionSizeKb: () => 0,
    applyEscalation: (options) => options,
    applyConfigAxes: (options) => options,
    run: async () => {
      throw new Error("the fake backend never spawns");
    },
  };
  return { id, capabilities, create: () => backend };
}

function fixDeps(onFix: () => void): OnFailureDeps {
  return {
    runWithAgent: async () => {
      onFix();
      return { ok: true, stats: { duration_ms: 1, total_cost_usd: 0 } };
    },
    executeStep: async () => {
      throw new Error("the gate withholds the replay");
    },
    extractErrors: async () => ({ hasErrors: true, errors: "err" }),
    registry: new AgentBackendRegistry().register(fakeFixBackend("claude"), { default: true }),
  };
}

function repair(run: Run, step: RunStep, budget: RunBudget, deps: OnFailureDeps) {
  return runOnFailure({
    run,
    step,
    command: "echo s",
    output: "out",
    baseCtx: context(),
    budget,
    lastFailReason: "r0",
    timedOut: false,
    abort: createAbortScope(),
    runOutput: NULL_RUN_OUTPUT,
    deps,
  });
}

const context = (): PipelineContext => buildPipelineContext({ ...builtinRegistries(), cwd: process.cwd() });

const GATES: Record<string, (state: BudgetState) => Promise<{ run: Run; budget: RunBudget }>> = {
  "step admission": async (state) => {
    const step = bashStep("s");
    const run = makeRun([step], 1);
    const budget = budgetIn(state);
    await admitStep({ run, step, baseCtx: context(), budget, output: NULL_RUN_OUTPUT });
    return { run, budget };
  },
  "re-ask of a refused capture": async (state) => {
    const session: AgentSession = { provider: "claude", id: "sess", resumable: true };
    const step = agentStep("s", { status: "running", session });
    const run = makeRun([step], 1);
    const budget = budgetIn(state);
    const stepLog = join(run.run_dir, "output.log");
    writeFileSync(stepLog, "");
    await resolveOutcome({
      run,
      step,
      command: "work",
      baseCtx: context(),
      budget,
      abort: createAbortScope(),
      result: { ok: false, output: "", failReason: "refused", captureRefused: true },
      stepLog,
      deps: {
        executeStep: async () => {
          throw new Error("the gate withholds the re-ask");
        },
        extractErrors: async () => ({ errors: "", hasErrors: false }),
        runWithAgent: () => Promise.reject(new Error("no fix expected")),
      },
      output: NULL_RUN_OUTPUT,
    });
    return { run, budget };
  },
  "rerun of a failed step": async (state) => {
    const step = bashStep("s", { on_failure: { max_retries: 1 } }, { status: "running" });
    const run = makeRun([step], 1);
    const budget = budgetIn(state);
    await repair(run, step, budget, {
      executeStep: async () => {
        throw new Error("the gate withholds the rerun");
      },
      extractErrors: async () => ({ errors: "", hasErrors: false }),
      runWithAgent: () => Promise.reject(new Error("no fix expected")),
    });
    return { run, budget };
  },
  "repair pass": async (state) => {
    const step = bashStep("s", { on_failure: { fix_prompt: "fix", max_retries: 1 } }, { status: "running" });
    const run = makeRun([step], 1);
    const budget = budgetIn(state);
    await repair(
      run,
      step,
      budget,
      fixDeps(() => {
        throw new Error("the gate withholds the repair");
      }),
    );
    return { run, budget };
  },
  "replay after a repair": async (state) => {
    const step = bashStep("s", { on_failure: { fix_prompt: "fix", max_retries: 1 } }, { status: "running" });
    const run = makeRun([step], 1);
    const budget: RunBudget = { cumulative: 0 };
    // The repair itself costs nothing; what it leaves is the state under test.
    await repair(
      run,
      step,
      budget,
      fixDeps(() => Object.assign(budget, budgetIn(state))),
    );
    return { run, budget };
  },
  "composed child launch": async (state) => {
    const run = makeRun([bashStep("s", {}, { status: "running" })], 1);
    const budget = budgetIn(state);
    childLaunchGate(run, budget, "child c", "s");
    return { run, budget };
  },
};

for (const state of ["ceiling", "guard", "unaccounted"] as const) {
  test(`every cost gate records the same stop for the same budget: ${state}`, async () => {
    for (const [gate, run] of Object.entries(GATES)) {
      const { run: stopped, budget } = await run(state);
      expect({ gate, ...stopRecord(stopped, budget) }).toEqual({ gate, ...expectedRecord(state) });
    }
  });
}

test("a stop is journaled once per generation, however many gates observe it", async () => {
  const step = bashStep("s");
  const run = makeRun([step], 1);
  const budget = budgetIn("unaccounted");
  await admitStep({ run, step, baseCtx: context(), budget, output: NULL_RUN_OUTPUT });
  childLaunchGate(run, budget, "child c", "s");
  await admitStep({ run, step, baseCtx: context(), budget, output: NULL_RUN_OUTPUT });

  expect(stopRecord(run, budget)).toEqual(expectedRecord("unaccounted"));
});

/* ------------------------------------------------------------------------- *
 * A ceiling reached on closed attempts: the gate that withholds work names the
 * stop, and nothing else does.
 * ------------------------------------------------------------------------- */

const SPENT_CEILING = { ok: false, failReason: "exit 1", stats: { duration_ms: 1, total_cost_usd: 1 } } as const;

test("a retry withheld at a ceiling the closed attempts reached ends the run as a budget stop", async () => {
  const run = makeRun([bashStep("a", { on_failure: { max_retries: 2 } }), bashStep("b")], 1);

  const outcome = await executeRunSteps(run, LOOP, scriptedDeps([SPENT_CEILING]), buildPipelineContext({}));

  expect(run.steps.map((step) => step.status)).toEqual(["failed", "pending"]);
  expect(run.steps[0]!.attempts).toHaveLength(1);
  expect(outcome).toMatchObject({ failed: true, budgetExceeded: true });
  expect(eventsOf(run, "run.budget.exceeded")).toEqual([expect.objectContaining({ stepId: "a", estimated: false })]);
  expect(run.budget_exceeded).toBeUndefined();
  finalizeRun(run, outcome);
  expect(run.status).toBe("FAIL");
  expect(run.outcome?.stopKind).toBe("budget-exceeded");
});

test("a raised ceiling replays the withheld retry and reports no budget stop", async () => {
  const resumedSteps = (): RunStep[] => [
    bashStep(
      "a",
      { on_failure: { max_retries: 2 } },
      { status: "failed", control: { duration_ms: 1, total_cost_usd: 1 } },
    ),
    bashStep("b"),
  ];

  // Without `--budget` the ledger reseeded from the steps stops at admission.
  const plain = makeRun(resumedSteps(), 1);
  const stopped = await executeRunSteps(plain, { resuming: true }, scriptedDeps([]), buildPipelineContext({}));
  expect(stopped.budgetExceeded).toBe(true);
  expect(plain.steps.map((step) => step.status)).toEqual(["failed", "pending"]);

  const raised = makeRun(resumedSteps(), 5);
  const replayed = await executeRunSteps(raised, { resuming: true }, scriptedDeps([]), buildPipelineContext({}));

  expect(replayed).toMatchObject({ failed: false, budgetExceeded: false });
  expect(raised.steps.map((step) => step.status)).toEqual(["done", "done"]);
});

test("a step that fails on its own while spending the last dollar is a plain failure", async () => {
  // No gate withheld anything in this generation: the ceiling is the next
  // generation's stop, at admission, not the reason this one ended.
  const run = makeRun([bashStep("a"), bashStep("b")], 1);

  const outcome = await executeRunSteps(run, LOOP, scriptedDeps([SPENT_CEILING]), buildPipelineContext({}));

  expect(outcome).toMatchObject({ failed: true, budgetExceeded: false });
  finalizeRun(run, outcome);
  expect(run.outcome?.stopKind).toBeUndefined();
});

test("a run that completes every step under a reached ceiling passes", async () => {
  const run = makeRun([bashStep("a"), bashStep("b")], 1);
  const deps = scriptedDeps([
    { ok: true, stats: { duration_ms: 1, total_cost_usd: 0.5 } },
    { ok: true, stats: { duration_ms: 1, total_cost_usd: 1 } },
  ]);

  const outcome = await executeRunSteps(run, LOOP, deps, buildPipelineContext({}));

  expect(outcome.budgetExceeded).toBe(false);
  finalizeRun(run, outcome);
  expect(run.status).toBe("PASS");
});

test("a bound reached on the ceiling stays a bound stop", async () => {
  const run = makeRun([bashStep("a"), bashStep("b")], 1);
  const deps = scriptedDeps([{ ok: true, stats: { duration_ms: 1, total_cost_usd: 1 } }]);

  const outcome = await executeRunSteps(run, { resuming: false, until: "a" }, deps, buildPipelineContext({}));

  expect(outcome).toMatchObject({ untilStop: true, stopped: true, budgetExceeded: false });
});

/* ------------------------------------------------------------------------- *
 * Allowances: what attempts in flight may spend, held against the ceiling.
 * ------------------------------------------------------------------------- */

const held = (budget: RunBudget): number => [...(budget.allowances?.values() ?? [])].reduce((a, b) => a + b, 0);

test("one attempt at a time is allowed what is left of the ceiling, and holds nothing once closed", async () => {
  const step = agentStep("a", { status: "running" });
  const run = makeRun([step], 8);
  const budget: RunBudget = { cumulative: 0 };
  const seen: Array<number | undefined> = [];
  const attempt = () =>
    runAttempt(run, step, {
      command: "work",
      context: buildPipelineContext({ cwd: process.cwd() }),
      budget,
      executeStep: async (_step, _command, spawn) => {
        seen.push(spawn?.budgetRemaining);
        return { output: "", ok: true, stats: { duration_ms: 1, total_cost_usd: 0.5 } } as StepResult;
      },
    });

  await attempt();
  await attempt();

  expect(seen).toEqual([8, 7.5]);
  expect(budget.cumulative).toBe(1);
  expect(held(budget)).toBe(0);
});

test("without a ceiling there is nothing to share and nothing is held", () => {
  const budget: RunBudget = { cumulative: 3 };
  expectAllowances(budget, ["a", "b"]);

  expect(reserveAllowance(budget, undefined, "a")).toBeUndefined();
  expect(held(budget)).toBe(0);
});

test("announced steps each get an equal share, whatever order their attempts start in", () => {
  const budget: RunBudget = { cumulative: 2 };
  expectAllowances(budget, ["a", "b", "c", "d"]);

  expect(["c", "a", "d", "b"].map((id) => reserveAllowance(budget, 10, id))).toEqual([2, 2, 2, 2]);
  expect(budget.cumulative + held(budget)).toBe(10);
});

test("a retry finds what is left and leaves a late sibling its share", () => {
  const budget: RunBudget = { cumulative: 0 };
  expectAllowances(budget, ["a", "b", "c"]);
  const run = { cost_unaccounted: undefined } as Run;

  expect(reserveAllowance(budget, 12, "a")).toBe(4);
  expect(reserveAllowance(budget, 12, "b")).toBe(4);
  chargeAttemptToLedger(run, budget, { duration_ms: 1, total_cost_usd: 1 }, undefined);
  releaseAllowance(budget, "a");

  // 12 spent or held: 1 on the ledger, 4 for b, and "c" still has to come.
  expect(reserveAllowance(budget, 12, "a")).toBe(3.5);
  expect(reserveAllowance(budget, 12, "c")).toBe(3.5);
  expect(budget.cumulative + held(budget)).toBe(12);
});

test("held is not spent: with nothing left to give, the allowance is zero and no gate stops", () => {
  const budget: RunBudget = { cumulative: 0 };
  const run = { cost_unaccounted: undefined } as Run;
  expectAllowances(budget, ["a", "b"]);
  reserveAllowance(budget, 4, "a");
  reserveAllowance(budget, 4, "b");
  // The guard reacts after the usage arrives, so an attempt can land past its share.
  chargeAttemptToLedger(run, budget, { duration_ms: 1, total_cost_usd: 3 }, undefined);
  releaseAllowance(budget, "a");

  expect(reserveAllowance(budget, 4, "a")).toBe(0);
  expect(costDecision(4, budget)).toBeUndefined();
});

/** Deterministic, so a failing interleaving can be replayed from its seed. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

test("under any interleaving, spend and allowances in flight stay within the ceiling", () => {
  const ceiling = 10;
  // Shares like 10 / 3 do not add up exactly; the invariant is on dollars, not bits.
  const rounding = 1e-9;
  const run = { cost_unaccounted: undefined } as Run;
  for (let seed = 1; seed <= 300; seed++) {
    const random = randomFrom(seed);
    const members = ["a", "b", "c", "d"].slice(0, 2 + Math.floor(random() * 3));
    const attemptsLeft = new Map(members.map((id) => [id, 1 + Math.floor(random() * 3)]));
    const inFlight = new Map<string, number>();
    const budget: RunBudget = { cumulative: 0 };
    expectAllowances(budget, members);

    while ([...attemptsLeft.values()].some((left) => left > 0) || inFlight.size > 0) {
      const idle = members.filter((id) => !inFlight.has(id) && (attemptsLeft.get(id) ?? 0) > 0);
      const running = [...inFlight.keys()];
      const pool = [...idle.map((id) => ["start", id]), ...running.map((id) => ["close", id])];
      const [action, id] = pool[Math.floor(random() * pool.length)] as [string, string];
      if (action === "start") {
        const allowance = reserveAllowance(budget, ceiling, id) as number;
        expect(allowance).toBeGreaterThanOrEqual(0);
        inFlight.set(id, allowance);
        attemptsLeft.set(id, (attemptsLeft.get(id) ?? 0) - 1);
      } else {
        const allowance = inFlight.get(id) as number;
        chargeAttemptToLedger(run, budget, { duration_ms: 1, total_cost_usd: allowance * random() }, undefined);
        releaseAllowance(budget, id);
        inFlight.delete(id);
      }
      expect(budget.cumulative + held(budget)).toBeLessThanOrEqual(ceiling + rounding);
    }
    expect(held(budget)).toBe(0);
  }
});

test("two attempts side by side are each allowed their share, through the attempt lifecycle", async () => {
  const first = agentStep("first", { status: "running" });
  const second = agentStep("second", { status: "running" });
  const run = makeRun([first, second], 8);
  const budget: RunBudget = { cumulative: 0 };
  const context = buildPipelineContext({ cwd: process.cwd() });
  expectAllowances(budget, ["first", "second"]);
  const seen = new Map<string, number | undefined>();
  const finish = new Map<string, () => void>();
  const executeStep = (async (step: RunStepView, _command: string, spawn: { budgetRemaining?: number }) => {
    seen.set(step.id, spawn.budgetRemaining);
    await new Promise<void>((resolve) => finish.set(step.id, resolve));
    return { output: "", ok: true, stats: { duration_ms: 1, total_cost_usd: 1 } } as StepResult;
  }) as unknown as Parameters<typeof runAttempt>[2]["executeStep"];

  const attempts = [
    runAttempt(run, first, { command: "work", context, budget, executeStep }),
    runAttempt(run, second, { command: "work", context, budget, executeStep }),
  ];
  while (finish.size < 2) await Bun.sleep(1);
  expect(Object.fromEntries(seen)).toEqual({ first: 4, second: 4 });
  expect(held(budget)).toBe(8);

  finish.get("first")?.();
  await attempts[0];
  // The first closed: its spend is on the ledger and only the second is held.
  expect(budget.cumulative).toBe(1);
  expect(held(budget)).toBe(4);

  finish.get("second")?.();
  await attempts[1];
  expect(budget.cumulative).toBe(2);
  expect(held(budget)).toBe(0);
});

test("an allowance stays held until the spend it covered is on the ledger", async () => {
  const step = agentStep("a", { status: "running" });
  const run = makeRun([step], 8);
  const budget: RunBudget = { cumulative: 0 };
  const whileClosing: Array<{ cumulative: number; held: number }> = [];

  await runAttempt(run, step, {
    command: "work",
    context: buildPipelineContext({ cwd: process.cwd() }),
    budget,
    executeStep: async () =>
      ({
        output: "",
        ok: true,
        stats: { duration_ms: 1, total_cost_usd: 1 },
        // The session rotation is the first read of the returned record, between
        // the spawn and the settlement: a sibling starting there must not read
        // these dollars as free.
        get session() {
          if (whileClosing.length === 0) whileClosing.push({ cumulative: budget.cumulative, held: held(budget) });
          return undefined;
        },
      }) as StepResult,
  });

  expect(whileClosing).toEqual([{ cumulative: 0, held: 8 }]);
  expect(budget.cumulative).toBe(1);
  expect(held(budget)).toBe(0);
});

test("an attempt that rejects gives its allowance back", async () => {
  const step = agentStep("a", { status: "running" });
  const budget: RunBudget = { cumulative: 0 };

  await expect(
    runAttempt(makeRun([step], 8), step, {
      command: "work",
      context: buildPipelineContext({ cwd: process.cwd() }),
      budget,
      executeStep: async () => {
        throw new Error("spawn failed");
      },
    }),
  ).rejects.toThrow("spawn failed");

  expect(held(budget)).toBe(0);
});

test("an attempt the signal handler closed gives its allowance back without charging the ledger", async () => {
  const step = agentStep("a", { status: "running" });
  const run: Run = { ...makeRun([step], 8), executing: new Map([[step.id, {}]]) };
  const budget: RunBudget = { cumulative: 0 };

  await runAttempt(run, step, {
    command: "work",
    context: buildPipelineContext({ cwd: process.cwd() }),
    budget,
    executeStep: async () => {
      abortRun(run, "SIGINT");
      return { output: "", ok: false, stats: { duration_ms: 1, total_cost_usd: 1 } } as StepResult;
    },
  });

  expect(budget.cumulative).toBe(0);
  expect(held(budget)).toBe(0);
});

test("a settlement that cannot save still gives the allowance back", async () => {
  const step = agentStep("a", { status: "running" });
  const run = makeRun([step], 8);
  const budget: RunBudget = { cumulative: 0 };

  await expect(
    runAttempt(run, step, {
      command: "work",
      context: buildPipelineContext({ cwd: process.cwd() }),
      budget,
      executeStep: async () => {
        run.stateStore = {
          load: () => null,
          loadLatest: () => null,
          save: () => {
            throw new Error("runs database unavailable");
          },
        };
        return { output: "", ok: true, stats: { duration_ms: 1, total_cost_usd: 1 } } as StepResult;
      },
    }),
  ).rejects.toThrow("runs database unavailable");

  expect(held(budget)).toBe(0);
});
