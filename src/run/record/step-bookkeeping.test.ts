import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRunJson, readRunState } from "../../../tests/runs-db.ts";
import { freezeOrchestrationItems, openOrchestration } from "./child-transitions.js";
import type { Run, RunStep } from "./run.js";
import { readRunEvents } from "./run-journal.js";
import { saveRun } from "./run-repository.js";
import { makeRunStep } from "./run-step.js";
import {
  bindSession,
  consumeRetry,
  recordDecision,
  recordSkip,
  recordUnavailableSource,
  refundRetry,
} from "./step-bookkeeping.js";

function makeRun(step: RunStep): Run {
  const dir = mkdtempSync(join(tmpdir(), "step-bookkeeping-"));
  return { name: "p", pipeline: "p", pipeline_path: "p.ts", run_dir: dir, steps: [step] };
}

/** A run whose row exists, so a journal-only write has a run to belong to. */
function registeredRun(step: RunStep): Run {
  const run = makeRun(step);
  saveRun(run);
  return run;
}

const ROOT_LINEAGE = [{ pipelinePath: "/pipelines/p.ts", ticket: "T-1" }];

function runningStep(): RunStep {
  return makeRunStep({ id: "a", name: "a", command: "work", runner: "bash" }, { status: "running" });
}

function savedStep(run: Run) {
  return readRunState(run.run_dir)?.steps[0];
}

test("retry quota: each attempt is counted and persisted before it runs, each quota on its own", () => {
  const step = runningStep();
  const run = makeRun(step);

  expect(consumeRetry(run, step, "retries")).toBe(1);
  expect(consumeRetry(run, step, "timeout_retries")).toBe(1);
  expect(consumeRetry(run, step, "retries")).toBe(2);

  expect(savedStep(run)).toMatchObject({ retries: 2, timeout_retries: 1 });
});

test("retry quota: only an attempt the cost guard cut short gives its quota back", () => {
  const step = runningStep();
  const run = makeRun(step);
  consumeRetry(run, step, "retries");
  consumeRetry(run, step, "retries");

  expect(refundRetry(run, step, "retries", {})).toBe(false);
  expect(refundRetry(run, step, "retries", { budgetExceeded: false, costUnaccounted: false })).toBe(false);
  expect(step.retries).toBe(2);

  expect(refundRetry(run, step, "retries", { budgetExceeded: true })).toBe(true);
  expect(refundRetry(run, step, "retries", { costUnaccounted: true })).toBe(true);
  expect(step.retries).toBe(0);
  expect(savedStep(run)?.retries).toBe(0);
});

test("session: the session a step continues is persisted at once", () => {
  const step = runningStep();
  const run = makeRun(step);
  const session = { provider: "claude", id: "sess-1", resumable: true };

  bindSession(run, step, session);

  expect(step.session).toEqual(session);
  expect(savedStep(run)?.session).toEqual(session);
});

test("unavailable source: journaled for the step, the snapshot untouched", () => {
  const step = runningStep();
  const run = registeredRun(step);
  const before = readRunJson(run.run_dir);

  recordUnavailableSource(run, step, { source: "ticket", reason: "tracker unreachable" });

  expect(readRunEvents(run.run_dir)).toMatchObject([
    { type: "step.source.unavailable", stepId: "a", source: "ticket", reason: "tracker unreachable" },
  ]);
  expect(readRunJson(run.run_dir)).toEqual(before);
});

test("admission's skips: journaled only, the snapshot does not carry them", () => {
  const step = runningStep();
  const run = registeredRun(step);
  const before = readRunJson(run.run_dir);

  recordSkip(run, step, { reason: "outputs up to date with declared inputs", freshness: "abc" });
  recordSkip(run, step, { reason: "operator selection" });

  const events = readRunEvents(run.run_dir).map(({ ts: _ts, runId: _runId, ...event }) => event);
  expect(events).toEqual([
    { type: "step.skipped", stepId: "a", reason: "outputs up to date with declared inputs", freshness: "abc" },
    { type: "step.skipped", stepId: "a", reason: "operator selection" },
  ]);
  // A skip settles the step through `updateStep`, which saves; the record itself does not.
  expect(step.status).toBe("running");
  expect(readRunJson(run.run_dir)).toEqual(before);
});

test("decision: journaled as an approval or a rejection, then the run is persisted", () => {
  const run = makeRun(runningStep());

  recordDecision(run, { subject: "plan", decision: "applied" });
  recordDecision(run, { subject: "plan", decision: "rejected", reason: "too broad", round: 2 });

  const events = readRunEvents(run.run_dir);
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ type: "decision.recorded", subject: "plan", decision: "approved" });
  expect(events[0]).not.toHaveProperty("reason");
  expect(events[1]).toMatchObject({ decision: "rejected", reason: "too broad", round: 2 });
  expect(readRunState(run.run_dir)).not.toBeNull();
});

test("orchestration node: opened once, persisted, and refused when its kind changed", () => {
  const step = runningStep();
  const run = makeRun(step);

  const state = openOrchestration(run, step, "forEachPipeline", ROOT_LINEAGE);
  expect(state).toEqual({ kind: "forEachPipeline", children: [] });
  expect(openOrchestration(run, step, "forEachPipeline", ROOT_LINEAGE)).toBe(state);
  expect(savedStep(run)?.orchestration).toEqual({ kind: "forEachPipeline", children: [] });

  expect(() => openOrchestration(run, step, "runPipeline", ROOT_LINEAGE)).toThrow(
    /orchestration type changed during resume/,
  );
});

test("orchestration node: the items are frozen as a copy and persisted", () => {
  const step = runningStep();
  const run = makeRun(step);
  const state = openOrchestration(run, step, "forEachPipeline", ROOT_LINEAGE);
  const items = ["T-1", "T-2"];

  const frozen = freezeOrchestrationItems(run, state, items);
  items.push("T-3");

  expect(frozen).toEqual(["T-1", "T-2"]);
  expect(state.items).toBe(frozen);
  expect(savedStep(run)?.orchestration?.items).toEqual(["T-1", "T-2"]);
});

test("orchestration node: the snapshot that opens it carries the run's lineage, recorded once", () => {
  const step = runningStep();
  const run = makeRun(step);

  openOrchestration(run, step, "runPipeline", ROOT_LINEAGE);
  expect(readRunState(run.run_dir)?.pipelineLineage).toEqual(ROOT_LINEAGE);

  const booted = [...ROOT_LINEAGE, { pipelinePath: "/pipelines/child.ts", ticket: "T-1-01" }];
  const child = makeRun(runningStep());
  child.pipelineLineage = booted;
  openOrchestration(child, child.steps[0]!, "runPipeline", ROOT_LINEAGE);
  expect(readRunState(child.run_dir)?.pipelineLineage).toEqual(booted);
});
