import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { builtinRegistries } from "../../../tests/builtin-registries.ts";
import { buildPipelineContext } from "../../definition/pipeline/context.js";
import { loadOrCreateRun } from "../../execution/step/load-or-create-run.js";
import { appendRunEventRows, openRunsDb } from "../db/index.js";
import type { RunJournalEvent } from "../journal.js";
import type { PersistedRun } from "../persisted.js";
import type { RunEventStore, RunStateStore } from "../storage-ports.js";
import { appendRunEvent, readRunEvents, readRunJournal } from "./run-journal.js";
import { SqliteRunStore } from "./stores/sqlite-run-store.js";

class MemoryRunEventStore implements RunEventStore {
  readonly events = new Map<string, RunJournalEvent[]>();

  constructor(private readonly calls: string[] = []) {}

  append(runId: string, event: RunJournalEvent): void {
    this.calls.push(`event:${event.type}`);
    const events = this.events.get(runId) ?? [];
    events.push(event);
    this.events.set(runId, events);
  }

  read(runId: string): RunJournalEvent[] {
    return this.events.get(runId) ?? [];
  }
}

class MemoryRunStateStore implements RunStateStore {
  snapshot: PersistedRun | null = null;

  constructor(private readonly calls: string[]) {}

  load(_runId: string): PersistedRun | null {
    return this.snapshot;
  }

  loadLatest(_pipeline: string, _ticket?: string): PersistedRun | null {
    return this.snapshot;
  }

  save(run: PersistedRun): void {
    this.calls.push("snapshot");
    this.snapshot = run;
  }
}

test("appendRunEvent writes through the contract, readRunEvents reads back the union", () => {
  const runDir = mkdtempSync(join(tmpdir(), "run-journal-fake-"));
  const eventStore = new MemoryRunEventStore();
  const run = { runId: "run-1", run_dir: runDir, eventStore };

  appendRunEvent(run, "run.started", { pipeline: "quality", ticket: null });
  appendRunEvent(run, "step.status.changed", { stepId: "quality", status: "running" });

  expect(readRunEvents(run).map((event) => ({ type: event.type, runId: event.runId }))).toEqual([
    { type: "run.started", runId: "run-1" },
    { type: "step.status.changed", runId: "run-1" },
  ]);
});

/**
 * A typo in a payload field name must not compile. This only holds while every
 * emission site passes its fields UNCONDITIONALLY: excess-property checking does
 * not reach a spread, so `...(cond ? { sessionid: x } : {})` would compile and
 * land in the journal. `exactOptionalPropertyTypes` is off, so an explicit
 * `undefined` is assignable and `JSON.stringify` drops it.
 */
test("appendRunEvent rejects a field the event type does not declare", () => {
  const eventStore = new MemoryRunEventStore();
  const run = { runId: "run-1", run_dir: "/unused", eventStore };

  // @ts-expect-error `sessionid` is not a field of `step.attempt.started`
  appendRunEvent(run, "step.attempt.started", { stepId: "quality", attempt: 1, sessionid: null });
  // @ts-expect-error `stepId` is required: an attempt with no step cannot be keyed
  appendRunEvent(run, "step.attempt.started", { attempt: 1 });
  // @ts-expect-error `run.started` carries no `stepId`
  appendRunEvent(run, "run.started", { pipeline: "quality", ticket: null, stepId: "quality" });
  // An explicit `undefined` on an optional field is accepted, and never written.
  appendRunEvent(run, "step.skipped", { stepId: "quality", reason: "skipped", freshness: undefined });

  expect(JSON.stringify(eventStore.events.get("run-1")?.at(-1))).not.toContain("freshness");
});

test("readRunJournal counts what a typed read leaves out", () => {
  const db = openRunsDb({ path: ":memory:" });
  const root = mkdtempSync(join(tmpdir(), "run-journal-counts-"));
  const store = new SqliteRunStore({ db, cwd: root });
  const runId = basename(root);
  store.save({ schemaVersion: 2, runId, name: "quality", pipeline: "quality", steps: [] });
  const run = { runId, run_dir: root, eventStore: store };

  appendRunEvent(run, "run.started", { pipeline: "quality", ticket: null });
  appendRunEventRows(db, runId, [
    // An uncontracted type, and a contracted one whose payload is refused: kept, counted, never projected.
    { ts: "2026-08-01T10:00:00.000Z", type: "step.done", payloadJson: '{"type":"step.done"}' },
    { ts: "2026-08-01T10:00:01.000Z", type: "step.attempt.started", payloadJson: '{"type":"step.attempt.started"}' },
    { ts: "2026-08-01T10:00:02.000Z", type: "x", payloadJson: "{broken" },
  ]);

  const report = readRunJournal(run);
  expect(report.entries.map((entry) => entry.kind)).toEqual(["known", "unknown", "invalid"]);
  expect({ skipped: report.skipped, invalid: report.invalid, unknown: report.unknown }).toEqual({
    skipped: 1,
    invalid: 1,
    unknown: 1,
  });
  expect(readRunEvents(run).map((event) => event.type)).toEqual(["run.started"]);
  db.close();
});

test("run-journal: validates the integration contract", () => {
  const eventStore: RunEventStore = {
    append: () => {
      throw new Error("observability unavailable");
    },
    read: () => {
      throw new Error("observability unavailable");
    },
  };
  const run = { runId: "run-1", run_dir: "/unused", eventStore };

  expect(() => appendRunEvent(run, "run.started", { pipeline: "quality", ticket: null })).not.toThrow();
});

test("run-journal: validates the integration contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "run-journal-loader-"));
  const runDir = join(root, "run");
  const pipelinePath = join(root, "pipeline.ts");
  writeFileSync(
    pipelinePath,
    `export default ({ pipeline, bashStep }) => pipeline("fixture").add(bashStep({ id: "inspect", name: "Inspect", command: "true", rerunOnResume: true })).build();\n`,
  );
  const context = buildPipelineContext({ ...builtinRegistries(), cwd: root, runnerBin: pipelinePath, runnerDir: root });
  const calls: string[] = [];
  const stateStore = new MemoryRunStateStore(calls);
  const eventStore = new MemoryRunEventStore(calls);

  const { run } = await loadOrCreateRun({
    pipelinePath,
    runDir,
    fresh: true,
    context,
    stateStore,
    eventStore,
    worktree: false,
  });

  expect(run.eventStore).toBe(eventStore);
  expect(calls).toEqual(["snapshot", "event:run.started"]);
  expect(eventStore.read(basename(runDir)).map((event) => event.type)).toEqual(["run.started"]);

  calls.length = 0;
  const { run: resumed } = await loadOrCreateRun({
    pipelinePath,
    runDir,
    fresh: false,
    context,
    stateStore,
    eventStore,
    worktree: false,
  });

  expect(resumed.eventStore).toBe(eventStore);
  expect(calls).toEqual(["snapshot", "event:run.resumed"]);
  expect(eventStore.read(basename(runDir)).map((event) => event.type)).toEqual(["run.started", "run.resumed"]);
});

test("readRunEvents reads an absent or unreadable journal as empty", () => {
  const runDir = mkdtempSync(join(tmpdir(), "run-journal-unreadable-"));
  const empty = { entries: [], skipped: 0, invalid: 0, unknown: 0 };

  expect(readRunEvents(runDir)).toEqual([]);
  expect(readRunJournal(runDir)).toEqual(empty);

  expect(readRunEvents({ run_dir: runDir, runId: undefined, eventStore: undefined })).toEqual([]);
  expect(readRunJournal(runDir)).toEqual(empty);
});
