import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunJournalEvent } from "../journal.js";
import type { PersistedRun } from "../persisted.js";
import type { RunEventStore, RunStateStore } from "../storage-ports.js";
import type { Run, RunStep } from "./run.js";
import { ConsoleRunReporter } from "../../entry/output/console-reporter.js";
import { buildRunReport } from "../../entry/output/run-report.js";
import { readRunEvents } from "./run-journal.js";
import { makeRunStep } from "./run-step.js";
import { openAttempt } from "./attempt-lifecycle.js";
import {
  abortRun,
  absorbStepFailure,
  clearLiveCost,
  finalizeRun,
  recordStepVerdict,
  reportLiveCost,
  type RunOutcome,
  stopRun,
  updateStep,
} from "./run-transitions.js";

const outcome: RunOutcome = {
  failed: false,
  stopped: false,
  budgetExceeded: false,
  costUnaccounted: false,
  costUnaccountedStop: false,
  untilStop: false,
};

test("report: validates the integration contract", () => {
  const runDir = mkdtempSync(join(tmpdir(), "report-"));
  const run: Run = {
    name: "p",
    pipeline: "p",
    pipeline_path: "p.ts",
    run_dir: runDir,
    steps: [
      makeRunStep(
        { id: "a", name: "A", command: "true", runner: "bash" },
        { status: "done", control: { duration_ms: 100, total_cost_usd: 0.3 }, usage: { output_tokens: 42 } },
      ),
    ],
  };
  finalizeRun(run);
  const saved = JSON.parse(readFileSync(join(runDir, "state.json"), "utf-8"));
  expect(saved).toMatchObject({
    total_control: { duration_ms: 100, total_cost_usd: 0.3 },
    total_usage: { output_tokens: 42 },
  });
  expect(saved.steps[0].stats).toBeUndefined();

  let output = "";
  new ConsoleRunReporter(
    {
      write: (text) => {
        output += text;
      },
    },
    runDir,
  ).report(buildRunReport(run, outcome, { statsPath: "/tmp/run-stats.json" }));
  expect(output).toContain("✓ SUCCESS · p");
  expect(output).toContain("1 completed");
  expect(output).toContain("stats   /tmp/run-stats.json");
});

function reportOf(failKind: "verdict" | "technical"): string {
  const runDir = mkdtempSync(join(tmpdir(), "report-"));
  const run: Run = {
    name: "p",
    pipeline: "p",
    pipeline_path: "p.ts",
    run_dir: runDir,
    steps: [
      makeRunStep(
        { id: "reuse-audit", name: "Reuse Audit", command: "true", runner: "agent", backend: { id: "claude" } },
        { status: "failed", errors: "1 reuse contract violation", fail_kind: failKind },
      ),
    ],
  };
  finalizeRun(run, { failed: true, stopped: false, budgetExceeded: false });

  let output = "";
  new ConsoleRunReporter(
    {
      write: (text) => {
        output += text;
      },
    },
    runDir,
  ).report(buildRunReport(run, { failed: true, stopped: false, budgetExceeded: false }));
  return output;
}

test("report: validates the integration contract", () => {
  const output = reportOf("verdict");
  expect(output).toContain("! ACTION REQUIRED");
  expect(output).toContain("Quality check failed: Reuse Audit");
  expect(output).toContain("Verdict\n  1 reuse contract violation");
  expect(output).not.toContain("Technical error");
});

test("report: validates the integration contract", () => {
  const output = reportOf("technical");
  expect(output).toContain("✗ FAILURE");
  expect(output).toContain("Technical error during Reuse Audit");
  expect(output).toContain("Diagnostic\n  1 reuse contract violation");
});

test("report: validates the integration contract", () => {
  const runDir = mkdtempSync(join(tmpdir(), "report-"));
  const run: Run = {
    name: "p",
    pipeline: "p",
    pipeline_path: "p.ts",
    run_dir: runDir,
    steps: [
      // The snapshot of a previous run: `errors` survived the resume round trip.
      makeRunStep(
        { id: "implement-lots", name: "Implement lots", command: "true", runner: "bash" },
        { status: "failed", errors: "process killed: timeout (900s)" },
      ),
    ],
  };
  const step = run.steps[0]!;

  updateStep(run, step, "running");
  expect(step.errors).toBeUndefined();
  updateStep(run, step, "failed", "AC-4 is not satisfied");

  finalizeRun(run, { failed: true, stopped: false, budgetExceeded: false });
  const saved = JSON.parse(readFileSync(join(runDir, "state.json"), "utf-8"));
  expect(saved.outcome.reason).toBe("AC-4 is not satisfied");
  expect(Date.parse(saved.outcome.at)).toBeGreaterThan(0);
});

test("report: fail_cause reaches the journal, then the run outcome through finalization", () => {
  const runDir = mkdtempSync(join(tmpdir(), "report-failcause-"));
  const run: Run = {
    name: "p",
    pipeline: "p",
    pipeline_path: "p.ts",
    run_dir: runDir,
    steps: [makeRunStep({ id: "deploy", name: "Deploy", command: "true", runner: "bash" }, { status: "pending" })],
  };
  const step = run.steps[0]!;

  step.fail_cause = "blocked";
  updateStep(run, step, "failed", "the release branch does not exist");
  expect(run.outcome).toBeUndefined();
  const changed = readRunEvents(runDir).filter((event) => event.type === "step.status.changed");
  expect(changed.at(-1)).toMatchObject({ stepId: "deploy", status: "failed", failCause: "blocked" });

  finalizeRun(run, { failed: true, stopped: false, budgetExceeded: false });
  const saved = JSON.parse(readFileSync(join(runDir, "state.json"), "utf-8"));
  expect(saved.outcome.failCause).toBe("blocked");
  expect(saved.steps[0].fail_cause).toBe("blocked");

  // A replay once the obstacle is lifted clears both the step field and the
  // event, so the next report cannot claim the run is still blocked.
  updateStep(run, step, "running");
  expect(step.fail_cause).toBeUndefined();
  const running = readRunEvents(runDir).filter((event) => event.type === "step.status.changed");
  expect(running.at(-1)).toMatchObject({ status: "running" });
  expect(running.at(-1)).not.toHaveProperty("failCause");
});

test("report: a run STOPPED by a block keeps the cause, the kind and the stop", () => {
  const runDir = mkdtempSync(join(tmpdir(), "report-stopped-blocked-"));
  const run: Run = {
    name: "p",
    pipeline: "p",
    pipeline_path: "p.ts",
    run_dir: runDir,
    steps: [
      makeRunStep(
        { id: "deploy", name: "Deploy", command: "true", runner: "bash" },
        { status: "failed", fail_kind: "verdict", fail_cause: "blocked", errors: "the release branch is missing" },
      ),
    ],
  };
  // What `resolveOutcome` leaves behind on the canonical blocked path: the step
  // marked failed, then a clean stop that outranks the failure as the run status.
  stopRun(run, run.steps[0]!, "the release branch is missing", {
    kind: "blocked",
    detail: "the release branch is missing",
  });

  finalizeRun(run, { failed: false, stopped: true, budgetExceeded: false });

  const saved = JSON.parse(readFileSync(join(runDir, "state.json"), "utf-8"));
  expect(saved.status).toBe("STOPPED");
  // Finalization rebuilds the outcome. Dropping these three here made the blocked
  // path the one case where `outcome.failCause` was never written — and left a
  // composed parent, which reads its child's FINALIZED outcome, unable to see it.
  expect(saved.outcome.failCause).toBe("blocked");
  expect(saved.outcome.failKind).toBe("verdict");
  expect(saved.outcome.stop).toEqual({ kind: "blocked", detail: "the release branch is missing" });
  const finished = readRunEvents(runDir).filter((event) => event.type === "run.finished");
  expect((finished[0] as unknown as { outcome: Record<string, unknown> }).outcome.failCause).toBe("blocked");
});

// --- The accounting stop, as the console prints it ---------------------------

/** A capped run that spent tokens no table could price, with one step still
 *  pending: the exact shape the step loop reports as `costUnaccounted`. */
function unaccountedReport(overrides: Partial<RunOutcome> = {}): string {
  const runDir = mkdtempSync(join(tmpdir(), "report-cost-"));
  const run: Run = {
    name: "p",
    pipeline: "p",
    pipeline_path: "p.ts",
    run_dir: runDir,
    ticket: "T-1",
    max_cost_usd: 5,
    cost_unaccounted: true,
    steps: [
      makeRunStep(
        { id: "a", name: "A", command: "go", runner: "agent", backend: { id: "claude" } },
        {
          status: "done",
          control: { duration_ms: 10, total_cost_usd: 0, cost_unknown: true },
          usage: { output_tokens: 100 },
        },
      ),
      makeRunStep({ id: "b", name: "B", command: "true", runner: "bash" }, { status: "pending" }),
    ],
  };
  const outcome: RunOutcome = {
    failed: false,
    stopped: false,
    budgetExceeded: false,
    costUnaccounted: true,
    // The admission gate withheld step "b": the accounting stop is the REASON the
    // run ended, which is what earns the headline and the recovery command.
    costUnaccountedStop: true,
    untilStop: false,

    ...overrides,
  };
  finalizeRun(run, outcome);

  let output = "";
  new ConsoleRunReporter({ write: (text) => (output += text) }, runDir).report(buildRunReport(run, outcome));
  return output;
}

test("report: an accounting stop gets its own headline and the exact recovery command", () => {
  const output = unaccountedReport();
  expect(output).toContain("! COST UNACCOUNTED");
  expect(output).toContain("Spending unaccounted");
  // Not the budget wording: raising the ceiling cannot price a closed attempt.
  expect(output).not.toContain("BUDGET EXCEEDED");
  expect(output).not.toContain("Increase the budget");
  expect(output).toContain("↻ lancenuit run T-1 --pipeline p --allow-unmetered");
  expect(output).toContain("cost unaccounted");
});

test("report: an unknown spend is never printed as an exact zero", () => {
  const output = unaccountedReport();
  // Both the ledger line and the step metrics carry the lower-bound mark.
  expect(output).toContain("Budget ≥ $0.00 / $5.00");
  expect(output).toContain("≥ $0.00");
  expect(output).not.toMatch(/[^≥] \$0\.00/);
});

test("report: a step that failed for its own reason is not headlined as an accounting stop", () => {
  // The ledger is a lower bound here too — the same unpriced attempt is in it —
  // but no gate withheld anything: the step failed on its own merits and that is
  // what an operator has to act on. "Spending unaccounted" would send them to
  // `--allow-unmetered` for a failure the authorization does not touch.
  const output = unaccountedReport({ failed: true, costUnaccountedStop: false });
  expect(output).toContain("FAILURE");
  expect(output).not.toContain("COST UNACCOUNTED");
  expect(output).not.toContain("--allow-unmetered");
  // The `≥` convention is untouched: the total is still a lower bound.
  expect(output).toContain("Budget ≥ $0.00 / $5.00");
});

test("report: a reached ceiling still outranks the accounting stop", () => {
  // `costDecision`'s precedence, all the way to the headline: the known lower
  // bound is the harder fact and the one `--budget` can act on.
  const output = unaccountedReport({ budgetExceeded: true });
  expect(output).toContain("! BUDGET EXCEEDED");
  expect(output).not.toContain("COST UNACCOUNTED");
  expect(output).not.toContain("--allow-unmetered");
});

// --- The stop, as a value on the outcome ------------------------------------

/** Finalize a two-step run whose first step failed, and return what a
 *  post-mortem reads: the snapshot outcome and the `run.finished` payload. */
function finalizedStop(overrides: Partial<RunOutcome>): {
  outcome: Record<string, unknown>;
  finished: Record<string, unknown>;
} {
  const runDir = mkdtempSync(join(tmpdir(), "report-stopkind-"));
  const run: Run = {
    name: "p",
    pipeline: "p",
    pipeline_path: "p.ts",
    run_dir: runDir,
    max_cost_usd: 0.05,
    steps: [
      makeRunStep(
        { id: "fix-standard", name: "Fix standard", command: "go", runner: "agent", backend: { id: "claude" } },
        {
          status: "failed",
          // The exact shape a live guard kill leaves behind: a technical failure
          // whose reason is a sentence, which is all a reader used to get.
          errors: "process killed: budget exceeded ($0.11 estimated > $0.05 remaining)",
          fail_kind: "technical",
          control: { duration_ms: 10, total_cost_usd: 0.02, cost_estimated: true },
        },
      ),
      makeRunStep({ id: "verify", name: "Verify", command: "true", runner: "bash" }, { status: "pending" }),
    ],
  };
  finalizeRun(run, {
    failed: true,
    stopped: false,
    budgetExceeded: false,

    ...overrides,
  });
  const saved = JSON.parse(readFileSync(join(runDir, "state.json"), "utf-8"));
  const finished = readRunEvents(runDir).filter((event) => event.type === "run.finished");
  expect(finished).toHaveLength(1);
  return { outcome: saved.outcome, finished: finished[0] as unknown as Record<string, unknown> };
}

test("report: a budget stop is recorded as a typed stop kind, not only as a sentence", () => {
  const { outcome, finished } = finalizedStop({ budgetExceeded: true });
  expect(outcome.stopKind).toBe("budget-exceeded");
  // The sentence and the step kind are unchanged: the step really was killed, and
  // `failKind` still drives retry policy at step level.
  expect(String(outcome.reason)).toContain("budget exceeded");
  expect(outcome.failKind).toBe("technical");
  // `run.finished` inherits the whole outcome, so the journal carries the stop.
  expect((finished.outcome as Record<string, unknown>).stopKind).toBe("budget-exceeded");
});

test("report: an accounting stop is recorded as its own stop kind", () => {
  const { outcome, finished } = finalizedStop({ costUnaccounted: true, costUnaccountedStop: true });
  expect(outcome.stopKind).toBe("cost-unaccounted");
  expect((finished.outcome as Record<string, unknown>).stopKind).toBe("cost-unaccounted");
});

test("report: a plain technical failure records no stop kind", () => {
  // The distinction the field exists for: nothing about the cost policy ended
  // this run, so nothing claims it did.
  const { outcome, finished } = finalizedStop({});
  expect(outcome.stopKind).toBeUndefined();
  expect((finished.outcome as Record<string, unknown>).stopKind).toBeUndefined();
});

test("report: an unknown ledger beside a step failure is not a stop kind", () => {
  // `costUnaccounted` alone says the total is a lower bound; only a gate that
  // WITHHELD work makes the accounting the reason the run ended. Same precedence
  // as `reportKind`.
  const { outcome } = finalizedStop({ costUnaccounted: true });
  expect(outcome.stopKind).toBeUndefined();
});

test("report: a reached ceiling outranks the accounting stop in the stop kind too", () => {
  const { outcome } = finalizedStop({
    budgetExceeded: true,
    costUnaccounted: true,
    costUnaccountedStop: true,
  });
  expect(outcome.stopKind).toBe("budget-exceeded");
});

// --- Transition ownership -----------------------------------------------------

function twoStepRun(prefix: string): Run {
  const runDir = mkdtempSync(join(tmpdir(), prefix));
  return {
    name: "p",
    pipeline: "p",
    pipeline_path: "p.ts",
    run_dir: runDir,
    steps: [
      makeRunStep({ id: "a", name: "A", command: "true", runner: "bash" }, { status: "done" }),
      makeRunStep({ id: "b", name: "B", command: "true", runner: "bash" }, { status: "pending" }),
    ],
  };
}

function snapshotOf(run: Run): string {
  return readFileSync(join(run.run_dir, "state.json"), "utf-8");
}

test("recordStepVerdict: set on failure, cleared on success and by the next attempt", () => {
  const run = twoStepRun("transitions-verdict-");
  const step = run.steps[1]!;

  recordStepVerdict(run, step, { ok: false, failKind: "verdict", failCause: "blocked" });
  expect(step.fail_kind).toBe("verdict");
  expect(step.fail_cause).toBe("blocked");
  // Not a persisted transition on its own: the status change that follows is.
  expect(() => snapshotOf(run)).toThrow();

  updateStep(run, step, "failed", "the release branch is missing");
  expect(JSON.parse(snapshotOf(run)).steps[1]).toMatchObject({ fail_kind: "verdict", fail_cause: "blocked" });

  recordStepVerdict(run, step, { ok: false, failKind: "technical" });
  expect(step.fail_kind).toBe("technical");
  expect(step.fail_cause).toBeUndefined();

  recordStepVerdict(run, step, { ok: true, failKind: "technical", failCause: "blocked" });
  expect(step.fail_kind).toBeUndefined();
  expect(step.fail_cause).toBeUndefined();

  recordStepVerdict(run, step, { ok: false, failKind: "verdict", failCause: "blocked" });
  updateStep(run, step, "running");
  expect(step.fail_kind).toBeUndefined();
  expect(step.fail_cause).toBeUndefined();
});

test("updateStep: a skipped step drops the failure of the pass it abandons and keeps its spend", () => {
  const run: Run = {
    name: "p",
    pipeline: "p",
    pipeline_path: "p.ts",
    run_dir: mkdtempSync(join(tmpdir(), "transitions-skipped-")),
    steps: [
      makeRunStep(
        { id: "plan", name: "Plan", command: "true", runner: "bash" },
        {
          status: "failed",
          errors: "agent exited 1",
          fail_kind: "technical",
          fail_cause: "blocked",
          control: { duration_ms: 5, total_cost_usd: 0.3 },
        },
      ),
    ],
  };
  const step = run.steps[0]!;

  updateStep(run, step, "skipped");

  expect(step.errors).toBeUndefined();
  expect(step.fail_kind).toBeUndefined();
  expect(step.fail_cause).toBeUndefined();
  expect(step.control).toEqual({ duration_ms: 5, total_cost_usd: 0.3 });
  const saved = JSON.parse(snapshotOf(run)).steps[0];
  expect(saved).toMatchObject({ status: "skipped", control: { total_cost_usd: 0.3 } });
  expect(saved.errors).toBeUndefined();
  expect(saved.fail_kind).toBeUndefined();
  expect(saved.fail_cause).toBeUndefined();
  const report = buildRunReport(run, outcome);
  expect(report.statusCounts.skipped).toBe(1);
  expect(report.statusCounts.done).toBe(0);
  expect(report.steps[0]!.detail).toBeUndefined();
  expect(report.spend.usd).toBe(0.3);
});

test("absorbStepFailure: the reason stays on the step, which its pass then settles done", () => {
  const run = twoStepRun("transitions-absorb-");
  run.status = "RUNNING";
  const step = run.steps[1]!;
  updateStep(run, step, "running");

  absorbStepFailure(run, step, "lint warnings");
  expect(step.status).toBe("running");
  updateStep(run, step, "done");

  expect(step.status).toBe("done");
  expect(step.errors).toBe("lint warnings");
  expect(run.status).toBe("RUNNING");
  expect(run.outcome).toBeUndefined();
  const changed = readRunEvents(run.run_dir).filter((event) => event.type === "step.status.changed");
  expect(changed.at(-1)).toMatchObject({ stepId: "b", status: "done" });
  expect(changed.at(-1)).not.toHaveProperty("reason");
  expect(JSON.parse(snapshotOf(run)).steps[1]).toMatchObject({ status: "done", errors: "lint warnings" });
});

test("stopRun: the run stays RUNNING with the remaining work preserved, finalization turns it STOPPED", () => {
  const run = twoStepRun("transitions-stop-");
  run.status = "RUNNING";
  const step = run.steps[1]!;

  stopRun(run, step, "needs a decision", { kind: "needs-decision", detail: "needs a decision", subject: "go" });

  expect(run.status).toBe("RUNNING");
  expect(JSON.parse(snapshotOf(run))).toMatchObject({ status: "RUNNING", stopped_reason: "needs a decision" });
  expect(run.stopped_reason).toBe("needs a decision");
  expect(step.status).toBe("pending");
  expect(run.outcome).toMatchObject({ phase: "b", resumable: true, stop: { kind: "needs-decision", subject: "go" } });

  finalizeRun(run, { stopped: true });
  const saved = JSON.parse(snapshotOf(run));
  expect(saved.status).toBe("STOPPED");
  expect(saved.steps[1].status).toBe("pending");
  expect(saved.outcome).toMatchObject({ phase: "b", reason: "needs a decision", stop: { subject: "go" } });
  expect(readRunEvents(run.run_dir).map((event) => event.type)).toEqual(["run.stopped", "run.finished"]);
});

test("finalizeRun: success and failure, from the steps and the loop signals", () => {
  const passed = twoStepRun("transitions-pass-");
  updateStep(passed, passed.steps[1]!, "running");
  updateStep(passed, passed.steps[1]!, "done");
  finalizeRun(passed, { failed: false, stopped: false, budgetExceeded: false });
  expect(passed.status).toBe("PASS");
  expect(passed.outcome).toMatchObject({ phase: null, reason: null, resumable: false });
  expect(JSON.parse(snapshotOf(passed)).status).toBe("PASS");

  const failed = twoStepRun("transitions-fail-");
  updateStep(failed, failed.steps[1]!, "running");
  recordStepVerdict(failed, failed.steps[1]!, { ok: false, failKind: "technical" });
  updateStep(failed, failed.steps[1]!, "failed", "exit code 2");
  expect(failed.status).toBeUndefined();
  expect(failed.outcome).toBeUndefined();
  finalizeRun(failed, { failed: true });
  expect(failed.status).toBe("FAIL");
  expect(failed.outcome).toMatchObject({ phase: "b", reason: "exit code 2", failKind: "technical", resumable: true });
  expect(JSON.parse(snapshotOf(failed)).outcome.failKind).toBe("technical");
});

test("finalizeRun: a run that crashed between its last step and its verdict is finalized from its steps", () => {
  // What resume hands over: every step settled, status still RUNNING, no outcome.
  const run = twoStepRun("transitions-crash-");
  run.steps[1]!.status = "done";
  run.status = "RUNNING";

  finalizeRun(run);

  expect(run.status as string).toBe("PASS");
  expect(run.outcome).toMatchObject({ phase: null, reason: null, resumable: false });
  expect(run.total_control).toBeDefined();
  const saved = JSON.parse(snapshotOf(run));
  expect(saved.status).toBe("PASS");
  expect(Date.parse(saved.outcome.at)).toBeGreaterThan(0);
  expect(readRunEvents(run.run_dir).map((event) => event.type)).toEqual(["run.finished"]);
});

test("after an interruption, the refused transitions change neither memory nor snapshot", () => {
  const run = twoStepRun("transitions-aborted-");
  const step = run.steps[1]!;
  updateStep(run, step, "running");
  abortRun(run, "SIGINT");
  expect(run.aborted).toBe(true);
  expect(step.status).toBe("aborted");
  const memory = JSON.stringify({ run: { ...run, steps: undefined }, steps: run.steps });
  const snapshot = snapshotOf(run);
  const events = readRunEvents(run.run_dir).length;

  updateStep(run, step, "failed", "late failure");
  updateStep(run, step, "done");
  recordStepVerdict(run, step, { ok: false, failKind: "technical", failCause: "blocked" });
  absorbStepFailure(run, step, "absorbed late");
  stopRun(run, step, "late stop", { kind: "needs-human", detail: "late stop" });

  expect(JSON.stringify({ run: { ...run, steps: undefined }, steps: run.steps })).toBe(memory);
  expect(snapshotOf(run)).toBe(snapshot);
  expect(readRunEvents(run.run_dir)).toHaveLength(events);
});

test("after an interruption, finalization keeps ABORTED and completes the outcome, totals and snapshot", () => {
  const run = twoStepRun("transitions-aborted-final-");
  const step = run.steps[1]!;
  updateStep(run, step, "running");
  abortRun(run, "SIGTERM");
  // The loop reports what it learned before the signal; none of it outranks the
  // interruption.
  finalizeRun(run, { failed: true, stopped: true, budgetExceeded: true });

  expect(run.status).toBe("ABORTED");
  expect(run.aborted).toBe(true);
  expect(run.outcome).toMatchObject({ phase: "b", reason: "SIGTERM: run interrupted manually", resumable: true });
  expect(run.outcome).not.toHaveProperty("stopKind");
  expect(Date.parse(run.outcome!.at!)).toBeGreaterThan(0);
  expect(run.total_control).toBeDefined();
  const saved = JSON.parse(snapshotOf(run));
  expect(saved.status).toBe("ABORTED");
  expect(saved.aborted).toBe(true);
  expect(saved.outcome.at).toBe(run.outcome!.at);
  expect(readRunEvents(run.run_dir).map((event) => event.type)).toEqual([
    "step.status.changed",
    "step.status.changed",
    "run.aborted",
    "run.finished",
  ]);
});

/** A step a dead runner left `running`, its last attempt settled as interrupted on resume. */
function deadPass(id: string): ReturnType<typeof makeRunStep> {
  const step = makeRunStep({ id, name: id.toUpperCase(), command: "true", runner: "bash" }, { status: "running" });
  step.attempts = [
    {
      attempt: 1,
      kind: "step",
      status: "aborted",
      started_at: "2026-10-16T00:00:00Z",
      log_path: "x",
      interrupted: true,
    },
  ];
  return step;
}

test("abortRun: a pass the runner died in, left running by a selection, is not the step a signal aborts", () => {
  const run = twoStepRun("transitions-abort-dead-pass-");
  const dead = deadPass("dead");
  run.steps.splice(1, 0, dead);
  const live = run.steps[2]!;
  updateStep(run, live, "running");

  abortRun(run, "SIGINT");

  expect(live.status).toBe("aborted");
  // Still `running` with its interrupted attempt: its replay must still be authorized.
  expect(dead.status).toBe("running");
  expect(run.outcome?.phase).toBe("b");
  finalizeRun(run, { setAside: ["dead"] });
  expect(run.outcome?.phase).toBe("b");
});

test("abortRun: with only a dead pass running, no step is marked aborted", () => {
  const run = twoStepRun("transitions-abort-only-dead-");
  const dead = deadPass("dead");
  run.steps.push(dead);

  abortRun(run, "SIGINT");

  expect(run.status).toBe("ABORTED");
  expect(dead.status).toBe("running");
  expect(run.outcome?.phase).toBeNull();
  finalizeRun(run);
  expect(run.outcome).toMatchObject({ phase: null, logPath: null });
});

test("finalizeRun: an interrupted run names the step the signal killed, not a sibling that failed before", () => {
  const run = twoStepRun("transitions-abort-after-sibling-failure-");
  const [a, b] = run.steps as [RunStep, RunStep];
  updateStep(run, a, "running");
  updateStep(run, b, "running");
  updateStep(run, a, "failed", "boom");

  abortRun(run, "SIGINT");
  finalizeRun(run, { failed: true });

  expect(run.status).toBe("ABORTED");
  expect(run.outcome).toMatchObject({ phase: "b", reason: "SIGINT: run interrupted manually" });
});

test("stopRun: a later step's stop never replaces an earlier one's, and an earlier one's does", () => {
  const run = twoStepRun("transitions-stop-order-");
  const [a, b] = run.steps as [RunStep, RunStep];

  stopRun(run, a, "a blocked", { kind: "blocked", detail: "a blocked" });
  stopRun(run, b, "b blocked", { kind: "blocked", detail: "b blocked" });
  expect(run.outcome).toMatchObject({ phase: "a", reason: "a blocked" });

  const reversed = twoStepRun("transitions-stop-order-reversed-");
  const [first, second] = reversed.steps as [RunStep, RunStep];
  stopRun(reversed, second, "b blocked", { kind: "blocked", detail: "b blocked" });
  stopRun(reversed, first, "a wrote", { kind: "needs-decision", detail: "a wrote" });
  finalizeRun(reversed, { stopped: true });
  expect(reversed.outcome).toMatchObject({ phase: "a", reason: "a wrote", stop: { kind: "needs-decision" } });
});

test("finalizeRun: a failed step the selection set aside is not named as the cause of a later failure or stop", () => {
  const failing = twoStepRun("transitions-set-aside-fail-");
  const setAside = makeRunStep({ id: "old", name: "Old", command: "true", runner: "bash" }, { status: "failed" });
  setAside.errors = "old failure";
  failing.steps.unshift(setAside);
  updateStep(failing, failing.steps[2]!, "running");
  updateStep(failing, failing.steps[2]!, "failed", "exit code 2");

  finalizeRun(failing, { failed: true, setAside: ["old"] });

  expect(failing.status).toBe("FAIL");
  expect(failing.outcome).toMatchObject({ phase: "b", reason: "exit code 2" });

  const stopped = twoStepRun("transitions-set-aside-stop-");
  const old = makeRunStep({ id: "old", name: "Old", command: "true", runner: "bash" }, { status: "failed" });
  stopped.steps.unshift(old);
  stopRun(stopped, stopped.steps[1]!, "until reached", { kind: "until", detail: "until reached" });

  finalizeRun(stopped, { stopped: true, untilStop: true, setAside: ["old"] });

  expect(stopped.status).toBe("STOPPED");
  expect(stopped.outcome).toMatchObject({ phase: "a", stop: { kind: "until" } });
  // Without the selection, the stop still names the run: its reason belongs to
  // "a", so the phase does too, never the failed step beside it.
  finalizeRun(stopped, { stopped: true });
  expect(stopped.outcome).toMatchObject({ phase: "a", reason: "until reached", stop: { kind: "until" } });
});

test("reportLiveCost: a tick without a model keeps the model an earlier tick reported", () => {
  const run = twoStepRun("transitions-live-model-");
  const step = run.steps[1]!;
  updateStep(run, step, "running");

  reportLiveCost(run, step, 0.1, "claude-opus-5-5");
  reportLiveCost(run, step, 0.2);

  expect(run.executing?.get(step.id)).toEqual({ costUsd: 0.2, model: "claude-opus-5-5" });
});

test("clearLiveCost: forgets the model with the estimate, and leaves the step executing", () => {
  const run = twoStepRun("transitions-live-clear-");
  const step = run.steps[1]!;
  updateStep(run, step, "running");
  reportLiveCost(run, step, 0.1, "claude-opus-5-5");

  clearLiveCost(run, step);

  expect(run.executing?.get(step.id)).toEqual({});
});

test("reportLiveCost: a step this process is not executing has nothing to charge it to", () => {
  const run = twoStepRun("transitions-live-idle-");
  const step = run.steps[1]!;

  reportLiveCost(run, step, 0.1);
  clearLiveCost(run, step);
  expect(run.executing).toBeUndefined();

  updateStep(run, step, "running");
  updateStep(run, step, "done");
  reportLiveCost(run, step, 0.1);
  expect(run.executing?.has(step.id)).toBe(false);
});

test("abortRun: every step in flight closes on its own estimate, and the outcome names the first", () => {
  const run = twoStepRun("transitions-abort-two-");
  const [first, second] = run.steps as [RunStep, RunStep];
  // Started in the reverse of pipeline order: each estimate must follow its step,
  // and the outcome the pipeline order, whichever started first.
  updateStep(run, second, "running");
  updateStep(run, first, "running");
  openAttempt(run, first, { kind: "step", command: "x" });
  openAttempt(run, second, { kind: "step", command: "x" });
  reportLiveCost(run, first, 0.1, "model-a");
  reportLiveCost(run, second, 0.2, "model-b");

  abortRun(run, "SIGINT");

  expect(first.status).toBe("aborted");
  expect(second.status).toBe("aborted");
  expect(first.attempts[0]?.control).toMatchObject({ total_cost_usd: 0.1, model: "model-a", cost_estimated: true });
  expect(second.attempts[0]?.control).toMatchObject({ total_cost_usd: 0.2, model: "model-b", cost_estimated: true });
  expect(run.total_control?.total_cost_usd).toBeCloseTo(0.3);
  expect(run.outcome?.phase).toBe("a");
  expect(run.outcome?.logPath).toBe(first.attempts[0]?.log_path);
  expect(run.executing?.size).toBe(0);
  const events = readRunEvents(run.run_dir);
  expect(events.slice(-5).map((event) => `${event.type}:${(event as { stepId?: string }).stepId ?? ""}`)).toEqual([
    "step.attempt.finished:a",
    "step.status.changed:a",
    "step.attempt.finished:b",
    "step.status.changed:b",
    "run.aborted:",
  ]);
  expect(JSON.parse(snapshotOf(run))).toMatchObject({
    status: "ABORTED",
    steps: [{ status: "aborted" }, { status: "aborted" }],
  });
});

test("abortRun: a step left running by a dead runner is not one this process is executing", () => {
  const run = twoStepRun("transitions-abort-dead-");
  const [dead, live] = run.steps as [RunStep, RunStep];
  dead.status = "running";
  updateStep(run, live, "running");

  abortRun(run, "SIGINT");

  expect(dead.status).toBe("running");
  expect(live.status).toBe("aborted");
  expect(run.outcome?.phase).toBe("b");
});

test("saveRun: transactional saveWithEvents commits snapshot + events in one call without calling eventStore.append", () => {
  const calls: string[] = [];
  const commits: Array<{ snapshot: PersistedRun; events: readonly RunJournalEvent[] }> = [];
  const stateStore: RunStateStore = {
    load: () => null,
    loadLatest: () => null,
    save: () => {
      calls.push("save");
    },
    saveWithEvents: (snapshot, events) => {
      calls.push(`saveWithEvents:${events.map((event) => event.type).join(",")}`);
      commits.push({ snapshot, events });
    },
  };
  const eventStore: RunEventStore = {
    append: (_runId, event) => {
      calls.push(`append:${event.type}`);
    },
    read: () => [],
  };

  const run = twoStepRun("transitions-tx-");
  run.runId = "tx-run";
  run.stateStore = stateStore;
  run.eventStore = eventStore;
  const step = run.steps[1]!;

  updateStep(run, step, "running");
  openAttempt(run, step, { kind: "step", command: "" });
  abortRun(run, "SIGINT");
  finalizeRun(run);

  expect(calls).toEqual([
    "saveWithEvents:step.status.changed",
    "saveWithEvents:step.attempt.started",
    "saveWithEvents:step.attempt.finished,step.status.changed,run.aborted",
    "saveWithEvents:run.finished",
  ]);
  expect(commits).toHaveLength(4);
  expect(commits[0]!.snapshot.steps[1]!.status).toBe("running");
  expect(commits[1]!.snapshot.steps[1]!.attempts).toHaveLength(1);
  expect(commits[2]!.snapshot.status).toBe("ABORTED");
  expect(commits[3]!.snapshot.status).toBe("ABORTED");
  expect(commits.every((commit) => commit.events.every((event) => event.runId === "tx-run"))).toBe(true);
});

test("saveRun: falls back to save followed by eventStore.append when saveWithEvents is absent", () => {
  const calls: string[] = [];
  const stateStore: RunStateStore = {
    load: () => null,
    loadLatest: () => null,
    save: () => {
      calls.push("save");
    },
  };
  const eventStore: RunEventStore = {
    append: (_runId, event) => {
      calls.push(`append:${event.type}`);
    },
    read: () => [],
  };

  const run = twoStepRun("transitions-fallback-");
  run.runId = "fallback-run";
  run.stateStore = stateStore;
  run.eventStore = eventStore;
  const step = run.steps[1]!;

  updateStep(run, step, "running");
  openAttempt(run, step, { kind: "step", command: "" });
  abortRun(run, "SIGINT");
  finalizeRun(run);

  expect(calls).toEqual([
    "save",
    "append:step.status.changed",
    "save",
    "append:step.attempt.started",
    "save",
    "append:step.attempt.finished",
    "append:step.status.changed",
    "append:run.aborted",
    "save",
    "append:run.finished",
  ]);
});
