//
// Append-only run journal: a trace of the contract events, committed with the
// snapshot each transition saves. No execution decision reads it — resume,
// numbering, spend and child identity come from the snapshot alone.
//
// Writing is strict: `appendRunEvent` accepts only the payload the event type
// declares in `run/journal.ts`. Reading is tolerant: `readRunEvents` hands the
// display readers the contracted events, `readRunJournal` hands a diagnostic the
// complete envelope with its counters, and an absent journal reads as empty.

import { basename, isAbsolute, relative } from "node:path";
import type {
  JournalEntry,
  RunJournalCounts,
  RunJournalEvent,
  RunJournalEventType,
  RunJournalKnownEvent,
} from "../journal.js";
import type { RunEventStore } from "../storage-ports.js";
import type { Run } from "./run.js";
import { SqliteRunStore } from "./stores/sqlite-run-store.js";

export type { JournalEntry, RunJournalCounts, RunJournalEvent } from "../journal.js";

export function relativeRunPath(runDir: string, path: string | null | undefined): string | null {
  if (!path) return null;
  const value = (isAbsolute(path) ? relative(runDir, path) : path).replaceAll("\\", "/");
  return value || ".";
}

/** Append a fact. A failed append must not interrupt the run: the store reports
 * the first failure once, and the snapshot already holds the transition. */
export type RunEventTarget = Pick<Run, "run_dir" | "runId" | "eventStore">;

/** Source a journal reader accepts: a run directory, an in-memory run target, or
 *  a read model carrying `logDir` / `runDir`. */
export type RunEventSource =
  | RunEventTarget
  | { readonly logDir: string; readonly runId?: string; readonly eventStore?: RunEventStore }
  | { readonly runDir: string; readonly runId?: string; readonly eventStore?: RunEventStore };

/** Payload of one event type: the type's own fields, minus the identity
 *  `makeRunEvent` stamps itself. */
export type JournalInput<T extends RunJournalEventType> = Omit<
  Extract<RunJournalKnownEvent, { type: T }>,
  "ts" | "runId" | "type"
>;

/** Construct a timestamped contracted journal event without performing I/O. */
export function makeRunEvent<T extends RunJournalEventType>(
  run: Pick<Run, "runId">,
  type: T,
  data: JournalInput<T>,
): RunJournalEvent {
  // The payload is `JournalInput<T>` by construction, but TypeScript cannot
  // relate a generic spread to the matching member of the union.
  return {
    ts: new Date().toISOString(),
    type,
    ...(run.runId ? { runId: run.runId } : {}),
    ...data,
  } as unknown as RunJournalEvent;
}

function sourceDir(source: RunEventSource): string {
  if ("run_dir" in source) return source.run_dir;
  if ("logDir" in source && source.logDir) return source.logDir;
  if ("runDir" in source) return source.runDir;
  return "";
}

/** A directory names its run through the row that records it, else by its
 *  basename, which is the run id of every directory the runner allocates. */
function runIdOf(source: string | RunEventSource): string {
  if (typeof source !== "string" && source.runId) return source.runId;
  const dir = typeof source === "string" ? source : sourceDir(source);
  return new SqliteRunStore().runIdAt(dir) ?? basename(dir);
}

function storeOf(source: string | RunEventSource): RunEventStore {
  return typeof source !== "string" && source.eventStore ? source.eventStore : new SqliteRunStore();
}

/** Append prebuilt journal events best-effort: a failed append must never lose
 *  transition progress already persisted in the snapshot. */
export function appendRunEvents(run: RunEventTarget, events: readonly RunJournalEvent[]): void {
  const runId = runIdOf(run);
  const store = storeOf(run);
  for (const event of events) {
    try {
      store.append(runId, event);
    } catch {
      // Best effort by design: a failed append must not lose code progress.
    }
  }
}

export function appendRunEvent<T extends RunJournalEventType>(
  run: RunEventTarget,
  type: T,
  data: JournalInput<T>,
): void {
  appendRunEvents(run, [makeRunEvent(run, type, data)]);
}

/** Contracted events, in order; `unknown` and `invalid` entries are left out. */
export function readRunEvents(source: string | RunEventSource): RunJournalEvent[] {
  return storeOf(source).read(runIdOf(source));
}

/** Complete read: every classified entry plus the counters. What a diagnostic
 *  needs to see whether the schema, and not the producer, is what refused an
 *  entry. */
export interface RunJournalReport extends RunJournalCounts {
  entries: JournalEntry[];
}

export function readRunJournal(source: string | RunEventSource): RunJournalReport {
  const store = storeOf(source);
  const runId = runIdOf(source);
  if (store.readJournal) return store.readJournal(runId);
  const events = store.read(runId);
  return { entries: events.map((event) => ({ kind: "known", event })), skipped: 0, invalid: 0, unknown: 0 };
}
