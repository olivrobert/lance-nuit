//
// How code outside the run record reads a run: the snapshot, and the status a
// reader shows (`effectiveStatus`, asked with `isRunHeld`). Every reader — the
// dashboard, `--inspect`, `close`, the dispatch loop — takes the run from here.
// Statuses, attempts, sessions, spend and children come from `state.json` alone;
// the journal is read for display only (`readRunHistory.events`), and the
// activity of a live run from the tail of its feed (`lastFeedEvent`).

import { existsSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveTicketDir } from "../../shared/env/tickets.js";
import type { PipelineContext } from "../../shared/language/context.js";
import type { RawJournalEvent, RunJournalEvent, RunJournalKnownEvent } from "../journal.js";
import type { PersistedAttempt, PersistedRun } from "../persisted.js";
import type { RunStateSnapshot } from "../storage-ports.js";
import { type RunClosure, readClosureAt } from "./closure.js";
import { readRunEvents } from "./run-journal.js";
import { readRunSnapshot } from "./run-snapshot.js";
import { type EffectiveRunStatus, effectiveStatus } from "./run-status.js";
import { FileRunEventStore } from "./stores/file-run-event-store.js";
import {
  composedRunDir,
  isRunHeld,
  latestRunDir,
  listWorkItemRuns,
  RUNS_DIRECTORY,
  type RunsLocation,
  runsLocationOf,
  STATE_FILE,
} from "./stores/run-storage.js";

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

/** `holder` is where the runs live, to ask who holds this one; `null` when no
 *  process can (a snapshot listed without its directory). */
function runReadOf(runDir: string, snapshot: PersistedRun, holder: RunsLocation | null): RunRead {
  const { status, interrupted } = effectiveStatus(
    snapshot,
    () => holder !== null && isRunHeld(runDir, snapshot, holder),
  );
  const closure = runDir !== "" ? readClosureAt(runDir) : undefined;
  const runId = snapshot.runId && snapshot.runId.length > 0 ? snapshot.runId : basename(runDir);
  return {
    runId,
    pipeline: snapshot.pipeline,
    ...(snapshot.ticket !== undefined ? { ticket: snapshot.ticket } : {}),
    logDir: runDir,
    runDir,
    state: snapshot,
    status,
    interrupted,
    ...(closure ? { closure } : {}),
  };
}

function workItemDirAt(location: RunsLocation, ticket: string): string {
  const resolved = resolveTicketDir(ticket, location.specPath, location.cwd);
  const resolvedDir = join(location.cwd, location.specPath, resolved);
  if (resolved !== ticket) {
    const directDir = join(location.cwd, location.specPath, ticket);
    if (!existsSync(join(resolvedDir, RUNS_DIRECTORY)) && existsSync(join(directDir, RUNS_DIRECTORY))) {
      return directDir;
    }
  }
  return resolvedDir;
}

function updatedMs(state: PersistedRun): number {
  const stamp = state.updatedAt ?? state.createdAt;
  const parsed = stamp ? Date.parse(stamp) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function safeRealPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Fall back to the raw path if canonicalization fails; missing directories are skipped on read.
    return path;
  }
}

function isChildRun(state: PersistedRun): boolean {
  return typeof state.parentRunId === "string" && state.parentRunId.length > 0;
}

/** The run in `runDir`, or `null` when its snapshot is missing, corrupt or of
 *  another format. `location` is where the project keeps its runs: a composed
 *  child is held by the run that composed it, found from there. */
export function readRun(runDir: string, location: RunsLocation): RunRead | null {
  const snapshot = readRunSnapshot(join(runDir, STATE_FILE));
  return snapshot ? runReadOf(runDir, snapshot, location) : null;
}

/** The run `latest` points at for `pipeline` and `ticket`, or `null`. */
export function readLatestRun(pipeline: string, ticket?: string, context?: PipelineContext): RunRead | null {
  const runDir = latestRunDir(pipeline, ticket, context);
  return runDir ? readRun(runDir, runsLocationOf(context)) : null;
}

/** A run a store listed (`RunStateStore.listSnapshots`), read like `readRun`. A
 *  snapshot listed without its directory has no lock to ask. */
export function readListedRun(listed: RunStateSnapshot, location: RunsLocation): RunRead {
  const runDir = listed.runDir ?? "";
  return runReadOf(runDir, listed.state, runDir === "" ? null : location);
}

/** Whether `ticket` has at least one pipeline run directory under `location`. */
export function hasWorkItemRuns(location: RunsLocation, ticket: string): boolean {
  return listWorkItemRuns(workItemDirAt(location, ticket)).length > 0;
}

/** Latest run of each pipeline for `ticket`, most recently updated first. */
export function listWorkItemLatestRuns(location: RunsLocation, ticket: string): RunRead[] {
  const runs: RunRead[] = [];
  for (const { latest } of listWorkItemRuns(workItemDirAt(location, ticket))) {
    if (!latest) continue;
    const run = readRun(latest, location);
    if (run) runs.push(run);
  }
  return runs.sort((a, b) => updatedMs(b.state) - updatedMs(a.state));
}

/** Every root (non-child) run of `ticket`, deduplicated by real path, with
 *  `current: true` on the single most-recently-updated latest run across pipelines. */
export function listWorkItemRootRuns(location: RunsLocation, ticket: string): Array<RunRead & { current: boolean }> {
  const [selected] = listWorkItemLatestRuns(location, ticket);
  const currentDir = selected ? safeRealPath(selected.logDir) : undefined;
  const seen = new Set<string>();
  const found: Array<RunRead & { current: boolean }> = [];
  for (const { runDirs } of listWorkItemRuns(workItemDirAt(location, ticket))) {
    for (const listed of runDirs) {
      const realDir = safeRealPath(listed);
      if (seen.has(realDir)) continue;
      seen.add(realDir);
      const run = readRun(realDir, location);
      if (!run || isChildRun(run.state)) continue;
      found.push({ ...run, current: realDir === currentDir });
    }
  }
  return found;
}

/** Read a composed child run launched by `parent`, or `null` when the child
 *  reference is unsafe, missing, or unreadable. */
export function readChildRun(
  parent: Pick<RunRead, "logDir" | "state">,
  child: { pipeline: string; runId?: string; ticket?: string },
  location: RunsLocation,
): RunRead | null {
  const dir = composedRunDir(
    { runDir: parent.logDir, ...(parent.state.ticket !== undefined ? { ticket: parent.state.ticket } : {}) },
    child,
    location,
  );
  return dir ? readRun(dir, location) : null;
}

/** The attempts of a run, from its snapshot, and its journal for display. */
export interface RunHistory {
  /** Attempts of every step, from `state.json`. */
  attempts: ReadonlyMap<string, PersistedAttempt[]>;
  /** Contracted events, in journal order; empty when the journal is absent or
   *  unreadable. A timeline only. */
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
  return { attempts, events: readRunEvents(logDir) };
}

/** The last line of the run's feed (`feed.jsonl`), read from a bounded tail in
 *  `logDir`: its lines say what a live run is doing. `undefined` when the feed
 *  is absent, empty, or holds no parsable line. */
export function lastFeedEvent(logDir: string, maxBytes: number): RawJournalEvent | RunJournalKnownEvent | undefined {
  return new FileRunEventStore().readTailAt(logDir, { maxBytes, feed: true }).entries.at(-1)?.event;
}
