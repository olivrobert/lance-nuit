//
// Run snapshot repository: project memory state and write atomically. Transitions
// and resume logic live in their own modules.

import { basename, isAbsolute, relative } from "node:path";
import type { RunJournalEvent } from "../journal.js";
import type { PersistedRun, PersistedStepState } from "../persisted.js";
import type { RunStateStore } from "../storage-ports.js";
import type { Run, RunStep } from "./run.js";
import { appendRunEvents } from "./run-journal.js";
import { RUN_SNAPSHOT_VERSION } from "./schema.js";
import { type NewRunPlacement, SqliteRunStore } from "./stores/sqlite-run-store.js";

/** Extract persistable step state without its definition. */
function persistedStep(step: RunStep): PersistedStepState {
  return {
    id: step.id,
    status: step.status,
    retries: step.retries,
    timeout_retries: step.timeout_retries,
    started_at: step.started_at,
    finished_at: step.finished_at,
    session: step.session,
    profile: step.profile,
    control: step.control,
    usage: step.usage,
    errors: step.errors,
    fail_kind: step.fail_kind,
    fail_cause: step.fail_cause,
    orchestration: step.orchestration,
    attempts: step.attempts,
  };
}

function persistedRun(run: Run): PersistedRun {
  const pipelinePath = isAbsolute(run.pipeline_path)
    ? relative(process.cwd(), run.pipeline_path).replaceAll("\\", "/")
    : run.pipeline_path;
  return {
    schemaVersion: RUN_SNAPSHOT_VERSION,
    runId: run.runId,
    name: run.name,
    ticket: run.ticket,
    pipeline: run.pipeline,
    pipeline_path: pipelinePath,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    status: run.status,
    outcome: run.outcome,
    max_cost_usd: run.max_cost_usd,
    parentRunId: run.parentRunId,
    parentNodeId: run.parentNodeId,
    rootRunId: run.rootRunId,
    budgetScopeId: run.budgetScopeId,
    lot: run.lot,
    pipelineLineage: run.pipelineLineage,
    steps: run.steps.map(persistedStep),
    total_control: run.total_control,
    total_usage: run.total_usage,
    aborted: run.aborted,
    stopped_reason: run.stopped_reason,
    worktree: run.worktree,
    cwd: run.cwd,
    budget_exceeded: run.budget_exceeded,
    budget_approved: run.budget_approved,
    // Both accounting facts persist here, and are restored by `run-opening.ts`
    // alone: one owner for the write, one for the read, exactly as for
    // `budget_exceeded` / `budget_approved`.
    cost_unaccounted: run.cost_unaccounted,
    allow_unmetered: run.allow_unmetered,
    specPath: run.specPath,
    forkedFrom: run.forkedFrom,
    startAt: run.startAt,
    inheritedSpendUsd: run.inheritedSpendUsd,
    supersededBy: run.supersededBy,
  };
}

/** The run's store, or the runs database of the project it runs in; a run that
 *  does not say where it runs belongs to the project holding its directory. */
function storeOf(run: Run): RunStateStore {
  return run.stateStore ?? new SqliteRunStore({ cwd: run.cwd ?? run.run_dir, ticket: run.ticket });
}

/**
 * Write a complete snapshot through the configured store, optionally paired
 * with the journal events of the same transition. A transactional store commits
 * both at once; otherwise the snapshot is persisted first and the events
 * appended best-effort, so the journal never describes a state that was not saved.
 *
 * `created` is the first save of a new run: the database records the run with
 * its lock and its `latest` selection in the same transaction.
 */
export function saveRun(run: Run, events?: readonly RunJournalEvent[], created?: NewRunPlacement): void {
  if (run.readOnly) {
    throw new Error(
      `Run ${run.runId ?? run.run_dir} is finished (${run.status}): its snapshot is never written again.`,
    );
  }
  // SIGINT/SIGTERM persists ABORTED first. In-flight awaits may then save their
  // result; do not let them overwrite the abort snapshot with transient state.
  // abortRun and finalizeRun have already set status=ABORTED and are allowed through.
  if (run.aborted && run.status !== "ABORTED") return;
  run.schemaVersion = RUN_SNAPSHOT_VERSION;
  run.runId ??= basename(run.run_dir);
  run.updatedAt = new Date().toISOString();
  const snapshot = persistedRun(run);
  const stampedEvents =
    events && events.length > 0 && run.runId
      ? events.map((event) => (event.runId ? event : { ...event, runId: run.runId }))
      : events;
  const store = storeOf(run);
  const pending = stampedEvents ?? [];
  if (store instanceof SqliteRunStore) {
    if (created) store.insertAt(snapshot, run.run_dir, pending, created);
    else store.saveAt(snapshot, run.run_dir, pending);
    return;
  }
  if (pending.length > 0 && store.saveWithEvents) {
    store.saveWithEvents(snapshot, pending);
    return;
  }
  store.save(snapshot);
  if (pending.length > 0) appendRunEvents(run, pending);
}
