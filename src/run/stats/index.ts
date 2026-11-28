//
// Entry of the run statistics: the git metadata stamped on a finished run's row
// of the runs database, the readers that roll the `runs` table up for
// `lancenuit stats` and the dashboard, and the parser of the former
// `pipeline-history/runs.jsonl` lines the import reads. Code outside this folder
// imports this file only (`module-run-stats-entry-only` in
// `.dependency-cruiser.cjs`); the other files are internals.

// Stamping a finished run.
export { emitRunStats } from "./run-stats.js";

// Reading the history.
export type {
  HistoryAggregate,
  HistoryEntry,
  HistoryFilter,
  HistoryRun,
  PipelineTotals,
} from "./history-aggregate.js";
export { readHistoryRuns, readRunBranches, summarizeHistory } from "./history-reader.js";

// The former `runs.jsonl`, for its import.
export { diagnoseHistoryEntry, type HistoryLine, parseHistoryLines } from "./history-schema.js";

// Rendering.
export { fmtInt, statusBadge } from "./stats-core.js";
