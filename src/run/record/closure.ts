//
// A human closure of a run: "this ticket was finished by hand, stop showing it".
//
// It lives in its own columns of the run's row rather than inside the snapshot,
// so the snapshot — the source of truth for resuming — keeps the status the
// runner gave it. A closure never turns a FAIL into a PASS; it only says nobody
// is waiting on that FAIL any more.
//
// A closure is bound to the snapshot it was taken on through `runUpdatedAt`: the
// moment the runner writes that snapshot again (a rerun, an approval and rerun),
// the closure no longer describes the run and readers ignore it. Nothing has to
// remember to delete it.

import { basename } from "node:path";
import { clearRunClosure, setRunClosure, withRunsDb } from "../db/index.js";
import type { PersistedRun } from "../persisted.js";

export interface RunClosure {
  schemaVersion: 1;
  closedAt: string;
  /** Who closed it, as `decisionActor()` resolved it. */
  closedBy: string;
  /** `updatedAt` of the snapshot at closing time: the closure applies to that
   *  snapshot only. */
  runUpdatedAt: string;
}

/** True while the snapshot is still the one the closure was taken on. */
export function isClosureCurrent(closure: RunClosure, state: PersistedRun): boolean {
  return (state.updatedAt ?? state.createdAt) === closure.runUpdatedAt;
}

/** Build the closure of `state`, taken now by `actor`. */
export function closureOf(state: PersistedRun, actor: string, now: Date = new Date()): RunClosure {
  return {
    schemaVersion: 1,
    closedAt: now.toISOString(),
    closedBy: actor,
    runUpdatedAt: state.updatedAt ?? state.createdAt ?? "",
  };
}

/** Run handle accepted by closure operations. */
export interface ClosableRun {
  readonly runId?: string;
  readonly logDir: string;
  readonly state: PersistedRun;
}

function runIdOf(run: Pick<ClosableRun, "runId" | "logDir"> & { readonly state?: PersistedRun }): string {
  return run.runId ?? run.state?.runId ?? basename(run.logDir);
}

/** Record a human closure on `run` by `actor`, returning the written closure. */
export function closeRun(run: ClosableRun, actor: string, now: Date = new Date()): RunClosure {
  const closure = closureOf(run.state, actor, now);
  const runId = runIdOf(run);
  const written = withRunsDb({}, (db) => setRunClosure(db, runId, closure));
  if (!written) throw new Error(`Cannot close run ${runId}: it is not in the runs database.`);
  return closure;
}

/** Remove any human closure on `run`. Returns `true` if a closure existed and was removed. */
export function reopenRun(run: Pick<ClosableRun, "runId" | "logDir"> & { readonly state?: PersistedRun }): boolean {
  const runId = runIdOf(run);
  return withRunsDb({}, (db) => clearRunClosure(db, runId));
}
