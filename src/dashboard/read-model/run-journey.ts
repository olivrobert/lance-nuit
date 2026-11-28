//
// The whole run in time: every attempt of every step, and the pauses between a
// stop and the resume that followed it.
//
// The step list reads the snapshot, which keeps one start and one end per step
// and rewrites them on a resume; a step skipped as up to date then claims the
// whole wait. Only the journal knows when each attempt ran and when the run sat
// waiting for a human, so the Run tab draws from it instead.
//
// Like a step opened from the timeline, this read parses the whole journal: the
// Run tab asks for it while it is shown, the item's poll never does.

import { readRunHistory, runPausesOf } from "../../run/index.js";
import { runTreePath } from "./explorer.js";
import type { ReadModelOptions } from "./projects.js";
import { resolveRun } from "./runs.js";
import { attemptView } from "./step-detail.js";
import type { RunJourney, RunJourneyAttempt } from "./types.js";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The model the attempts spent the most on, from the figures each one settled. */
function mainModelOf(attempts: readonly RunJourneyAttempt[]): string | undefined {
  const costs = new Map<string, number>();
  for (const attempt of attempts) {
    if (attempt.model) costs.set(attempt.model, (costs.get(attempt.model) ?? 0) + (attempt.cost?.usd ?? 0));
  }
  return [...costs].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/**
 * Attempts and pauses of the run `project/ticket` is currently about.
 *
 * Attempts are ordered by start, the order they ran in. Returns `undefined` for
 * the same reasons as `readSteps`: an unlisted project, a path that disappeared,
 * or a work item with no run at all.
 */
export function readRunJourney(
  projectName: string,
  ticket: string,
  options: ReadModelOptions = {},
): RunJourney | undefined {
  const resolved = resolveRun(projectName, ticket, options);
  if (!resolved) return undefined;
  const { logDir, state, pipeline } = resolved.run;
  const history = readRunHistory(resolved.run);
  const treePathOf = (inRun: string): string => runTreePath(resolved.workItemDir, logDir, inRun);

  const attempts: RunJourneyAttempt[] = [];
  for (const [stepId, stepAttempts] of history.attempts) {
    for (const attempt of stepAttempts) attempts.push({ stepId, ...attemptView(attempt, treePathOf) });
  }
  attempts.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  const startedAt = text(state.createdAt);
  const mainModel = mainModelOf(attempts);

  return {
    pipeline,
    runId: state.runId ?? "",
    status: resolved.status,
    ...(startedAt ? { startedAt } : {}),
    ...(typeof state.max_cost_usd === "number" ? { maxCostUsd: state.max_cost_usd } : {}),
    ...(mainModel ? { mainModel } : {}),
    attempts,
    pauses: runPausesOf(history.events),
  };
}
