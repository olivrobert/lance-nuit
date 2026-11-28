import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProjectRoot } from "./project-root.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(args: string[], cwd: string): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test User",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test User",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;

  const result = spawnSync("git", args, { cwd, encoding: "utf-8", env });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr || result.error?.message}`);
  }
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  runGit(["init", "-b", "main"], dir);
  writeFileSync(join(dir, "README.md"), "# test\n");
  runGit(["add", "README.md"], dir);
  runGit(["commit", "-m", "Initial commit"], dir);
  return realpathSync(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveProjectRoot", () => {
  test("returns canonical repo root for a normal git repository and its subdirectories", () => {
    const base = makeTempDir("ln-proj-root-repo-");
    const repoRoot = initGitRepo(join(base, "my-repo"));
    const nested = join(repoRoot, "src", "nested");
    mkdirSync(nested, { recursive: true });

    expect(resolveProjectRoot(repoRoot)).toBe(repoRoot);
    expect(resolveProjectRoot(nested)).toBe(repoRoot);
  });

  test("returns main repo root for a linked git worktree", () => {
    const base = makeTempDir("ln-proj-root-wt-");
    const mainRepo = initGitRepo(join(base, "main-repo"));
    const wtDir = join(base, "linked-wt");
    runGit(["worktree", "add", "-b", "feat/wt", wtDir], mainRepo);

    const nestedInWt = join(wtDir, "deep", "dir");
    mkdirSync(nestedInWt, { recursive: true });

    expect(resolveProjectRoot(wtDir)).toBe(mainRepo);
    expect(resolveProjectRoot(nestedInWt)).toBe(mainRepo);
  });

  test("returns submodule working tree root rather than superproject or .git/modules", () => {
    const base = makeTempDir("ln-proj-root-sub-");
    const subSource = initGitRepo(join(base, "sub-source"));
    const superRepo = initGitRepo(join(base, "super-repo"));

    runGit(["-c", "protocol.file.allow=always", "submodule", "add", subSource, "libs/sub"], superRepo);
    runGit(["commit", "-m", "Add submodule"], superRepo);

    const submoduleRoot = realpathSync(join(superRepo, "libs", "sub"));
    const nestedInSub = join(submoduleRoot, "inner");
    mkdirSync(nestedInSub, { recursive: true });

    const subWorktree = join(base, "sub-wt");
    runGit(["worktree", "add", "-b", "feat/sub-wt", subWorktree], submoduleRoot);

    expect(resolveProjectRoot(submoduleRoot)).toBe(submoduleRoot);
    expect(resolveProjectRoot(nestedInSub)).toBe(submoduleRoot);
    expect(resolveProjectRoot(subWorktree)).toBe(submoduleRoot);
    expect(resolveProjectRoot(submoduleRoot)).not.toBe(superRepo);
    expect(resolveProjectRoot(submoduleRoot)).not.toContain(".git/modules");
  });

  test("falls back to canonical cwd for a plain non-git directory and symlink", () => {
    const base = makeTempDir("ln-proj-root-plain-");
    const realDir = join(base, "plain");
    const linkDir = join(base, "plain-link");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);

    const expected = realpathSync(realDir);
    expect(resolveProjectRoot(realDir)).toBe(expected);
    expect(resolveProjectRoot(linkDir)).toBe(expected);
  });
});
