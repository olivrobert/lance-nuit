// Fixture builder shared by the read-model tests: a disposable kit home, a
// project tree, and work items whose runs are stored exactly as the runner
// stores them (a row of the runs database, `latest` and lock included, and its
// log directory `runs/<pipeline>/<runId>/` on disk).

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { forgetRun, readRunRowOf, seedRun } from "../../../tests/runs-db.js";
import {
  appendRunEventRows,
  claimRunLock,
  type RunRowClosure,
  readRunRowByLogDir,
  setRunClosure,
  setRunGitInfo,
  withRunsDb,
} from "../../run/db/index.js";
import type { PersistedRun } from "../../run/index.js";

export const SPEC_PATH = ".lance-nuit/work-items";

const created: string[] = [];

export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** `~/.lance-nuit/ui/projects.json` as the dashboard writes it. */
export function writeProjectsFile(home: string, paths: string[]): void {
  writeJson(join(home, "ui", "projects.json"), { projects: paths.map((path) => ({ path })) });
}

export interface ProjectConfigOptions {
  provider?: string;
  project?: string;
  baseUrl?: string;
}

export function makeProject(name: string, config: ProjectConfigOptions = {}): string {
  const root = join(makeTempDir("read-model-project-"), name);
  mkdirSync(root, { recursive: true });
  writeJson(join(root, ".lance-nuit", "config.json"), {
    workItem: {
      provider: config.provider ?? "jira",
      project: config.project ?? "PROJ",
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    },
  });
  return root;
}

export function workItemDir(root: string, ticket: string): string {
  return join(root, SPEC_PATH, ticket);
}

/** A worktree as `--worktree` provisions it: its work item is a link to the main
 *  clone's, never a copy (`entry/env/worktree.ts`). Returns the worktree path. */
export function linkWorktree(root: string, ticket: string): string {
  const worktree = join(makeTempDir("read-model-worktree-"), "demo-app");
  const shared = workItemDir(root, ticket);
  mkdirSync(shared, { recursive: true });
  const link = workItemDir(worktree, ticket);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(shared, link);
  return worktree;
}

export interface RunFixture extends Partial<PersistedRun> {
  runId: string;
}

/** Store one run as its pipeline's `latest` and create its log directory, which
 *  is returned. Writing two runs for the same pipeline moves `latest`, exactly
 *  as a resume or a `--fresh` run does. */
export function writeRun(root: string, ticket: string, pipeline: string, run: RunFixture): string {
  const runDir = join(workItemDir(root, ticket), "runs", pipeline, run.runId);
  // A run id is a key of the database the whole suite shares: a fixed id an
  // earlier test stored elsewhere would bring its journal and lock along.
  if (readRunRowOf(run.runId)?.logDir !== runDir) forgetRun(run.runId);
  const state: PersistedRun = {
    schemaVersion: 2,
    name: pipeline,
    pipeline,
    ticket,
    steps: [],
    ...run,
  };
  seedRun(state, { cwd: root, specPath: SPEC_PATH, logDir: runDir, latest: true });
  return runDir;
}

function runIdAt(runDir: string): string {
  return withRunsDb({}, (db) => readRunRowByLogDir(db, runDir))?.runId ?? basename(runDir);
}

export function writeArtifact(root: string, ticket: string, name: string, body: string): void {
  writeWorkItemFile(root, ticket, join("artifacts", name), body);
}

/** Any file of a work item, addressed the way the explorer addresses it. Returns
 *  its absolute path. */
export function writeWorkItemFile(root: string, ticket: string, relativePath: string, body: string): string {
  const path = join(workItemDir(root, ticket), relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return path;
}

/** Append to the journal of the run stored at `runDir`, as the runner does. */
export function writeRunEvents(runDir: string, events: Record<string, unknown>[]): void {
  const runId = runIdAt(runDir);
  const rows = events.map((event) => ({
    ts: String(event.ts ?? ""),
    type: String(event.type),
    payloadJson: JSON.stringify(event),
  }));
  withRunsDb({}, (db) => appendRunEventRows(db, runId, rows));
}

/** The live feed, `feed.jsonl`, one JSON object per line. */
export function writeRunFeed(runDir: string, events: Record<string, unknown>[]): void {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "feed.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
}

/** A pid no process can hold: a just-exited child would do too, until the
 *  kernel recycles its pid for an unrelated process. */
export const DEAD_PID = 2147483646;

/** The lock of the run stored at `runDir`, held by `pid` with no start token so
 *  liveness is a pid probe. A live holder must be `process.ppid`: the runner
 *  reads its own pid as "ours" and never as a foreign holder. */
export function writeRunLock(runDir: string, pid: number): void {
  const runId = runIdAt(runDir);
  withRunsDb({}, (db) => claimRunLock(db, runId, { pid, pidStart: null, nonce: `test-${pid}` }, () => false));
}

/** A human closure of the run stored at `runDir`, as `lancenuit close` records it. */
export function writeRunClosure(runDir: string, closure: RunRowClosure): void {
  const runId = runIdAt(runDir);
  withRunsDb({}, (db) => setRunClosure(db, runId, closure));
}

/** The branch the run stored at `runDir` finished on, as the runner records it. */
export function writeRunBranch(runDir: string, branch: string): void {
  const runId = runIdAt(runDir);
  withRunsDb({}, (db) => setRunGitInfo(db, runId, { branch }));
}

/** An approval decision locked to `body`; pass the body the artifact had when it
 *  was approved to build a stale one. The hash is computed here, not borrowed
 *  from the runner: the fixture states the file format, the code under test
 *  must read it. */
export function writeDecision(
  root: string,
  ticket: string,
  subject: string,
  artifact: string,
  body: string,
  rejection?: { reason: string; round: number },
): void {
  writeJson(join(workItemDir(root, ticket), "decisions", `${subject}.json`), {
    schemaVersion: 1,
    decision: rejection ? "rejected" : "approved",
    subject,
    artifact: `artifacts/${artifact}`,
    artifactSha256: createHash("sha256").update(body).digest("hex"),
    decidedAt: "2026-09-05T08:00:00.000Z",
    decidedBy: "Olivier",
    ...(rejection ?? {}),
  });
}
