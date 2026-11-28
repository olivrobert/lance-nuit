//
// The figures the runs table keeps beside a snapshot, so a query can sum them
// without reading `state_json`: the spend every reader prints (`runSpend`), the
// tokens (`runUsage`), and the elapsed time the statistics have always shown.

import type { PersistedRun } from "../persisted.js";
import { runSpend, runUsage } from "./cost-accounting.js";

export interface RunMetrics {
  costUsd: number | null;
  costEstimated: boolean;
  costUnknown: boolean;
  durationMs: number | null;
  tokensInput: number | null;
  tokensOutput: number | null;
  tokensCacheRead: number | null;
  tokensCacheWrite: number | null;
}

/** From the earliest of the creation and the first step start, to the verdict's
 *  snapshot for a finished run or else the last step finish. */
function elapsedMs(state: PersistedRun): number | null {
  let startedAt = state.createdAt ?? null;
  let lastFinish: string | null = null;
  for (const step of state.steps) {
    if (step.started_at && (!startedAt || step.started_at < startedAt)) startedAt = step.started_at;
    if (step.finished_at && (!lastFinish || step.finished_at > lastFinish)) lastFinish = step.finished_at;
  }
  const endedAt = state.status && state.status !== "RUNNING" ? (state.updatedAt ?? lastFinish) : lastFinish;
  if (!startedAt || !endedAt) return null;
  const started = Date.parse(startedAt);
  const ended = Date.parse(endedAt);
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return null;
  return Math.max(0, ended - started);
}

export function runMetrics(state: PersistedRun): RunMetrics {
  const spend = runSpend(state);
  const usage = runUsage(state);
  return {
    costUsd: spend.usd ?? null,
    costEstimated: spend.estimated,
    costUnknown: spend.lowerBound,
    durationMs: elapsedMs(state),
    tokensInput: usage?.input_tokens ?? null,
    tokensOutput: usage?.output_tokens ?? null,
    tokensCacheRead: usage?.cache_read_tokens ?? null,
    tokensCacheWrite: usage?.cache_creation_tokens ?? null,
  };
}
