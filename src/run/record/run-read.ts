//
// How code outside the run record reads a run: the snapshot, and the status a
// reader shows (`effectiveStatus`, asked with `isRunHeld`). Every reader — the
// dashboard, `--inspect`, `close`, the dispatch loop — takes the run from here.
// Statuses, attempts, sessions, spend and children come from the snapshot alone;
// the journal is read for display only (`readRunHistory.events`), and the
// activity of a live run from the tail of its feed (`lastFeedEvent`).

import { basename } from "node:path";
import { isLogicalSegment } from "../../shared/language/artifact-ports.js";
import type { PipelineContext } from "../../shared/language/context.js";
import type { RawJournalEvent, RunJournalEvent, RunJournalKnownEvent } from "../journal.js";
import type { PersistedAttempt, PersistedRun } from "../persisted.js";
import type { RunStateSnapshot } from "../storage-ports.js";
import type { RunClosure } from "./closure.js";
import { readRunEvents } from "./run-journal.js";
import { type EffectiveRunStatus, effectiveStatus } from "./run-status.js";
import { readFeedTailAt } from "./stores/file-run-event-store.js";
import { isRunHeld, type RunsLocation, runStoreAt, runsLocationOf } from "./stores/run-storage.js";
import type { StoredRun } from "./stores/sqlite-run-store.js";

/** A run as every reader sees it. */
export interface RunRead {
  readonly runId: string;
  readonly pipeline: string;
  readonly ticket?: string;
  /** Directory holding on-disk attempt logs and `feed.jsonl`. */
  readonly logDir: string;
  /** Alias of `logDir` retained during migration; callers should prefer `logDir`. */
  readonly runDir: string;
  readonly state: PersistedRun;
  readonly status: EffectiveRunStatus;
  /** No verdict and no live holder: the runner died. `status` is then `ABORTED`. */
  readonly interrupted: boolean;
  /** Raw human closure attached to this run, if any (check `isClosureCurrent` for currency). */
  readonly closure?: RunClosure;
}

interface ReadableRun {
  runId: string;
  logDir: string;
  state: PersistedRun;
  closure?: RunClosure;
}

/** `holdable` is false for a snapshot no process can hold (one a foreign store listed). */
function runReadOf(run: ReadableRun, holdable: boolean): RunRead {
  const { status, interrupted } = effectiveStatus(run.state, () => holdable && isRunHeld(run.runId));
  return {
    runId: run.runId,
    pipeline: run.state.pipeline,
    ...(run.state.ticket !== undefined ? { ticket: run.state.ticket } : {}),
    logDir: run.logDir,
    runDir: run.logDir,
    state: run.state,
    status,
    interrupted,
    ...(run.closure ? { closure: run.closure } : {}),
  };
}

/** A run the runs database stores, read like every other. */
export function readStoredRun(stored: StoredRun): RunRead {
  return runReadOf(stored, true);
}

function updatedMs(state: PersistedRun): number {
  const stamp = state.updatedAt ?? state.createdAt;
  const parsed = stamp ? Date.parse(stamp) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/** The run whose logs live in `runDir` (a directory the runner allocated is
 *  named after its run), or `null` when no readable run is stored for it. */
export function readRun(runDir: string, location: RunsLocation): RunRead | null {
  const store = runStoreAt(location);
  const runId = store.runIdAt(runDir) ?? basename(runDir);
  if (!isLogicalSegment(runId)) return null;
  const stored = store.loadStored(runId);
  return stored ? readStoredRun(stored) : null;
}

/** The run `latest` selects for `pipeline` and `ticket`, or `null`. */
export function readLatestRun(pipeline: string, ticket?: string, context?: PipelineContext): RunRead | null {
  const read = runStoreAt(runsLocationOf(context)).readLatest(pipeline, ticket);
  return read?.kind === "valid" ? readStoredRun(read.run) : null;
}

/** A run a store listed (`RunStateStore.listSnapshots`), read like `readRun`. A
 *  snapshot listed without its directory comes from a store no runner holds. */
export function readListedRun(listed: RunStateSnapshot, _location: RunsLocation): RunRead {
  const logDir = listed.logDir ?? listed.runDir ?? "";
  const runId = listed.state.runId && listed.state.runId.length > 0 ? listed.state.runId : basename(logDir);
  return runReadOf(
    { runId, logDir, state: listed.state, ...(listed.closure ? { closure: listed.closure } : {}) },
    logDir !== "",
  );
}

/** Whether `ticket` has at least one run under `location`. */
export function hasWorkItemRuns(location: RunsLocation, ticket: string): boolean {
  return runStoreAt(location).listStored({ ticket }).length > 0;
}

/** Latest run of each pipeline for `ticket`, most recently updated first. */
export function listWorkItemLatestRuns(location: RunsLocation, ticket: string): RunRead[] {
  return runStoreAt(location)
    .listStored({ ticket })
    .filter((stored) => stored.isLatest)
    .map(readStoredRun)
    .sort((a, b) => updatedMs(b.state) - updatedMs(a.state));
}

/** Every root (non-child) run of `ticket`, with `current: true` on the single
 *  most-recently-updated latest run across pipelines. */
export function listWorkItemRootRuns(location: RunsLocation, ticket: string): Array<RunRead & { current: boolean }> {
  const roots = runStoreAt(location).listStored({ ticket, rootsOnly: true });
  const current = roots
    .filter((stored) => stored.isLatest)
    .sort((a, b) => updatedMs(b.state) - updatedMs(a.state))[0]?.runId;
  return roots.map((stored) => ({ ...readStoredRun(stored), current: stored.runId === current }));
}

/** Read a composed child run launched by `parent`, or `null` when the child
 *  reference is unsafe, missing, or unreadable. */
export function readChildRun(
  _parent: Pick<RunRead, "logDir" | "state">,
  child: { pipeline: string; runId?: string; ticket?: string },
  location: RunsLocation,
): RunRead | null {
  // The id comes from a snapshot: it must stay a plain name.
  if (child.runId === undefined || !isLogicalSegment(child.runId)) return null;
  const stored = runStoreAt(location).loadStored(child.runId);
  return stored && stored.state.pipeline === child.pipeline ? readStoredRun(stored) : null;
}

/** The attempts of a run, from its snapshot, and its journal for display. */
export interface RunHistory {
  /** Attempts of every step, from the snapshot. */
  attempts: ReadonlyMap<string, PersistedAttempt[]>;
  /** Contracted events, in journal order; empty when the run has no journal. A timeline only. */
  events: readonly RunJournalEvent[];
}

/** Attempts of a run from its snapshot and contracted journal events for display. */
export function readRunHistory(run: Pick<RunRead, "logDir" | "state">): RunHistory;
export function readRunHistory(runDir: string, state: PersistedRun): RunHistory;
export function readRunHistory(
  runOrDir: string | Pick<RunRead, "logDir" | "state">,
  maybeState?: PersistedRun,
): RunHistory {
  const [logDir, state] = typeof runOrDir === "string" ? [runOrDir, maybeState] : [runOrDir.logDir, runOrDir.state];
  if (!state) throw new Error("readRunHistory requires a persisted run state");
  const attempts = new Map(state.steps.map((step) => [step.id, step.attempts ?? []]));
  return { attempts, events: readRunEvents({ logDir, ...(state.runId ? { runId: state.runId } : {}) }) };
}

/** The last line of the run's feed (`feed.jsonl`), read from a bounded tail in
 *  `logDir`: its lines say what a live run is doing. `undefined` when the feed
 *  is absent, empty, or holds no parsable line. */
export function lastFeedEvent(logDir: string, maxBytes: number): RawJournalEvent | RunJournalKnownEvent | undefined {
  return readFeedTailAt(logDir, { maxBytes }).entries.at(-1)?.event;
}
