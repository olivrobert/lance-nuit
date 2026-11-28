//
// The files a project kept its runs in before the runs database, read as runs to
// import: `<run>/state.json` with its `latest` link, `closure.json` and
// `events.jsonl`, the `pipeline-history/runs.jsonl` lines of runs whose snapshot
// is gone, the `pipeline-history/scans/` records, and the user kit's
// `run-origins/`. Nothing here writes: the files stay where they are.

import { type Dirent, existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, normalize, resolve } from "node:path";
import {
  type BundleRun,
  type BundleScan,
  bundleMetrics,
  type HistoryLine,
  judgeBundleRun,
  judgeBundleScan,
  parseHistoryLines,
  readRunSnapshotDiagnostic,
  runMetrics,
} from "../../run/index.js";
import { loadPipelineConfig } from "../../shared/env/config.js";
import { historyDir, historyFilePath, kitPath, TICKETLESS_RUNS_DIR } from "../../shared/env/kit-layout.js";
import { KIT_DIR } from "../../shared/env/kit-paths.js";
import { DEFAULT_SPEC_PATH } from "../../shared/env/tickets.js";

const SNAPSHOT_FILE = "state.json";
const JOURNAL_FILE = "events.jsonl";
const CLOSURE_FILE = "closure.json";
const LATEST_LINK = "latest";
const RUNS_DIRECTORY = "runs";
const RUN_ORIGINS_DIR = "run-origins";
const SCANS_DIR = "scans";

/** How deep a project is looked for under a root, and a `runs/` under the work items. */
const PROJECT_DEPTH = 4;
const WORK_ITEM_DEPTH = 6;

export interface LegacyIgnored {
  readonly path: string;
  readonly reason: string;
}

export interface LegacyProjectRuns {
  readonly runs: BundleRun[];
  readonly historyOnly: BundleRun[];
  readonly scans: BundleScan[];
  readonly ignored: LegacyIgnored[];
}

/** Files already read in this migration: a worktree reaches the main clone's
 *  `pipeline-history/` and run directories through links. */
export interface LegacyReadState {
  readonly seenFiles: Set<string>;
  readonly importedRunIds: Set<string>;
}

function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function directories(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

function firstSeen(state: LegacyReadState, path: string): string | null {
  const real = realPath(path);
  if (real === null || state.seenFiles.has(real)) return null;
  state.seenFiles.add(real);
  return real;
}

/** Directories holding a `.lance-nuit/` under `roots`, the user kit's own excepted. */
export function findLegacyProjects(roots: readonly string[], userKit: string | null): string[] {
  const userKitReal = userKit === null ? null : realPath(userKit);
  const found = new Set<string>();
  const visit = (dir: string, depth: number): void => {
    const kit = realPath(join(dir, KIT_DIR));
    if (kit !== null && kit !== userKitReal) found.add(dir);
    if (depth >= PROJECT_DEPTH) return;
    for (const entry of directories(dir)) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      visit(join(dir, entry.name), depth + 1);
    }
  };
  for (const root of roots) {
    const real = realPath(resolve(root));
    if (real !== null) visit(real, 0);
  }
  return [...found].sort();
}

/** `runId → origin` from the user kit's former `run-origins/<runId>.json` records. */
export function readLegacyOrigins(userKit: string | null): Map<string, string> {
  const origins = new Map<string, string>();
  if (userKit === null) return origins;
  const dir = join(userKit, RUN_ORIGINS_DIR);
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return origins;
  }
  for (const name of names) {
    try {
      const record: unknown = JSON.parse(readText(join(dir, name)) ?? "");
      if (typeof record !== "object" || record === null) continue;
      const { runId, origin } = record as { runId?: unknown; origin?: unknown };
      if (typeof runId === "string" && typeof origin === "string") origins.set(runId, origin);
    } catch {
      // An unreadable origin record leaves its run without an origin.
    }
  }
  return origins;
}

function specPathOf(projectDir: string): string {
  try {
    return loadPipelineConfig(projectDir).specPath;
  } catch {
    return DEFAULT_SPEC_PATH;
  }
}

/** Every `runs/` directory of the project: the ticket-less one and those of its work items. */
function runsDirectories(projectDir: string): string[] {
  const found = [kitPath(projectDir, TICKETLESS_RUNS_DIR)];
  const visit = (dir: string, depth: number): void => {
    for (const entry of directories(dir)) {
      const path = join(dir, entry.name);
      if (entry.name === RUNS_DIRECTORY) found.push(path);
      else if (depth < WORK_ITEM_DEPTH && !entry.name.startsWith(".")) visit(path, depth + 1);
    }
  };
  visit(resolve(projectDir, specPathOf(projectDir)), 0);
  return found.filter((dir) => existsSync(dir));
}

function latestTarget(pipelineDir: string): string | null {
  try {
    return realPath(resolve(pipelineDir, readlinkSync(join(pipelineDir, LATEST_LINK))));
  } catch {
    return null;
  }
}

function readClosure(runDir: string): BundleRun["closure"] {
  try {
    const raw = JSON.parse(readText(join(runDir, CLOSURE_FILE)) ?? "") as Record<string, unknown>;
    const { closedAt, closedBy, runUpdatedAt } = raw;
    return typeof closedAt === "string" && typeof closedBy === "string" && typeof runUpdatedAt === "string"
      ? { closedAt, closedBy, runUpdatedAt }
      : null;
  } catch {
    return null;
  }
}

/** The journal lines that parse as an event, numbered in file order. */
function readEvents(runDir: string): BundleRun["events"] {
  const events: BundleRun["events"] = [];
  for (const line of (readText(join(runDir, JOURNAL_FILE)) ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (typeof event !== "object" || event === null || Array.isArray(event)) continue;
      const { type, ts } = event as { type?: unknown; ts?: unknown };
      if (typeof type !== "string" || !type) continue;
      events.push({ seq: events.length + 1, event: { ...event, type, ts: typeof ts === "string" ? ts : "" } });
    } catch {
      // A truncated write loses its own line, not the journal.
    }
  }
  return events;
}

function normalizedAbsolute(path: string | null | undefined): string | null {
  return path && isAbsolute(path) && normalize(path) === path ? path : null;
}

interface ProjectIdentity {
  readonly projectRoot: string;
  readonly projectName: string;
}

interface RunContext {
  readonly identity: ProjectIdentity;
  readonly origins: ReadonlyMap<string, string>;
  readonly history: ReadonlyMap<string, HistoryLine>;
}

function snapshotRun(runDir: string, latest: boolean, context: RunContext): BundleRun | LegacyIgnored {
  const path = join(runDir, SNAPSHOT_FILE);
  const diagnostic = readRunSnapshotDiagnostic(path);
  if (diagnostic.kind !== "valid") {
    return { path, reason: diagnostic.kind === "absent" ? "missing snapshot" : diagnostic.diagnostic };
  }
  const state = diagnostic.snapshot;
  const line = context.history.get(state.runId);
  const judged = judgeBundleRun({
    ...context.identity,
    runId: state.runId,
    historyOnly: false,
    state,
    isLatest: latest,
    logDir: runDir,
    origin: context.origins.get(state.runId) ?? null,
    branch: line?.branch ?? null,
    commitSha: line?.commit ?? null,
    closure: readClosure(runDir),
    metrics: bundleMetrics(runMetrics(state)),
    events: readEvents(runDir),
  });
  return "run" in judged ? judged.run : { path, reason: judged.problem };
}

function durationOf(line: HistoryLine): number | null {
  if (!line.startedAt || !line.endedAt) return null;
  const elapsed = Date.parse(line.endedAt) - Date.parse(line.startedAt);
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : null;
}

/** A run only `runs.jsonl` remembers: a minimal snapshot, never resumable, and the figures of its line. */
function historyOnlyRun(line: HistoryLine, context: RunContext, file: string): BundleRun | LegacyIgnored {
  const updatedAt = line.endedAt ?? line.startedAt;
  const judged = judgeBundleRun({
    ...context.identity,
    runId: line.runId,
    historyOnly: true,
    state: {
      runId: line.runId,
      pipeline: line.pipeline,
      ...(line.ticket ? { ticket: line.ticket } : {}),
      ...(line.parentRunId ? { parentRunId: line.parentRunId } : {}),
      status: line.status ?? "UNKNOWN",
      ...(line.startedAt ? { createdAt: line.startedAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(line.outcome ? { outcome: line.outcome } : {}),
      steps: [],
    },
    isLatest: false,
    logDir: normalizedAbsolute(line.sourceRunDir),
    origin: context.origins.get(line.runId) ?? null,
    branch: line.branch ?? null,
    commitSha: line.commit ?? null,
    closure: null,
    metrics: {
      costUsd: line.costUsd ?? null,
      costEstimated: false,
      costUnknown: line.costUnknown === true,
      durationMs: durationOf(line),
      tokens: line.totals
        ? {
            input: line.totals.in,
            output: line.totals.out,
            cacheRead: line.totals.cacheRead,
            cacheWrite: line.totals.cacheWrite,
          }
        : null,
    },
    events: [],
  });
  return "run" in judged ? judged.run : { path: `${file} (${line.runId})`, reason: judged.problem };
}

function readHistory(projectDir: string, state: LegacyReadState): { file: string; lines: Map<string, HistoryLine> } {
  const file = historyFilePath(projectDir);
  const lines = new Map<string, HistoryLine>();
  const real = firstSeen(state, file);
  // The last line of a run is the most recent figure the former writer kept.
  if (real !== null) for (const line of parseHistoryLines(readText(real) ?? "")) lines.set(line.runId, line);
  return { file, lines };
}

function readScans(projectDir: string, identity: ProjectIdentity, state: LegacyReadState): LegacyProjectRuns["scans"] {
  const dir = join(historyDir(projectDir), SCANS_DIR);
  if (firstSeen(state, dir) === null) return [];
  const scans: BundleScan[] = [];
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json"))) {
    try {
      const judged = judgeBundleScan({
        ...identity,
        scanId: basename(name, ".json"),
        record: JSON.parse(readText(join(dir, name)) ?? ""),
      });
      if ("scan" in judged) scans.push(judged.scan);
    } catch {
      // An unreadable scan record is left out, as its former readers did.
    }
  }
  return scans;
}

function* runDirectories(projectDir: string): Generator<{ runDir: string; latest: boolean }> {
  for (const runsDir of runsDirectories(projectDir)) {
    for (const pipeline of directories(runsDir)) {
      const pipelineDir = join(runsDir, pipeline.name);
      const latest = latestTarget(pipelineDir);
      for (const run of directories(pipelineDir)) {
        const runDir = realPath(join(pipelineDir, run.name));
        if (runDir !== null) yield { runDir, latest: runDir === latest };
      }
    }
  }
}

/** The runs and scans of one project directory, for the project `projectRoot`. */
export function readLegacyProject(
  projectDir: string,
  projectRoot: string,
  origins: ReadonlyMap<string, string>,
  state: LegacyReadState,
): LegacyProjectRuns {
  const identity = { projectRoot, projectName: basename(projectRoot) || projectRoot };
  const history = readHistory(projectDir, state);
  const context: RunContext = { identity, origins, history: history.lines };
  const result: LegacyProjectRuns = { runs: [], historyOnly: [], scans: [], ignored: [] };
  const unreadable = new Map<string, LegacyIgnored>();

  for (const { runDir, latest } of runDirectories(projectDir)) {
    if (state.seenFiles.has(runDir)) continue;
    state.seenFiles.add(runDir);
    const read = snapshotRun(runDir, latest, context);
    if ("reason" in read) unreadable.set(basename(runDir), read);
    else if (!state.importedRunIds.has(read.runId)) {
      state.importedRunIds.add(read.runId);
      result.runs.push(read);
    }
  }

  for (const line of history.lines.values()) {
    if (state.importedRunIds.has(line.runId)) continue;
    const read = historyOnlyRun(line, context, history.file);
    if ("reason" in read) {
      result.ignored.push(read);
      continue;
    }
    state.importedRunIds.add(line.runId);
    unreadable.delete(line.runId);
    result.historyOnly.push(read);
  }

  result.ignored.push(...unreadable.values());
  result.scans.push(...readScans(projectDir, identity, state));
  return result;
}
