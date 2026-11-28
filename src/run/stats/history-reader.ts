// history-reader — the run history, read from the `runs` table of the global
// runs database: one row per run, live or imported from the former
// `pipeline-history/runs.jsonl` (`history_only`). `lancenuit stats` and the
// dashboard's statistics page both list runs through this module, so they
// cannot disagree on which runs exist or on what each one cost.
//
// The amounts are the row's computed columns, written from `runSpend` and
// `runUsage` at every save, or carried by the import for a run only the history
// kept. Nothing is priced here: a run nothing priced stays unpriced.

import type { Database, SQLQueryBindings } from "bun:sqlite";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { cachedProjectRoot, resolveRunsDbPath, withRunsDb } from "../db/index.js";
import type { PersistedRun, PersistedStepState, RunStatus } from "../persisted.js";
import { readListedRun, type RunSpend, type RunsLocation } from "../record/index.js";
import {
  aggregateHistory,
  filterHistory,
  type HistoryAggregate,
  type HistoryFilter,
  type HistoryRun,
  type ProfileUsage,
} from "./history-aggregate.js";
import { addTokens, type TokenCounts, zeroTokens } from "./stats-core.js";

export interface HistoryReadOptions {
  /** Environment resolving the database (`LANCENUIT_DB`, `PIPELINE_HOME`). */
  env?: NodeJS.ProcessEnv;
}

interface HistoryRow {
  run_id: string;
  project_root: string;
  state_json: string;
  history_only: number;
  ticket: string | null;
  pipeline: string;
  parent_run_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  fail_phase: string | null;
  log_dir: string | null;
  branch: string | null;
  commit_sha: string | null;
  cost_usd: number | null;
  cost_estimated: number;
  cost_unknown: number;
  duration_ms: number | null;
  tokens_input: number | null;
  tokens_output: number | null;
  tokens_cache_read: number | null;
  tokens_cache_write: number | null;
}

const HISTORY_COLUMNS = `run_id, project_root, state_json, history_only, ticket, pipeline, parent_run_id, status,
  created_at, updated_at, fail_phase, log_dir, branch, commit_sha, cost_usd, cost_estimated, cost_unknown,
  duration_ms, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write`;

/** Read the database without creating it: a database no run created yet holds
 *  no history, and a reader must not leave an empty file behind. */
function readRunsDb<T>(env: NodeJS.ProcessEnv | undefined, empty: T, read: (db: Database) => T): T {
  const path = resolveRunsDbPath(env ? { env } : {});
  if (!path || path === ":memory:" || !existsSync(path)) return empty;
  return withRunsDb({ path, readonly: true }, (db) => {
    const created = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get();
    return created ? read(db) : empty;
  });
}

function selectRows(db: Database, roots: readonly string[], filter: HistoryFilter): HistoryRow[] {
  const clauses = [`project_root IN (${roots.map(() => "?").join(", ")})`];
  const params: SQLQueryBindings[] = [...roots];
  if (filter.pipeline) {
    clauses.push("pipeline = ?");
    params.push(filter.pipeline);
  }
  if (filter.ticket) {
    clauses.push("ticket = ?");
    params.push(filter.ticket);
  }
  // An undated run (`created_at = ''`) cannot be placed in the window: the
  // comparison excludes it rather than widening `--since` to it.
  if (filter.sinceMs !== undefined) {
    clauses.push("created_at >= ?");
    params.push(new Date(filter.sinceMs).toISOString());
  }
  return db
    .query<HistoryRow, SQLQueryBindings[]>(
      `SELECT ${HISTORY_COLUMNS} FROM runs WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, run_id DESC`,
    )
    .all(...params);
}

/** The runner wrote the row's state through its store, which validated it: the
 *  shape of a snapshot is enough here. A minimal state an import synthesized
 *  may carry steps too. */
function isSnapshot(value: unknown): value is PersistedRun {
  return typeof value === "object" && value !== null && Array.isArray((value as { steps?: unknown }).steps);
}

function stateOf(json: string): PersistedRun | undefined {
  try {
    const parsed: unknown = JSON.parse(json);
    return isSnapshot(parsed) ? parsed : undefined;
  } catch {
    // A row whose state cannot be parsed still counts through its columns.
    return undefined;
  }
}

function stepTokens(step: PersistedStepState): TokenCounts {
  return {
    in: step.usage?.input_tokens ?? 0,
    out: step.usage?.output_tokens ?? 0,
    cacheRead: step.usage?.cache_read_tokens ?? 0,
    cacheWrite: step.usage?.cache_creation_tokens ?? 0,
  };
}

/** What each profile spent, from the steps that ran on it. A review run on
 *  another profile stays with its step: the snapshot does not record the
 *  review's profile. */
function profilesOf(state: PersistedRun | undefined): Record<string, ProfileUsage> {
  const profiles: Record<string, ProfileUsage> = {};
  for (const step of state?.steps ?? []) {
    if (!step.profile || (!step.control && !step.usage)) continue;
    const usage = profiles[step.profile] ?? { steps: 0, tokens: zeroTokens() };
    profiles[step.profile] = usage;
    usage.steps += 1;
    addTokens(usage.tokens, stepTokens(step));
    const cost = step.control?.total_cost_usd;
    if (cost != null) usage.costUsd = (usage.costUsd ?? 0) + cost;
  }
  return profiles;
}

function totalsOf(row: HistoryRow): TokenCounts | null {
  const counts = [row.tokens_input, row.tokens_output, row.tokens_cache_read, row.tokens_cache_write];
  if (counts.every((count) => count === null)) return null;
  return {
    in: row.tokens_input ?? 0,
    out: row.tokens_output ?? 0,
    cacheRead: row.tokens_cache_read ?? 0,
    cacheWrite: row.tokens_cache_write ?? 0,
  };
}

function spendOf(row: HistoryRow): RunSpend {
  return {
    ...(row.cost_usd !== null ? { usd: row.cost_usd } : {}),
    estimated: row.cost_estimated === 1,
    lowerBound: row.cost_unknown === 1,
  };
}

/** First segment of `logDir` under the project's work items, when it lies there. */
function workItemFolder(location: RunsLocation, logDir: string | null): string | undefined {
  if (!logDir) return undefined;
  const path = relative(join(location.cwd, location.specPath), logDir);
  if (path === "" || path.startsWith("..") || isAbsolute(path)) return undefined;
  return path.split(sep)[0];
}

function historyRun(row: HistoryRow, location: RunsLocation): HistoryRun {
  const state = stateOf(row.state_json);
  const read =
    state && row.history_only === 0
      ? readListedRun({ state, ...(row.log_dir ? { runDir: row.log_dir, logDir: row.log_dir } : {}) }, location)
      : undefined;
  const status = read?.status ?? (row.status as RunStatus);
  const folder = workItemFolder(location, row.log_dir);
  return {
    entry: {
      runId: row.run_id,
      pipeline: row.pipeline,
      ticket: row.ticket,
      parentRunId: row.parent_run_id || null,
      status,
      startedAt: row.created_at || null,
      endedAt: status === "RUNNING" ? null : row.updated_at || null,
      durationMs: row.duration_ms,
      failPhase: row.fail_phase,
      totals: totalsOf(row),
      profiles: profilesOf(state),
      branch: row.branch,
      commit: row.commit_sha,
    },
    spend: spendOf(row),
    location,
    ...(read ? { read } : {}),
    ...(folder ? { folder } : {}),
  };
}

/**
 * Every run of the given projects matching the column filters of `filter`
 * (pipeline, work item, start window), child runs included, newest first. One
 * query whatever the number of projects; each run carries the location it was
 * found under. `filterHistory` applies the rest of the filter.
 */
export function readHistoryRuns(
  locations: RunsLocation | readonly RunsLocation[],
  filter: HistoryFilter = {},
  options: HistoryReadOptions = {},
): HistoryRun[] {
  const byRoot = new Map<string, RunsLocation>();
  for (const location of Array.isArray(locations) ? locations : [locations]) {
    const root = cachedProjectRoot(location.cwd);
    if (!byRoot.has(root)) byRoot.set(root, location);
  }
  if (byRoot.size === 0) return [];
  return readRunsDb(options.env, [], (db) =>
    selectRows(db, [...byRoot.keys()], filter).map((row) =>
      historyRun(row, byRoot.get(row.project_root) as RunsLocation),
    ),
  );
}

/** The branch each run of the project finished on, by run id. */
export function readRunBranches(cwd: string, options: HistoryReadOptions = {}): ReadonlyMap<string, string> {
  const root = cachedProjectRoot(cwd);
  return readRunsDb(options.env, new Map<string, string>(), (db) => {
    const rows = db
      .query<{ run_id: string; branch: string }, [string]>(
        "SELECT run_id, branch FROM runs WHERE project_root = ? AND branch IS NOT NULL AND branch <> ''",
      )
      .all(root);
    return new Map(rows.map((row) => [row.run_id, row.branch]));
  });
}

/** Read, filter, and aggregate in one call; the reader's normal entry point. */
export function summarizeHistory(
  location: RunsLocation,
  filter: HistoryFilter = {},
  options: HistoryReadOptions = {},
): { runs: HistoryRun[]; aggregate: HistoryAggregate } {
  const all = readHistoryRuns(location, filter, options);
  const runs = filterHistory(all, filter);
  // Count the children the same filter would otherwise have kept, so the reported
  // number explains this summary rather than the whole history.
  const childrenSkipped = filter.includeChildren
    ? 0
    : filterHistory(all, { ...filter, includeChildren: true }).length - runs.length;
  return { runs, aggregate: aggregateHistory(runs, childrenSkipped) };
}
