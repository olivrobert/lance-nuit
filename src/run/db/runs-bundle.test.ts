import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ScanRecord } from "../scan-record.js";
import { openRunsDb } from "./connection.js";
import {
  type BundleRun,
  exportRunsBundle,
  importRunsBundle,
  parseRunsBundle,
  RUNS_BUNDLE_FORMAT,
  type RunsBundle,
  RunsBundleError,
  remapRunsBundle,
  serializeRunsBundle,
} from "./runs-bundle.js";
import {
  appendRunEventRows,
  markLatest,
  readRunEventRows,
  readRunRow,
  setRunClosure,
  upsertRun,
} from "./runs-table.js";
import { listScans, writeStoredScan } from "./sqlite-scan-store.js";

const VM_ROOT = "/srv/project";
const HOST_ROOT = "/home/me/night/run-42";

let source: Database;
let target: Database;

beforeEach(() => {
  source = openRunsDb({ path: ":memory:" });
  target = openRunsDb({ path: ":memory:" });
});

afterEach(() => {
  source.close();
  target.close();
});

function stateOf(runId: string, updatedAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    runId,
    name: "dev",
    pipeline: "dev",
    ticket: "X-1",
    status: "PASS",
    createdAt: "2026-11-28T01:00:00.000Z",
    updatedAt,
    cwd: VM_ROOT,
    steps: [],
    ...extra,
  };
}

function seed(db: Database, runId: string, updatedAt: string, options: { latest?: boolean; root?: string } = {}): void {
  const root = options.root ?? VM_ROOT;
  upsertRun(
    db,
    {
      runId,
      projectRoot: root,
      projectName: "project",
      stateJson: JSON.stringify(stateOf(runId, updatedAt, { cwd: root })),
      logDir: `${root}/.lance-nuit/work-items/X-1/runs/dev/${runId}`,
      metrics: {
        costUsd: 1.5,
        costEstimated: false,
        costUnknown: false,
        durationMs: 1000,
        tokensInput: 1,
        tokensOutput: 2,
        tokensCacheRead: 3,
        tokensCacheWrite: 4,
      },
      origin: "night-vm",
      branch: "night/X-1",
      commitSha: "abc123",
    },
    "replace",
  );
  if (options.latest) markLatest(db, runId);
}

const scanRecord: ScanRecord = {
  version: 1,
  pipeline: "dev",
  provider: "fake",
  project: "PROJ",
  queue: "bugTodo",
  startedAt: "2026-11-28T00:00:00.000Z",
  finishedAt: "2026-11-28T02:00:00.000Z",
  limit: null,
  discovered: ["X-1"],
  tickets: { "X-1": { state: "pending" } },
  abort: null,
};

function exported(): RunsBundle {
  return parseRunsBundle(serializeRunsBundle(exportRunsBundle(source, { exportedAt: "2026-11-28T03:00:00.000Z" })));
}

function run(bundle: RunsBundle, runId: string): BundleRun {
  const found = bundle.runs.find((candidate) => candidate.runId === runId);
  if (!found) throw new Error(`no run ${runId}`);
  return found;
}

test("a bundle round-trips runs, journals, closures and scans", () => {
  seed(source, "r-1", "2026-11-28T02:00:00.000Z", { latest: true });
  appendRunEventRows(source, "r-1", [
    { ts: "t1", type: "run.started", payloadJson: JSON.stringify({ ts: "t1", type: "run.started", runId: "r-1" }) },
    { ts: "t2", type: "run.finished", payloadJson: JSON.stringify({ ts: "t2", type: "run.finished", runId: "r-1" }) },
  ]);
  setRunClosure(source, "r-1", { closedAt: "c", closedBy: "me", runUpdatedAt: "2026-11-28T02:00:00.000Z" });
  writeStoredScan(source, { scanId: "s-1", projectRoot: VM_ROOT, projectName: "project", record: scanRecord });

  const bundle = exported();
  expect(bundle.format).toBe(RUNS_BUNDLE_FORMAT);
  expect(run(bundle, "r-1")).toMatchObject({
    isLatest: true,
    origin: "night-vm",
    metrics: { costUsd: 1.5, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } },
    events: [{ seq: 1 }, { seq: 2 }],
  });

  expect(importRunsBundle(target, bundle)).toEqual({ inserted: 1, updated: 0, skipped: 0, events: 2, scans: 1 });
  const row = readRunRow(target, "r-1");
  expect(row).toMatchObject({
    projectRoot: VM_ROOT,
    isLatest: true,
    origin: "night-vm",
    branch: "night/X-1",
    commitSha: "abc123",
    closure: { closedBy: "me" },
    metrics: { costUsd: 1.5, durationMs: 1000, tokensCacheWrite: 4 },
  });
  expect(readRunEventRows(target, "r-1").map((event) => event.type)).toEqual(["run.started", "run.finished"]);
  expect(listScans(target, VM_ROOT).map((scan) => scan.scanId)).toEqual(["s-1"]);
});

test("a remap moves the project root, its name, the log directory and the snapshot cwd", () => {
  seed(source, "r-1", "2026-11-28T02:00:00.000Z");
  writeStoredScan(source, { scanId: "s-1", projectRoot: VM_ROOT, projectName: "project", record: scanRecord });

  const bundle = remapRunsBundle(exported(), [{ from: VM_ROOT, to: HOST_ROOT }]);
  importRunsBundle(target, bundle);

  const row = readRunRow(target, "r-1");
  expect(row?.projectRoot).toBe(HOST_ROOT);
  expect(row?.projectName).toBe("run-42");
  expect(row?.logDir).toBe(`${HOST_ROOT}/.lance-nuit/work-items/X-1/runs/dev/r-1`);
  expect(JSON.parse(row?.stateJson ?? "{}").cwd).toBe(HOST_ROOT);
  expect(listScans(target, HOST_ROOT)[0]).toMatchObject({ scanId: "s-1", projectName: "run-42" });
});

test("a remap leaves a sibling path that only shares a prefix", () => {
  seed(source, "r-1", "2026-11-28T02:00:00.000Z", { root: "/srv/project-other" });
  const bundle = remapRunsBundle(exported(), [{ from: VM_ROOT, to: HOST_ROOT }]);
  expect(run(bundle, "r-1").projectRoot).toBe("/srv/project-other");
});

test("importing the same bundle twice changes nothing", () => {
  seed(source, "r-1", "2026-11-28T02:00:00.000Z", { latest: true });
  appendRunEventRows(source, "r-1", [
    { ts: "t1", type: "run.started", payloadJson: '{"ts":"t1","type":"run.started"}' },
  ]);
  writeStoredScan(source, { scanId: "s-1", projectRoot: VM_ROOT, projectName: "project", record: scanRecord });
  const bundle = exported();

  importRunsBundle(target, bundle);
  const first = readRunRow(target, "r-1");
  const second = importRunsBundle(target, bundle);

  expect(second).toMatchObject({ inserted: 0, events: 0, scans: 1 });
  expect(readRunRow(target, "r-1")).toEqual(first);
  expect(readRunEventRows(target, "r-1")).toHaveLength(1);
  expect(listScans(target)).toHaveLength(1);
});

test("an import never regresses a run the host updated past the bundle", () => {
  seed(source, "r-1", "2026-11-28T02:00:00.000Z");
  const bundle = exported();
  seed(target, "r-1", "2026-11-28T05:00:00.000Z");

  expect(importRunsBundle(target, bundle)).toMatchObject({ inserted: 0, updated: 0, skipped: 1, events: 0 });
  expect(readRunRow(target, "r-1")?.updatedAt).toBe("2026-11-28T05:00:00.000Z");
});

test("a newer bundle updates the run the host imported earlier", () => {
  seed(source, "r-1", "2026-11-28T02:00:00.000Z");
  importRunsBundle(target, exported());
  seed(source, "r-1", "2026-11-28T04:00:00.000Z");

  expect(importRunsBundle(target, exported())).toMatchObject({ updated: 1, skipped: 0 });
  expect(readRunRow(target, "r-1")?.updatedAt).toBe("2026-11-28T04:00:00.000Z");
});

test("an imported run takes latest only when the host's latest is not more recent", () => {
  seed(source, "vm-run", "2026-11-28T02:00:00.000Z", { latest: true });
  const bundle = exported();

  seed(target, "host-newer", "2026-11-28T06:00:00.000Z", { latest: true });
  importRunsBundle(target, bundle);
  expect(readRunRow(target, "vm-run")?.isLatest).toBe(false);
  expect(readRunRow(target, "host-newer")?.isLatest).toBe(true);

  const other = openRunsDb({ path: ":memory:" });
  try {
    seed(other, "host-older", "2026-11-28T00:30:00.000Z", { latest: true });
    importRunsBundle(other, bundle);
    expect(readRunRow(other, "vm-run")?.isLatest).toBe(true);
    expect(readRunRow(other, "host-older")?.isLatest).toBe(false);
  } finally {
    other.close();
  }
});

test("a history-only run never replaces a full snapshot, and gives way to one", () => {
  seed(target, "r-1", "2026-11-28T02:00:00.000Z");
  const historyOnly = { ...run(exportedWith("r-1", "2026-11-28T09:00:00.000Z"), "r-1"), historyOnly: true };
  expect(importRunsBundle(target, { runs: [historyOnly], scans: [] }).skipped).toBe(1);
  expect(readRunRow(target, "r-1")?.historyOnly).toBe(false);

  const other = openRunsDb({ path: ":memory:" });
  try {
    importRunsBundle(other, { runs: [historyOnly], scans: [] });
    const full = run(exportedWith("r-1", "2026-11-28T01:30:00.000Z"), "r-1");
    expect(importRunsBundle(other, { runs: [full], scans: [] }).updated).toBe(1);
    expect(readRunRow(other, "r-1")?.historyOnly).toBe(false);
  } finally {
    other.close();
  }
});

function exportedWith(runId: string, updatedAt: string): RunsBundle {
  const db = openRunsDb({ path: ":memory:" });
  try {
    seed(db, runId, updatedAt);
    return parseRunsBundle(serializeRunsBundle(exportRunsBundle(db)));
  } finally {
    db.close();
  }
}

test("--since keeps the runs updated at or after the instant", () => {
  seed(source, "old", "2026-11-01T00:00:00.000Z");
  seed(source, "new", "2026-11-28T02:00:00.000Z");
  const bundle = exportRunsBundle(source, { since: "2026-11-20" });
  expect(bundle.runs.map((candidate) => candidate.runId)).toEqual(["new"]);
});

function validBundleJson(): Record<string, unknown> {
  seed(source, "r-1", "2026-11-28T02:00:00.000Z");
  return JSON.parse(serializeRunsBundle(exportRunsBundle(source)));
}

function rejects(mutate: (bundle: Record<string, unknown>, run: Record<string, unknown>) => void): void {
  const bundle = validBundleJson();
  mutate(bundle, (bundle.runs as Record<string, unknown>[])[0] as Record<string, unknown>);
  expect(() => parseRunsBundle(JSON.stringify(bundle))).toThrow(RunsBundleError);
}

test("an untrusted bundle is refused on any field outside the format", () => {
  expect(() => parseRunsBundle("not json")).toThrow(RunsBundleError);
  rejects((bundle) => {
    bundle.format = "other";
  });
  rejects((bundle) => {
    bundle.version = 2;
  });
  rejects((bundle) => {
    bundle.extra = true;
  });
  rejects((_, run) => {
    run.runId = "../escape";
    (run.state as Record<string, unknown>).runId = "../escape";
  });
  rejects((_, run) => {
    (run.state as Record<string, unknown>).runId = "another";
  });
  rejects((_, run) => {
    (run.state as Record<string, unknown>).ticket = "../../etc";
  });
  rejects((_, run) => {
    run.logDir = "relative/dir";
  });
  rejects((_, run) => {
    run.projectRoot = "/srv/project/../elsewhere";
  });
  rejects((_, run) => {
    run.metrics = { costUsd: "1" };
  });
  rejects((_, run) => {
    run.events = [{ seq: 0, event: { ts: "t", type: "x" } }];
  });
  rejects((bundle, run) => {
    bundle.runs = [run, run];
  });
});
