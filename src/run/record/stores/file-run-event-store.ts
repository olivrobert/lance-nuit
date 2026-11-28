//
// The live feed of a run (`feed.jsonl`): runner output, bash output and the raw
// backend stream, appended by the runner into the run's log directory. Never
// part of the journal contract, which is in the runs database; this file only
// reads the tail a live reader shows.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { JournalEntry, RunJournalCounts, RunJournalEvent } from "../../journal.js";
import type { RunEventPage } from "../../storage-ports.js";
import { parseJournalEntry } from "../journal-schema.js";

/** Default read window: bounds memory use when a reader scans a large feed. */
export const DEFAULT_EVENT_PAGE_BYTES = 512 * 1024;

export interface RunEventPageOptions {
  /** Maximum number of bytes read at once. */
  maxBytes?: number;
}

export const FEED_FILE = "feed.jsonl";
export function runFeedFilePath(runDir: string): string {
  return join(runDir, FEED_FILE);
}

function emptyPage(): RunEventPage {
  return { events: [], entries: [], nextOffset: 0, size: 0, eof: true, skipped: 0, invalid: 0, unknown: 0 };
}

interface ClassifiedLines extends RunJournalCounts {
  events: RunJournalEvent[];
  entries: JournalEntry[];
}

function classify(text: string): ClassifiedLines {
  const events: RunJournalEvent[] = [];
  const entries: JournalEntry[] = [];
  let skipped = 0;
  let invalid = 0;
  let unknown = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      // A crash mid-append leaves one truncated line; the rest of the feed still reads.
      skipped += 1;
      continue;
    }
    const entry = parseJournalEntry(raw);
    if (entry === null) {
      skipped += 1;
      continue;
    }
    entries.push(entry);
    if (entry.kind === "known") events.push(entry.event);
    else if (entry.kind === "invalid") invalid += 1;
    else unknown += 1;
  }
  return { events, entries, skipped, invalid, unknown };
}

/** Classify the COMPLETE lines of a buffer. UTF-8 continuation bytes never contain `\n` (0x0A). */
function parseCompleteLines(buffer: Buffer): ClassifiedLines {
  const lastBreak = buffer.lastIndexOf(0x0a);
  if (lastBreak < 0) return { events: [], entries: [], skipped: 0, invalid: 0, unknown: 0 };
  return classify(buffer.subarray(0, lastBreak).toString("utf-8"));
}

/** Read the tail of the feed in `runDir`. A partial leading line is discarded;
 *  an absent or unreadable feed reads as an empty page. */
export function readFeedTailAt(runDir: string, options: RunEventPageOptions = {}): RunEventPage {
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_EVENT_PAGE_BYTES);
  let fd: number | null = null;
  try {
    fd = openSync(runFeedFilePath(runDir), "r");
    const size = fstatSync(fd).size;
    if (size === 0) return emptyPage();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.allocUnsafe(size - start);
    const read = readSync(fd, buffer, 0, buffer.length, start);
    const window = buffer.subarray(0, read);
    // The window truncated the leading line, not the producer, so discard it.
    const firstBreak = start === 0 ? -1 : window.indexOf(0x0a);
    const aligned = firstBreak < 0 ? window : window.subarray(firstBreak + 1);
    return { ...parseCompleteLines(aligned), nextOffset: size, size, eof: true };
  } catch {
    // A live feed is a display: without it the reader shows no activity.
    return emptyPage();
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Closing is best effort: an invalid descriptor must not mask the read result.
      }
    }
  }
}
