//
// Select a resumed run when `latest` is not enough.
//
// By default the opening resumes `latest` only when resumeDecision allows it.
// Manually interrupted runs (SIGINT → ABORTED) now resume by default; only runs
// whose outcome opted out (`resumable: false`, including snapshots aborted before
// that policy) are discarded and silently start over.
//
// This module explains what was discarded and lets users select it with
// `--run <runId>`, and selects the run `--start-at` forks.

import { join } from "node:path";
import type { PipelineContext } from "../../shared/language/context.js";
import { errorMessage } from "../../shared/lib/errors.js";
import type { PersistedRun } from "../persisted.js";
import type { DeepReadonly } from "../run.js";
import { createRunRef } from "../storage-ports.js";
import { remainingWork, resumeDecision } from "./run-predicates.js";
import { describeRunSnapshotProblem, type InvalidRunSnapshotDiagnostic } from "./run-snapshot.js";
import { isFinishedStatus } from "./run-status.js";
import {
  claimRun,
  markLatestRun,
  pipelineRunsDir,
  releaseRun,
  resolveLatestRun,
  runLockHolder,
  runStoreAt,
  runsLocationOf,
} from "./stores/run-storage.js";
import { type StoredRun, storedRunLabel } from "./stores/sqlite-run-store.js";

export interface ExplicitRunSelection {
  dir: string;
  strictSnapshot: {
    releaseRunLock: boolean;
    expectedIdentity: { runId: string; pipeline: string; ticket?: string };
  };
  /** Make the run `latest` only after boot has re-read the selected snapshot. */
  commit(): void;
  /** Used if boot stops before the selected run becomes live. */
  release(): void;
}

function explicitSnapshotError(diagnostic: InvalidRunSnapshotDiagnostic): Error {
  return new Error(
    `--run: ${diagnostic.kind === "absent" ? "run not found; " : ""}selected snapshot ${diagnostic.path} ` +
      `${describeRunSnapshotProblem(diagnostic)}. ` +
      `Inspect or restore the run, or use --fresh to start a new run.`,
  );
}

/** The run `--run` names, its identity checked. The identity is validated via
 *  `createRunRef` instead of sanitized. */
function readNamedRun(
  pipelineName: string,
  ticket: string | undefined,
  runId: string,
  context?: PipelineContext,
): StoredRun {
  try {
    createRunRef({ runId, pipeline: pipelineName, ticket });
  } catch (error) {
    // `../other-pipeline/xxx` stops here: createRunRef rejects non-logical run IDs.
    throw new Error(`--run: invalid run identity "${runId}" — ${errorMessage(error)}`, { cause: error });
  }
  const store = runStoreAt(runsLocationOf(context));
  const read = store.readStored(runId);
  // A run of another project is not one this invocation can name.
  if (read.kind === "valid" && read.run.projectRoot !== store.projectRoot) {
    throw explicitSnapshotError({ kind: "absent", path: storedRunLabel(runId) });
  }
  if (read.kind !== "valid") throw explicitSnapshotError(read);
  const snapshot = read.run.state;
  const identity = [
    ["runId", snapshot.runId, runId],
    ["pipeline", snapshot.pipeline, pipelineName],
    ["ticket", snapshot.ticket, ticket],
  ] as const;
  const mismatches = identity
    .filter(([, actual, expected]) => actual !== expected)
    .map(([field, , expected]) => `${field} (expected ${String(expected)})`);
  if (mismatches.length > 0) {
    throw new Error(`--run: snapshot identity mismatch for "${runId}": ${mismatches.join(", ")}`);
  }
  return read.run;
}

function logDirOf(stored: StoredRun, pipelineName: string, ticket: string | undefined, context?: PipelineContext) {
  return stored.logDir || join(pipelineRunsDir(pipelineName, ticket, context), stored.runId);
}

/**
 * The run selected by `--run`. Validation is strict: resuming the wrong run
 * costs more than failing immediately.
 *
 * Naming a run is the decision, so this path does not consult `resumeDecision`:
 * a run whose outcome opted out of automatic resume is still accepted. It only
 * refuses a run with nothing left to do — no pending step and no missing
 * verdict. A settled-but-unfinalized run (crash between the last step and
 * `finalizeRun`) has no pending step yet still owes its verdict, and automatic
 * resume accepts it; refusing it here would leave it unreachable.
 */
export function selectExplicitRun(
  pipelineName: string,
  ticket: string | undefined,
  runId: string,
  context?: PipelineContext,
): ExplicitRunSelection {
  const stored = readNamedRun(pipelineName, ticket, runId, context);
  const remaining = remainingWork(stored.state);
  if (remaining.steps.length === 0 && !remaining.verdictOwed) {
    throw new Error(`--run: run "${runId}" has no remaining step to execute — nothing to resume.`);
  }

  // An explicit resume is still a resume: it must take the same single-writer
  // lock as `latest` adoption, or two runners interleave snapshots and journal entries.
  const claim = claimRun(runId);
  if (!claim.ok) {
    throw new Error(
      `--run: run "${runId}" is already held by another runner process (pid ${claim.holder}).` +
        ` Wait for it to finish, or resume a different run.`,
    );
  }
  return {
    dir: logDirOf(stored, pipelineName, ticket, context),
    strictSnapshot: {
      releaseRunLock: claim.acquired,
      expectedIdentity: { runId, pipeline: pipelineName, ticket },
    },
    // Without it, latest would still select the discarded run and the next
    // invocation without --run would start over. Committed after boot's final
    // read so a run that disappears in that window cannot become `latest`.
    commit: () => markLatestRun(runId),
    release: () => {
      if (claim.acquired) releaseRun(runId);
    },
  };
}

/** The run `--start-at` forks, read before anything is written. */
export interface ForkSource {
  runId: string;
  dir: string;
  snapshot: DeepReadonly<PersistedRun>;
}

/**
 * Select the run `--start-at` forks: `--run <id>`, or else `latest`, whatever
 * its status. Read-only: the lock is only asked who holds it, and `forkRun`
 * claims it later. A composed child is refused (its parent owns its budget and
 * its lineage), and so is an older run while a different unfinished one is
 * `latest`, which forking the older run would strand.
 */
export function selectForkSource(
  pipelineName: string,
  ticket: string | undefined,
  runId: string | undefined,
  context?: PipelineContext,
): ForkSource {
  const latest = resolveLatestRun(pipelineName, ticket, context);
  let stored: StoredRun;
  if (runId === undefined) {
    if (!latest) {
      throw new Error(`--start-at: pipeline "${pipelineName}" has no run to fork. Run it first.`);
    }
    stored = latest;
  } else {
    stored = readNamedRun(pipelineName, ticket, runId, context);
    if (latest && latest.runId !== runId && !isFinishedStatus(latest.state.status)) {
      throw new Error(
        `--start-at: run ${latest.runId} is the latest run of "${pipelineName}" and is unfinished. ` +
          `Fork it (--start-at without --run) or finish it before forking ${runId}.`,
      );
    }
  }
  if (stored.state.parentRunId !== undefined) {
    throw new Error(
      `--start-at: run ${stored.runId} is composed by run ${stored.state.parentRunId}: fork the parent run instead.`,
    );
  }
  const holder = runLockHolder(stored.runId);
  if (holder !== null) {
    throw new Error(
      `--start-at: run ${stored.runId} is held by another runner process (pid ${holder}). ` +
        `Wait for it to finish, then fork it.`,
    );
  }
  return { runId: stored.runId, dir: logDirOf(stored, pipelineName, ticket, context), snapshot: stored.state };
}

/** Convenience wrapper for callers that need only the selected directory.
 * Entry boot uses `selectExplicitRun` so it can defer the `latest` update. */
export function resolveExplicitRunDir(
  pipelineName: string,
  ticket: string | undefined,
  runId: string,
  context?: PipelineContext,
): string {
  const selection = selectExplicitRun(pipelineName, ticket, runId, context);
  selection.commit();
  return selection.dir;
}

/**
 * Warn when latest has unfinished work but resume policy discards it. The verdict
 * comes from the same resumeDecision the opening uses, so the message cannot
 * contradict the actual decision.
 */
export function discardedResumeNotice(
  pipelineName: string,
  ticket: string | undefined,
  context?: PipelineContext,
): string | undefined {
  const latest = resolveLatestRun(pipelineName, ticket, context);
  if (!latest) return undefined;
  const snapshot = latest.state;
  const decision = resumeDecision(snapshot);
  if (decision.resume) return undefined;

  const work = remainingWork(snapshot);
  const remaining = work.steps.length;
  // A discarded run with no pending step can still owe its verdict, and `--run`
  // accepts it: staying silent would leave the only way to reach it unadvertised.
  const owesVerdict = work.verdictOwed;
  if (remaining === 0 && !owesVerdict) return undefined;

  const runId = snapshot.runId;
  const cause =
    snapshot.aborted || snapshot.status === "ABORTED"
      ? "interrupted manually"
      : `status ${snapshot.status ?? "unknown"}`;
  const left = owesVerdict ? "its verdict was never stamped" : `${remaining} step(s) remained`;
  return (
    `Previous run ${runId} (${cause}) was skipped: this run starts from scratch although ${left}.` +
    ` To resume it where it stopped, rerun the same command with --run ${runId}`
  );
}
