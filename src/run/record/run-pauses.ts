//
// The waits of a run for a human, read from its journal: what the dashboard's
// Run tab draws and what `lancenuit runs --json` serves.

import type { RunJournalEvent } from "../journal.js";

/** A span the run spent stopped, from its last line to the resume. */
export interface JournalPause {
  stoppedAt: string;
  /** Absent while the run is still waiting. */
  resumedAt?: string;
  /** Why the run stopped, as `run.stopped` recorded it. */
  reason?: string;
  /** The human decision the resume carried, when it carried one. */
  decision?: "approved" | "rejected";
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function decisionOf(value: unknown): JournalPause["decision"] {
  return value === "approved" || value === "rejected" ? value : undefined;
}

/**
 * Pauses of the run, in journal order.
 *
 * A pause runs from the last line before a `run.resumed` to that resume, so a
 * runner that died without writing `run.stopped` still shows its gap: the
 * opening journals `run.resumed` before the attempts it settles and the
 * authorization it records, so these never shorten the pause. The decision a
 * resume carries is journaled after that opening, before any step runs; one
 * found once a step started belongs to no pause.
 */
export function runPausesOf(events: readonly RunJournalEvent[]): JournalPause[] {
  const pauses: JournalPause[] = [];
  let lastTs: string | undefined;
  let stopReason: string | undefined;
  let resumed: JournalPause | undefined;
  for (const event of events) {
    const ts = text(event.ts);
    if (event.type === "run.resumed" && lastTs && ts) {
      resumed = { stoppedAt: lastTs, resumedAt: ts, ...(stopReason ? { reason: stopReason } : {}) };
      pauses.push(resumed);
      stopReason = undefined;
    } else if (event.type === "run.stopped") {
      stopReason = text(event.reason);
    } else if (event.type === "decision.recorded" && resumed) {
      const decision = decisionOf(event.decision);
      if (decision) resumed.decision = decision;
    } else if (event.type.startsWith("step.") && event.type !== "step.attempt.finished") {
      resumed = undefined;
    }
    if (ts) lastTs = ts;
  }
  // A run stopped and not resumed yet is waiting now: the pause has no end.
  if (stopReason && lastTs) pauses.push({ stoppedAt: lastTs, reason: stopReason });
  return pauses;
}
