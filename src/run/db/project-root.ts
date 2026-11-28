//
// Canonical project root resolution for the global runs database.
//
// Normal repositories, linked git worktrees, and git submodules must each map
// to a single canonical repository working tree so runs created from a worktree
// share the same project identity as the main clone, while submodules keep
// their own working tree root instead of resolving into `.git/modules`.

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

const GIT_TIMEOUT_MS = 5_000;
const WORKTREE_PREFIX = "worktree ";

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Path may not exist yet or be inaccessible; fall back to lexical resolution.
    return resolve(path);
  }
}

function parsePrimaryWorktreePath(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith(WORKTREE_PREFIX)) {
      const worktreePath = line.slice(WORKTREE_PREFIX.length).trim();
      if (worktreePath) return worktreePath;
    }
  }
  return null;
}

function resolveGitDirWorktree(gitDir: string, cwd: string): string {
  const configPath = join(gitDir, "config");
  if (existsSync(configPath)) {
    const configResult = spawnSync("git", ["config", "--file", configPath, "--get", "core.worktree"], {
      cwd,
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
    });
    if (!configResult.error && configResult.status === 0 && typeof configResult.stdout === "string") {
      const configuredWorktree = configResult.stdout.trim();
      if (configuredWorktree) return canonicalPath(resolve(gitDir, configuredWorktree));
    }
  }

  const toplevelResult = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });
  if (!toplevelResult.error && toplevelResult.status === 0 && typeof toplevelResult.stdout === "string") {
    const toplevel = toplevelResult.stdout.trim();
    if (toplevel) return canonicalPath(toplevel);
  }

  return canonicalPath(gitDir);
}

/**
 * Resolve the canonical main working tree root for `cwd`.
 *
 * Uses the first `worktree <path>` entry reported by `git worktree list --porcelain`.
 * For git submodules (where git reports the `.git/modules/...` gitdir as the first
 * worktree entry), resolves `core.worktree` back to the submodule's working tree.
 * Falls back to `realpathSync(cwd)` outside git repositories.
 */
export function resolveProjectRoot(cwd: string = process.cwd()): string {
  const result = spawnSync("git", ["worktree", "list", "--porcelain"], {
    cwd,
    encoding: "utf-8",
    timeout: GIT_TIMEOUT_MS,
  });

  if (!result.error && result.status === 0 && typeof result.stdout === "string") {
    const worktreePath = parsePrimaryWorktreePath(result.stdout);
    if (worktreePath) {
      if (existsSync(join(worktreePath, ".git"))) {
        return canonicalPath(worktreePath);
      }
      return resolveGitDirWorktree(worktreePath, cwd);
    }
  }

  return canonicalPath(cwd);
}

// Memo of a stable computation keyed by its input: every save and read of a run
// resolves its project, and `git` costs milliseconds each time.
const projectRoots = new Map<string, string>();

/** `resolveProjectRoot`, computed once per process for each `cwd`. */
export function cachedProjectRoot(cwd: string): string {
  const key = resolve(cwd);
  let root = projectRoots.get(key);
  if (root === undefined) {
    root = resolveProjectRoot(key);
    projectRoots.set(key, root);
  }
  return root;
}
