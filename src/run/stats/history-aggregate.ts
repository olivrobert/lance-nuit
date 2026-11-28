// history-aggregate — what the run history says once rolled up: totals per
// pipeline, per profile and per failing phase. Pure: the runs come from
// `history-reader.ts`, which already applied the filters SQL can answer.
//
// Two invariants shape it:
//  - A composed child's usage is already folded into its parent's step control.
//    Summing every run therefore counts the same spend twice, so aggregation
//    keeps root runs only unless the caller asks for children explicitly.
//  - A run's cost is the one its row records; nothing is priced here. An absent
//    cost is reported as such rather than silently read as zero.

import type { RunStatus } from "../persisted.js";
import { isCompleted, type RunRead, type RunSpend, type RunsLocation } from "../record/index.js";
import { addTokens, type TokenCounts, zeroTokens } from "./stats-core.js";

export interface ProfileUsage {
  steps: number;
  tokens: TokenCounts;
  costUsd?: number;
}

/** One run as the history knows it, whether its full snapshot is kept or only
 *  the summary an import of the former `runs.jsonl` carried. */
export interface HistoryEntry {
  runId: string;
  pipeline: string;
  ticket: string | null;
  /** Run that composed this one; null for a root run. */
  parentRunId: string | null;
  /** The status a reader shows: the effective one when the snapshot reads,
   *  the recorded one otherwise. */
  status: RunStatus;
  startedAt: string | null;
  /** Null while the run is in flight. */
  endedAt: string | null;
  /** Elapsed time from start to verdict, as the row records it. */
  durationMs: number | null;
  failPhase: string | null;
  totals: TokenCounts | null;
  profiles: Record<string, ProfileUsage>;
  branch: string | null;
  commit: string | null;
}

/** One run of the history, as `readHistoryRuns` read it. */
export interface HistoryRun {
  entry: HistoryEntry;
  /** What the run spent, from its row. */
  spend: RunSpend;
  /** The project the run belongs to, as the caller named it. */
  location: RunsLocation;
  /** The run as every reader sees it; absent for a run only the history kept. */
  read?: RunRead;
  /** Top-level work-item folder holding the run's logs. */
  folder?: string;
}

export interface HistoryFilter {
  /** Keep a single pipeline (exact name). */
  pipeline?: string;
  /** Keep a single work item (exact id). */
  ticket?: string;
  /** Keep runs started at or after this epoch milliseconds. */
  sinceMs?: number;
  /** Keep only runs that did not pass. */
  failuresOnly?: boolean;
  /** Keep nested child runs, whose usage the parent already accounts for. */
  includeChildren?: boolean;
}

export interface ProfileTotals {
  steps: number;
  tokens: TokenCounts;
  costUsd: number;
}

export interface PipelineTotals {
  runs: number;
  byStatus: Record<string, number>;
  tokens: TokenCounts;
  costUsd: number;
  /** Runs that reported no amount; they are excluded from `costUsd`. */
  costMissing: number;
  /** Runs whose amount a rate table produced rather than the provider. */
  costEstimated: number;
  /** Runs counted in `costUsd` whose figure is a lower bound: an attempt spent
   *  tokens no pricing table could price. */
  costUnderCounted: number;
  durationMs: number;
  /** Runs with a known duration, hence the divisor for an average duration. */
  durationSamples: number;
}

export interface HistoryAggregate {
  runs: number;
  byStatus: Record<string, number>;
  tokens: TokenCounts;
  costUsd: number;
  costMissing: number;
  costEstimated: number;
  costUnderCounted: number;
  byPipeline: Record<string, PipelineTotals>;
  byProfile: Record<string, ProfileTotals>;
  byFailPhase: Record<string, number>;
  /** Root runs skipped as children; reported so a surprising total is explainable. */
  childrenSkipped: number;
  firstStartedAt: string | null;
  lastStartedAt: string | null;
}

function isChild(entry: HistoryEntry): boolean {
  return typeof entry.parentRunId === "string" && entry.parentRunId.length > 0;
}

/** The two filters that are not a column match: nesting, and what a status means. */
export function filterHistory(
  runs: readonly HistoryRun[],
  filter: Pick<HistoryFilter, "failuresOnly" | "includeChildren"> = {},
): HistoryRun[] {
  return runs.filter(({ entry }) => {
    if (!filter.includeChildren && isChild(entry)) return false;
    if (filter.failuresOnly && isCompleted(entry.status)) return false;
    return true;
  });
}

function emptyPipelineTotals(): PipelineTotals {
  return {
    runs: 0,
    byStatus: {},
    tokens: zeroTokens(),
    costUsd: 0,
    costMissing: 0,
    costEstimated: 0,
    costUnderCounted: 0,
    durationMs: 0,
    durationSamples: 0,
  };
}

function startedMs(entry: HistoryEntry): number {
  const parsed = entry.startedAt ? Date.parse(entry.startedAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Roll a filtered set of runs up into per-pipeline, per-profile, and
 * per-failure-phase totals.
 *
 * `childrenSkipped` counts nested runs dropped from the input, so `stats` can say
 * why its total is lower than the number of runs recorded.
 */
export function aggregateHistory(runs: readonly HistoryRun[], childrenSkipped = 0): HistoryAggregate {
  const aggregate: HistoryAggregate = {
    runs: 0,
    byStatus: {},
    tokens: zeroTokens(),
    costUsd: 0,
    costMissing: 0,
    costEstimated: 0,
    costUnderCounted: 0,
    byPipeline: {},
    byProfile: {},
    byFailPhase: {},
    childrenSkipped,
    firstStartedAt: null,
    lastStartedAt: null,
  };

  for (const { entry, spend } of runs) {
    const pipeline = entry.pipeline || "(unknown)";
    const status = entry.status || "UNKNOWN";
    aggregate.byPipeline[pipeline] ??= emptyPipelineTotals();
    const perPipeline = aggregate.byPipeline[pipeline];

    aggregate.runs += 1;
    aggregate.byStatus[status] = (aggregate.byStatus[status] ?? 0) + 1;
    perPipeline.runs += 1;
    perPipeline.byStatus[status] = (perPipeline.byStatus[status] ?? 0) + 1;

    addTokens(aggregate.tokens, entry.totals);
    addTokens(perPipeline.tokens, entry.totals);

    const cost = spend.usd;
    if (cost === undefined) {
      aggregate.costMissing += 1;
      perPipeline.costMissing += 1;
    } else {
      aggregate.costUsd += cost;
      perPipeline.costUsd += cost;
      // A figure computed from a rate table (Codex, opencode without a provider
      // cost, a killed Claude attempt) is an estimate, and a total mixing it with
      // provider figures must say so.
      if (spend.estimated) {
        aggregate.costEstimated += 1;
        perPipeline.costEstimated += 1;
      }
      // The runner's own figure can still be a lower bound: an attempt it could
      // not price is in the tokens but not in the dollars.
      if (spend.lowerBound) {
        aggregate.costUnderCounted += 1;
        perPipeline.costUnderCounted += 1;
      }
    }

    if (entry.durationMs !== null) {
      perPipeline.durationMs += entry.durationMs;
      perPipeline.durationSamples += 1;
    }

    for (const [role, usage] of Object.entries(entry.profiles)) {
      aggregate.byProfile[role] ??= { steps: 0, tokens: zeroTokens(), costUsd: 0 };
      const perProfile = aggregate.byProfile[role];
      perProfile.steps += usage.steps;
      addTokens(perProfile.tokens, usage.tokens);
      perProfile.costUsd += usage.costUsd ?? 0;
    }

    if (!isCompleted(entry.status)) {
      const phase = entry.failPhase || "(unknown)";
      aggregate.byFailPhase[phase] = (aggregate.byFailPhase[phase] ?? 0) + 1;
    }

    if (entry.startedAt && startedMs(entry) !== 0) {
      if (!aggregate.firstStartedAt || entry.startedAt < aggregate.firstStartedAt) {
        aggregate.firstStartedAt = entry.startedAt;
      }
      if (!aggregate.lastStartedAt || entry.startedAt > aggregate.lastStartedAt) {
        aggregate.lastStartedAt = entry.startedAt;
      }
    }
  }

  return aggregate;
}
