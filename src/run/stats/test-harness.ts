//
// Rows of the `runs` table for the history readers' tests, inserted as SQL so a
// test states exactly what the database holds, computed columns included.

import { basename } from "node:path";
import { cachedProjectRoot, withRunsDb } from "../db/index.js";

export interface SeedRun {
  runId: string;
  /** Project directory; its canonical root tags the row. */
  project: string;
  /** Merged over a minimal snapshot of `pipeline`. */
  state?: Record<string, unknown>;
  pipeline?: string;
  historyOnly?: boolean;
  logDir?: string;
  branch?: string;
  commitSha?: string;
  costUsd?: number;
  costEstimated?: boolean;
  costUnknown?: boolean;
  durationMs?: number;
  tokens?: { in?: number; out?: number; cacheRead?: number; cacheWrite?: number };
}

/** Insert `runs` into the database `env` resolves (by default the suite's
 *  `$PIPELINE_HOME/runs.sqlite`). */
export function seedRuns(runs: readonly SeedRun[], env: NodeJS.ProcessEnv = process.env): void {
  withRunsDb({ env }, (db) => {
    const insert = db.query(
      `INSERT INTO runs (
        run_id, project_root, project_name, state_json, history_only, log_dir, branch, commit_sha, cost_usd,
        cost_estimated, cost_unknown, duration_ms, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const run of runs) {
      const root = cachedProjectRoot(run.project);
      const pipeline = run.pipeline ?? "feature";
      const state = { schemaVersion: 2, runId: run.runId, name: pipeline, pipeline, steps: [], ...run.state };
      insert.run(
        run.runId,
        root,
        basename(root),
        JSON.stringify(state),
        run.historyOnly ? 1 : 0,
        run.logDir ?? null,
        run.branch ?? null,
        run.commitSha ?? null,
        run.costUsd ?? null,
        run.costEstimated ? 1 : 0,
        run.costUnknown ? 1 : 0,
        run.durationMs ?? null,
        run.tokens?.in ?? null,
        run.tokens?.out ?? null,
        run.tokens?.cacheRead ?? null,
        run.tokens?.cacheWrite ?? null,
      );
    }
  });
}
