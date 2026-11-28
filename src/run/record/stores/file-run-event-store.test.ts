import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFeedTailAt, runFeedFilePath } from "./file-run-event-store.js";

/** Feed lines are outside the journal contract: an uncontracted type comes back
 *  `unknown`, kept in `entries`, which is what a live reader follows. */
function line(type: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ ts: "2026-08-01T10:00:00.000Z", type, ...extra })}\n`;
}

function types(page: { entries: { event: { type: string } }[] }): string[] {
  return page.entries.map((entry) => entry.event.type);
}

test("feed tail: a bounded window keeps whole lines, the last one included", () => {
  const runDir = mkdtempSync(join(tmpdir(), "feed-tail-"));
  for (let index = 0; index < 5; index += 1) appendFileSync(runFeedFilePath(runDir), line("step.done", { index }));

  const tail = readFeedTailAt(runDir, { maxBytes: 140 });
  expect(tail.entries.length).toBeGreaterThan(0);
  expect(tail.entries.length).toBeLessThan(5);
  expect(tail.entries.at(-1)?.event).toMatchObject({ type: "step.done", index: 4 });
  expect(tail.nextOffset).toBe(tail.size);
  expect(readFeedTailAt(runDir).entries.length).toBe(5);
});

test("feed tail: a truncated line is skipped and the rest survives", () => {
  const runDir = mkdtempSync(join(tmpdir(), "feed-tail-corrupt-"));
  appendFileSync(runFeedFilePath(runDir), line("valid"));
  appendFileSync(runFeedFilePath(runDir), "{broken\n");
  appendFileSync(runFeedFilePath(runDir), line("after"));

  const page = readFeedTailAt(runDir);
  expect(types(page)).toEqual(["valid", "after"]);
  expect(page).toMatchObject({ skipped: 1, unknown: 2, events: [] });
});

test("feed tail: an absent or unreadable feed reads as an empty page", () => {
  const empty = {
    events: [],
    entries: [],
    nextOffset: 0,
    size: 0,
    eof: true,
    skipped: 0,
    invalid: 0,
    unknown: 0,
  };
  const runDir = join(mkdtempSync(join(tmpdir(), "feed-tail-missing-")), "run");
  expect(readFeedTailAt(runDir)).toEqual(empty);
  mkdirSync(runFeedFilePath(runDir), { recursive: true });
  expect(readFeedTailAt(runDir)).toEqual(empty);
});
