// The statistics a run's snapshot cannot give: the git branch and commit it
// finished on, stamped on its row of the runs database. Its cost, tokens and
// duration are written by every save of the run.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { PipelineContext } from "../../shared/language/context.js";
import { resolveRunsDbPath, setRunGitInfo, withRunsDb } from "../db/index.js";
import type { RunView } from "../run.js";

function gitValue(projRoot: string, args: string[]): string | null {
  try {
    // Synchronous because emitRunStats runs in a signal handler; bounded, and a
    // failure only leaves the column as it was.
    const out = spawnSync("git", args, {
      cwd: projRoot,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    });
    return out.status === 0 ? out.stdout.toString().trim() || null : null;
  } catch {
    // Git metadata is optional and must not block the run's ending.
    return null;
  }
}

export interface EmitRunStatsOptions {
  projRoot?: string;
  context?: PipelineContext;
  /** Environment resolving the database (`LANCENUIT_DB`, `PIPELINE_HOME`). */
  env?: NodeJS.ProcessEnv;
}

/**
 * Stamp the branch and commit `projRoot` is on onto the run's row. A probe that
 * reads nothing keeps the stored value. Returns the database holding the row,
 * or null when no row holds the run or the write failed: statistics are best
 * effort and never change a run's outcome.
 */
export function emitRunStats(run: Pick<RunView, "runId" | "run_dir">, opts: EmitRunStatsOptions = {}): string | null {
  const projRoot = opts.projRoot ?? opts.context?.cwd ?? process.cwd();
  try {
    const path = resolveRunsDbPath(opts.env ? { env: opts.env } : {});
    // The run's first save creates the database; without it there is no row to stamp.
    if (!path || path === ":memory:" || !existsSync(path)) return null;
    const branch = gitValue(projRoot, ["branch", "--show-current"]);
    const commitSha = gitValue(projRoot, ["rev-parse", "--short", "HEAD"]);
    const runId = run.runId ?? basename(run.run_dir);
    const stamped = withRunsDb({ path }, (db) =>
      setRunGitInfo(db, runId, {
        ...(branch !== null ? { branch } : {}),
        ...(commitSha !== null ? { commitSha } : {}),
      }),
    );
    return stamped ? path : null;
  } catch {
    // Statistics are best effort and cannot change the run's outcome.
    return null;
  }
}
