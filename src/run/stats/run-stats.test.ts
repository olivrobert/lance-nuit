import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withRunsDb } from "../db/index.js";
import { readRunBranches } from "./history-reader.js";
import { emitRunStats } from "./run-stats.js";
import { seedRuns } from "./test-harness.js";

function gitRepo(branch: string): string {
  const dir = mkdtempSync(join(tmpdir(), "runstats-git-"));
  execFileSync("git", ["init", "-q", "-b", branch], { cwd: dir });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], {
    cwd: dir,
  });
  return dir;
}

function columns(runId: string, env: NodeJS.ProcessEnv): { branch: string | null; commit_sha: string | null } | null {
  return withRunsDb({ env }, (db) =>
    db
      .query<{ branch: string | null; commit_sha: string | null }, [string]>(
        "SELECT branch, commit_sha FROM runs WHERE run_id = ?",
      )
      .get(runId),
  );
}

const isolatedDb = (): NodeJS.ProcessEnv => ({
  LANCENUIT_DB: join(mkdtempSync(join(tmpdir(), "runstats-db-")), "runs.sqlite"),
});

test("emitRunStats: stamps the branch and commit on the run's row and names the database", () => {
  const env = isolatedDb();
  const repo = gitRepo("feat/stats");
  seedRuns([{ runId: "r-1", project: repo }], env);
  const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo }).toString().trim();

  const written = emitRunStats({ runId: "r-1", run_dir: "/unused" }, { projRoot: repo, env });

  expect(written).toBe(env.LANCENUIT_DB as string);
  expect(columns("r-1", env)).toEqual({ branch: "feat/stats", commit_sha: head });
  expect([...readRunBranches(repo, { env })]).toEqual([["r-1", "feat/stats"]]);
});

test("emitRunStats: a probe outside git keeps what an earlier stamp found", () => {
  const env = isolatedDb();
  const outside = mkdtempSync(join(tmpdir(), "runstats-nogit-"));
  seedRuns([{ runId: "r-2", project: outside, branch: "main", commitSha: "abc1234" }], env);

  expect(emitRunStats({ runId: "r-2", run_dir: "/unused" }, { projRoot: outside, env })).not.toBeNull();
  expect(columns("r-2", env)).toEqual({ branch: "main", commit_sha: "abc1234" });
});

test("emitRunStats: the run id falls back to the run directory's name", () => {
  const env = isolatedDb();
  const repo = gitRepo("fix/dir");
  seedRuns([{ runId: "20260711T090000.000Z-bugfix-abcdef", project: repo }], env);

  emitRunStats(
    { run_dir: join(repo, "runs", "bugfix", "20260711T090000.000Z-bugfix-abcdef") },
    { projRoot: repo, env },
  );

  expect(columns("20260711T090000.000Z-bugfix-abcdef", env)?.branch).toBe("fix/dir");
});

test("emitRunStats: without a row or a database, nothing is written and nothing is created", () => {
  const env = isolatedDb();
  const repo = gitRepo("main");

  expect(emitRunStats({ runId: "missing", run_dir: "/unused" }, { projRoot: repo, env })).toBeNull();
  expect(existsSync(env.LANCENUIT_DB as string)).toBe(false);

  seedRuns([{ runId: "other", project: repo }], env);
  expect(emitRunStats({ runId: "missing", run_dir: "/unused" }, { projRoot: repo, env })).toBeNull();
});
