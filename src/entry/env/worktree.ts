// --worktree mode: the run executes in a dedicated git worktree; the main clone
// remains free during the run, and two runs can execute in parallel (runlock is per
// cwd). Setup hooks are entirely optional and belong to the project under `.lance-nuit/`.
//
// Idempotent setup: an already registered worktree is reused as-is (run resume).
// Provisioning copies only settings/artifacts explicitly requested under `.lance-nuit`.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CONFIG_FILE } from "../../shared/env/kit-paths.js";
import { HISTORY_DIR, kitPath, RUNNER_STATE_DIR, worktreesRoot } from "../../shared/env/kit-layout.js";
import { runSupervisedCommand } from "../../shared/process/process-runner.js";
import type { ProcessScope } from "../../shared/process/process-supervision.js";
import { log } from "../../shared/runtime/logging.js";
import { acquireRunnerLock, releaseRunnerLock } from "./runlock.js";

/** Number of raw output lines shown when setup fails. */
const SETUP_FAILURE_TAIL = 20;
const GIT_ASYNC_TIMEOUT_MS = 120_000;
const FETCH_BASE_TIMEOUT_MS = 30_000;
const INIT_ASYNC_TIMEOUT_MS = 120_000;
const SETUP_ASYNC_TIMEOUT_MS = 900_000;
// Dependency installs and a database reset run here, which outlast a setup hook.
const READY_ASYNC_TIMEOUT_MS = 1_800_000;
const TEARDOWN_ASYNC_TIMEOUT_MS = 300_000;
const STOP_ASYNC_TIMEOUT_MS = 300_000;

function firstExistingPath(paths: readonly string[]): string | null {
  return paths.find((path) => existsSync(path)) ?? null;
}

function setupHookNames(mode: WorktreeMode): readonly string[] {
  return mode === "light" ? ["worktree-setup-light.sh", "worktree-setup.sh"] : ["worktree-setup.sh"];
}

/** Setup script output: everything goes to a temporary log (tee), while only marker
 *  lines (→ ⚠ ✓ ✗ from step()/warn()) are shown live (line-buffered grep; a buffered
 *  Node spawnSync would print everything only at the end). Tool noise is emitted
 *  only on failure through the log. `|| true`: grep exits 1 on no match, which
 *  would hide the real status under pipefail. */
const SETUP_PIPE = `set -o pipefail
bash "$1" "$2" 2>&1 | tee "$3" | { grep --line-buffered -E '^[[:space:]]*(→|⚠|✓|✗)' | sed -u 's/^[[:space:]]*/  /' >&2 || true; }`;

export function tailLines(output: string, n: number): string[] {
  const lines = output
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l !== "");
  return lines.slice(-n);
}

export interface WorktreeSpec {
  /** Worktree directory: <root>/<project>/<dir>. */
  path: string;
  /** Directory name (= ticket slug). */
  dir: string;
  /** Worktree scaffold branch (the pipeline then creates its own branches). */
  branch: string;
  mainRepo: string;
}

export interface WorktreeSetupOptions {
  baseBranch: string;
  /** Relative ticket path under `specPath` (copied when gitignored). */
  ticketDir?: string;
  /** Relative ticket root from pipeline.config.json. */
  specPath?: string;
  /** "auto": run the optional project hook. "skip": do not. */
  stack?: "auto" | "skip";
  /** Optional hook mode; the runner infers no service from it. */
  mode?: WorktreeMode;
}

export type WorktreeMode = "light" | "full";

export interface WorktreeSetupResult {
  reused: boolean;
  /** Ref the new scaffold branch started from; null when the worktree or its branch already existed. */
  base: string | null;
  warnings: string[];
}

/** Filesystem/compose-safe slug: "PROJ-62" → "proj-62", "exports/PROJ-1478" → "exports-proj-1478". */
export function slugifyTicket(ticket: string): string {
  return ticket
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function worktreeSpecFor(ticket: string, mainRepo: string, root: string = worktreesRoot()): WorktreeSpec {
  const project = basename(mainRepo);
  const dir = slugifyTicket(ticket);
  return {
    dir,
    path: join(root, project, dir),
    branch: `wt/${dir}`,
    mainRepo,
  };
}

/** Git repository root containing cwd, or null outside a repository. */
export async function gitToplevelAsync(cwd: string): Promise<string | null> {
  const r = await gitCommandAsync(cwd, ["rev-parse", "--show-toplevel"]);
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/** Whether cwd is INSIDE a linked worktree (not the main checkout); nesting is forbidden. */
export async function isLinkedWorktreeAsync(cwd: string): Promise<boolean> {
  const r = await gitCommandAsync(cwd, ["rev-parse", "--git-dir", "--git-common-dir"]);
  if (r.status !== 0) return false;
  const [gitDir, commonDir] = r.stdout.trim().split("\n");
  return !!gitDir && !!commonDir && gitDir !== commonDir;
}

async function isRegisteredWorktreeAsync(mainRepo: string, path: string): Promise<boolean> {
  const r = await gitCommandAsync(mainRepo, ["worktree", "list", "--porcelain"]);
  if (r.status !== 0) return false;
  return r.stdout.split("\n").some((line) => line === `worktree ${path}`);
}

async function branchExistsAsync(mainRepo: string, branch: string): Promise<boolean> {
  const r = await gitCommandAsync(mainRepo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  return r.status === 0;
}

async function gitCommandAsync(cwd: string, args: string[]) {
  return runSupervisedCommand("git", args, { cwd, timeoutMs: GIT_ASYNC_TIMEOUT_MS });
}

async function gitAsync(mainRepo: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  const r = await gitCommandAsync(mainRepo, args);
  return { ok: r.status === 0, output: `${r.stdout}${r.stderr}`.trim() };
}

/** Remote-tracking counterpart of a local base branch: its upstream, else origin. */
async function remoteBaseAsync(
  mainRepo: string,
  baseBranch: string,
): Promise<{ remote: string; branch: string; ref: string } | null> {
  if (!(await branchExistsAsync(mainRepo, baseBranch))) return null;
  const remote = await gitAsync(mainRepo, ["config", `branch.${baseBranch}.remote`]);
  const merge = await gitAsync(mainRepo, ["config", `branch.${baseBranch}.merge`]);
  if (remote.ok && remote.output !== "." && merge.ok && merge.output.startsWith("refs/heads/")) {
    const branch = merge.output.slice("refs/heads/".length);
    return { remote: remote.output, branch, ref: `${remote.output}/${branch}` };
  }
  if (!(await gitAsync(mainRepo, ["remote", "get-url", "origin"])).ok) return null;
  return { remote: "origin", branch: baseBranch, ref: `origin/${baseBranch}` };
}

async function isAncestorAsync(mainRepo: string, ancestor: string, descendant: string): Promise<boolean> {
  return (await gitAsync(mainRepo, ["merge-base", "--is-ancestor", ancestor, descendant])).ok;
}

/** Start point of a new scaffold branch. A local base that is only behind its
 *  remote would start the run from stale code, so the remote ref wins; a local
 *  base with its own commits is kept, with a warning. No remote or a failed
 *  fetch leaves the local base. */
async function resolveBaseAsync(mainRepo: string, baseBranch: string, warnings: string[]): Promise<string> {
  const remoteBase = await remoteBaseAsync(mainRepo, baseBranch);
  if (!remoteBase) return baseBranch;
  const { remote, branch, ref } = remoteBase;
  const fetched = await runSupervisedCommand("git", ["fetch", "--quiet", remote, branch], {
    cwd: mainRepo,
    timeoutMs: FETCH_BASE_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (fetched.status !== 0) return baseBranch;
  if (!(await gitAsync(mainRepo, ["rev-parse", "--verify", "--quiet", `refs/remotes/${ref}`])).ok) return baseBranch;
  if (await isAncestorAsync(mainRepo, ref, baseBranch)) {
    if (!(await isAncestorAsync(mainRepo, baseBranch, ref))) {
      warnings.push(`local ${baseBranch} is ahead of ${ref}; the worktree starts from the local ${baseBranch}`);
    }
    return baseBranch;
  }
  if (await isAncestorAsync(mainRepo, baseBranch, ref)) return ref;
  warnings.push(
    `local ${baseBranch} has diverged from ${ref}; the worktree starts from the local ${baseBranch}, without the commits only ${ref} has`,
  );
  return baseBranch;
}

async function ensureWorktreeAsync(
  spec: WorktreeSpec,
  baseBranch: string,
  warnings: string[],
): Promise<{ reused: boolean; base: string | null }> {
  if (await isRegisteredWorktreeAsync(spec.mainRepo, spec.path)) return { reused: true, base: null };
  if (existsSync(spec.path)) {
    throw new Error(`directory exists but is not a worktree for this repository: ${spec.path}`);
  }
  mkdirSync(dirname(spec.path), { recursive: true });
  const base = (await branchExistsAsync(spec.mainRepo, spec.branch))
    ? null
    : await resolveBaseAsync(spec.mainRepo, baseBranch, warnings);
  const args =
    base === null
      ? ["worktree", "add", spec.path, spec.branch]
      : ["worktree", "add", "-b", spec.branch, spec.path, base];
  const r = await gitAsync(spec.mainRepo, args);
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.output}`);
  return { reused: false, base };
}

/** Resolve a project hook from the worktree, then the main clone.
 *
 * The second location covers local hooks not tracked by Git. Both paths are
 * explicitly under `.lance-nuit/`; no runner parent path is probed.
 */
function projectHookFor(spec: WorktreeSpec, name: string): string | null {
  return firstExistingPath([kitPath(spec.path, name), kitPath(spec.mainRepo, name)]);
}

/** Optional project hook for worktree initialization. */
async function runInitScriptAsync(spec: WorktreeSpec, warnings: string[]): Promise<void> {
  const script = projectHookFor(spec, "worktree-init.sh");
  if (!script) return;
  const r = await runSupervisedCommand("bash", [script, spec.path], { timeoutMs: INIT_ASYNC_TIMEOUT_MS });
  if (r.status !== 0) {
    const detail = r.stderr.trim();
    warnings.push(`project hook worktree-init failed${detail ? `: ${detail}` : ""}`);
  }
}

/** The runner state directory must be local to the worktree to isolate its run lock. */
function unshareRunDir(worktreePath: string): void {
  const runDir = kitPath(worktreePath, RUNNER_STATE_DIR);
  try {
    if (lstatSync(runDir).isSymbolicLink()) unlinkSync(runDir);
  } catch {
    // absent: nothing to break
  }
  mkdirSync(runDir, { recursive: true });
}

/** The work item the worktree SHARES with the main clone: its whole directory is a
 * link, never a copy. Everything under it outlives the branch — run state (`runs/`),
 * planning output (`artifacts/`: spec.md, plan.md, lots.json…), approval decisions
 * locked on the SHA-256 of the artifact they approved (`decisions/`), reports and
 * sub-US items (`US-NN/`). It is what the next run, `inspect`, the UI and an
 * `approve` issued from the main clone read back. A copy — or a link on a fixed list
 * of sub-directories — leaves whatever the list forgot inside a worktree deleted
 * right after the MR, and two histories that diverge on the first run.
 *
 * A sub-US (`PROJ-59/US-01`) links its parent, whose artifacts it reads. */
function sharedItemRoot(ticketDir: string): string {
  const subUs = ticketDir.match(/^(.+)\/US-\d{2,}$/);
  return subUs ? subUs[1]! : ticketDir;
}

/** Whether a real worktree directory holds nothing the main clone lacks: only links,
 * empty directories and files identical to their main-clone counterpart. That is the
 * leftover of a worktree provisioned with a copy plus per-directory links; replacing
 * it by a link loses nothing. */
function isDisposableShadow(dirWt: string, dirMain: string): boolean {
  for (const name of readdirSync(dirWt)) {
    const wt = join(dirWt, name);
    const main = join(dirMain, name);
    const stat = lstatSync(wt);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      if (!isDisposableShadow(wt, main)) return false;
      continue;
    }
    if (!existsSync(main) || !readFileSync(wt).equals(readFileSync(main))) return false;
  }
  return true;
}

/** Point `dirWt` at `dirMain`, creating the target on the main clone side.
 *
 * `mkdirSync(dirMain, { recursive: true })` also materializes the parent
 * directories, so a brand new ticket gets a real target instead of a dangling link.
 *
 * Three states on the worktree side:
 * - absent → symlink;
 * - already a symlink → nothing to do;
 * - a real directory → it shadows the main clone. Empty — or, with
 *   `options.replaceDisposable`, holding nothing the main clone lacks — it is a
 *   leftover of an earlier layout: it is removed and linked, no data at stake.
 *   Otherwise it holds a history written into the worktree that a blind removal
 *   would destroy: it is kept and reported, migration is manual.
 *
 * `options.sourceRequired` inverts the first line for a directory a project may
 * track in Git: there, a missing main-clone directory means "this project keeps
 * nothing to share here", and creating one would plant an empty `pipelines/` in a
 * repository that never asked for it. `options.shadowIsNormal` silences the report
 * for the same reason — a worktree that checked the directory out holds the right
 * content, not a leftover to migrate by hand. */
function linkSharedDir(
  dirMain: string,
  dirWt: string,
  options: { sourceRequired?: boolean; shadowIsNormal?: boolean; replaceDisposable?: boolean } = {},
): void {
  if (options.sourceRequired) {
    if (!existsSync(dirMain)) return;
  } else mkdirSync(dirMain, { recursive: true });
  let existing: ReturnType<typeof lstatSync> | null = null;
  try {
    existing = lstatSync(dirWt);
  } catch {
    // absent: link it below
  }
  if (existing?.isSymbolicLink()) return;
  if (existing) {
    if (readdirSync(dirWt).length > 0) {
      if (options.shadowIsNormal) return;
      if (!options.replaceDisposable || !isDisposableShadow(dirWt, dirMain)) {
        log.warn(
          `${dirWt} is a real directory in the worktree, not a link to ${dirMain} — ` +
            "what it holds stays invisible from the main clone and dies with the worktree. " +
            "It is kept as-is rather than overwritten: merge it into the main clone by hand " +
            "(worktree provisioned before this directory became shared, or content tracked by Git).",
        );
        return;
      }
    }
    // Links inside are removed, never followed: their main-clone targets stay intact.
    rmSync(dirWt, { recursive: true, force: true });
  }
  mkdirSync(dirname(dirWt), { recursive: true });
  symlinkSync(dirMain, dirWt);
}

/** Kit sub-directories the worktree SHARES with the main clone instead of owning.
 *
 * `pipeline-history/` holds `pricing.json`, the rate table for backends that
 * report no cost. Written inside the worktree, it dies with it, and every run
 * priced from that table reads as `unknown` cost.
 *
 * `node_modules/` holds the vendored `lance-nuit/contracts` package an extension
 * in the kit imports. It is git-ignored, so a fresh worktree has none: linked to
 * the main clone's, the extension resolves the same copy the CLI keeps current.
 *
 * `pipelines/` holds the kit source itself — the pipeline file and whatever it
 * imports beside it (`lib/`, `prompts/`). A project that git-ignores its whole
 * `.lance-nuit/` — the common case, since the directory also holds run state — gets
 * a worktree with no pipeline at all, and `--pipeline <name>` dies on "not found"
 * before the first step. Linked, the worktree reads the pipeline the main clone
 * runs, which is also what makes an edit to it take effect everywhere at once.
 * A project that tracks its pipelines instead is served by Git: the checkout
 * already carries them, and the two flags below leave that copy alone. */
const SHARED_KIT_DIRS = [
  { name: HISTORY_DIR },
  { name: "node_modules" },
  { name: "pipelines", sourceRequired: true, shadowIsNormal: true },
] as const;

/** Point the kit sub-directories of the worktree at the main clone's. */
function linkSharedKitDirs(spec: WorktreeSpec): void {
  for (const { name, ...options } of SHARED_KIT_DIRS) {
    linkSharedDir(kitPath(spec.mainRepo, name), kitPath(spec.path, name), options);
  }
}

/** Copy local settings/artifacts explicitly required by the run. */
function provisionLocalFiles(spec: WorktreeSpec, ticketDir: string | undefined, specPath?: string): void {
  unshareRunDir(spec.path);
  linkSharedKitDirs(spec);

  const configMain = kitPath(spec.mainRepo, CONFIG_FILE);
  const configWt = kitPath(spec.path, CONFIG_FILE);
  if (existsSync(configMain) && !existsSync(configWt)) {
    mkdirSync(dirname(configWt), { recursive: true });
    cpSync(configMain, configWt);
  }

  if (ticketDir && specPath) {
    const shared = sharedItemRoot(ticketDir);
    linkSharedDir(join(spec.mainRepo, specPath, shared), join(spec.path, specPath, shared), {
      replaceDisposable: true,
    });
  }
}

/** Optional setup hook under `.lance-nuit/`. */
export function setupScriptFor(worktreePath: string, mode: WorktreeMode = "full"): string | null {
  return firstExistingPath(setupHookNames(mode).map((name) => kitPath(worktreePath, name)));
}

/** Run a hook through SETUP_PIPE; on failure, return the tail of its raw output. */
async function runPipedHookAsync(
  label: string,
  script: string,
  spec: WorktreeSpec,
  timeoutMs: number,
  scope?: ProcessScope,
): Promise<{ ok: boolean; tail: string[] }> {
  const logFile = join(tmpdir(), `${label}-${process.pid}.log`);
  const r = await runSupervisedCommand("bash", ["-c", SETUP_PIPE, label, script, spec.path, logFile], {
    stdio: "inherit",
    timeoutMs,
    ...(scope ? { scope } : {}),
  });
  const raw = r.status !== 0 && existsSync(logFile) ? readFileSync(logFile, "utf-8") : "";
  if (existsSync(logFile)) unlinkSync(logFile);
  return { ok: r.status === 0, tail: tailLines(raw, SETUP_FAILURE_TAIL) };
}

/** Run the optional setup hook without probing or starting a stack.
 *
 * A failure throws: the steps would otherwise run, and be paid for, in a
 * half-provisioned worktree. The worktree is kept, so a re-run reuses it and
 * replays the hook, which is idempotent like on every entry. */
async function runSetupScriptAsync(spec: WorktreeSpec, mode: WorktreeMode): Promise<void> {
  const script =
    setupScriptFor(spec.path, mode) ??
    firstExistingPath(
      setupHookNames(mode)
        .map((name) => projectHookFor(spec, name))
        .filter((path) => path !== null),
    );
  if (!script) return;
  const r = await runPipedHookAsync("worktree-setup", script, spec, SETUP_ASYNC_TIMEOUT_MS);
  if (!r.ok) {
    const tail = r.tail.map((line) => `\n  │ ${line}`).join("");
    throw new Error(`project hook worktree-setup failed (${script}); the worktree is kept for a re-run${tail}`);
  }
}

/**
 * Optional project hook that finishes preparing the worktree once the stack
 * preflight has passed: dependency installs, a database reset, anything that
 * needs running services. The setup hook runs before the stack exists, so it
 * cannot do this without starting the stack itself.
 *
 * It runs on every entry into the worktree, resumes included, so it must be
 * idempotent. A failure throws: every step after it would run against a
 * half-prepared worktree and fail further from the cause.
 */
export async function runReadyHookAsync(spec: WorktreeSpec): Promise<void> {
  const script = projectHookFor(spec, "worktree-ready.sh");
  if (!script) return;
  const r = await runPipedHookAsync("worktree-ready", script, spec, READY_ASYNC_TIMEOUT_MS);
  if (!r.ok) {
    const tail = r.tail.map((line) => `\n  │ ${line}`).join("");
    throw new Error(`project hook worktree-ready failed (${script})${tail}`);
  }
}

/**
 * Optional project hook that stops the worktree's services when a run ends
 * without PASS, so a stopped work item stops holding RAM and ports. It must keep
 * their state (for example `docker compose stop`): resume starts them again
 * through the stack preflight and the ready hook. Teardown is a different hook
 * because it removes the worktree and typically drops volumes.
 *
 * `scope` lets the caller keep the hook out of the default scope, which the
 * signal handler sweeps on the first Ctrl+C. A failure throws; the caller
 * decides whether it matters.
 */
export async function runStopHookAsync(spec: WorktreeSpec, scope?: ProcessScope): Promise<void> {
  const script = projectHookFor(spec, "worktree-stop.sh");
  if (!script) return;
  const r = await runPipedHookAsync("worktree-stop", script, spec, STOP_ASYNC_TIMEOUT_MS, scope);
  if (!r.ok) {
    const tail = r.tail.map((line) => `\n  │ ${line}`).join("");
    throw new Error(`project hook worktree-stop failed (${script})${tail}`);
  }
}

/**
 * Prepare (or reuse) the run worktree. Hooks are optional and are the only external
 * scripts executed by this step.
 */
export async function setupWorktreeAsync(spec: WorktreeSpec, opts: WorktreeSetupOptions): Promise<WorktreeSetupResult> {
  const warnings: string[] = [];
  const mode = opts.mode ?? "full";
  const { reused, base } = await ensureWorktreeAsync(spec, opts.baseBranch, warnings);
  if (mode === "full") await runInitScriptAsync(spec, warnings);
  provisionLocalFiles(spec, opts.ticketDir, opts.specPath);
  if ((opts.stack ?? "auto") === "auto") await runSetupScriptAsync(spec, mode);
  unshareRunDir(spec.path);
  return { reused, base, warnings };
}

export interface WorktreeRemovalResult {
  warnings: string[];
}

/**
 * Remove the ticket worktree on demand — never on its own at the end of a run: a
 * PASS only means the MR is ready for review, and a review may still send work
 * back into this worktree.
 *
 * Order matters. Every refusal (running pipeline, uncommitted work) is checked
 * BEFORE the teardown hook, so a refused removal leaves the stack running too.
 * The hook then runs while the worktree still exists, because what it needs to
 * stop a stack (a compose override, a project name derived from the path) lives
 * in it; a failed hook keeps the worktree so the removal can simply be retried.
 * The worktree run lock is held throughout, so no run can start mid-teardown;
 * `git worktree remove` deletes it together with the directory.
 */
export async function removeWorktreeAsync(spec: WorktreeSpec): Promise<WorktreeRemovalResult> {
  if (!(await isRegisteredWorktreeAsync(spec.mainRepo, spec.path))) {
    throw new Error(`no worktree registered for this ticket: ${spec.path}`);
  }
  const lock = acquireRunnerLock(spec.path, { pid: process.pid, startedAt: new Date().toISOString() });
  if (!lock.ok) {
    const pid = lock.holder?.pid ?? lock.reclaiming?.pid;
    throw new Error(`a runner (pid ${pid}) is using the worktree; wait for it to finish`);
  }
  try {
    await refuseUncommittedWork(spec);
    await runTeardownScriptAsync(spec);
    // No --force: git's own refusal is the last guard against losing work.
    const removed = await gitAsync(spec.mainRepo, ["worktree", "remove", spec.path]);
    if (!removed.ok) throw new Error(`git worktree remove ${spec.path}: ${removed.output}`);
  } catch (error) {
    releaseRunnerLock(spec.path);
    throw error;
  }
  return { warnings: await deleteScaffoldBranchAsync(spec) };
}

/** Refuse what `git worktree remove` would refuse, but before the teardown hook
 *  has stopped anything. Ignored files (env copies, overrides) are not work. */
async function refuseUncommittedWork(spec: WorktreeSpec): Promise<void> {
  const status = await gitAsync(spec.path, ["status", "--porcelain"]);
  if (!status.ok) throw new Error(`git status in ${spec.path}: ${status.output}`);
  if (status.output !== "") {
    throw new Error(`the worktree has uncommitted changes; commit or discard them first:\n${status.output}`);
  }
}

/** Optional project hook that stops what worktree-setup started. */
async function runTeardownScriptAsync(spec: WorktreeSpec): Promise<void> {
  const script = projectHookFor(spec, "worktree-teardown.sh");
  if (!script) return;
  const r = await runSupervisedCommand("bash", [script, spec.path], {
    stdio: "inherit",
    timeoutMs: TEARDOWN_ASYNC_TIMEOUT_MS,
  });
  if (r.status !== 0) throw new Error(`project hook worktree-teardown failed (${script}); the worktree is kept`);
}

/** The scaffold branch is the runner's own; the pipeline's branches are not
 *  touched. `-d` keeps it when it carries commits no other branch has. */
async function deleteScaffoldBranchAsync(spec: WorktreeSpec): Promise<string[]> {
  if (!(await branchExistsAsync(spec.mainRepo, spec.branch))) return [];
  const r = await gitAsync(spec.mainRepo, ["branch", "-d", spec.branch]);
  return r.ok ? [] : [`branch ${spec.branch} kept: ${r.output}`];
}
