import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

describe("isolate-kit-home preload", () => {
  test("pins PIPELINE_HOME to a disposable directory under tmpdir instead of ~/.lance-nuit", () => {
    const home = process.env.PIPELINE_HOME;
    expect(home).toBeDefined();
    expect(typeof home).toBe("string");

    const resolvedHome = resolve(home!);
    const resolvedTmp = resolve(tmpdir());
    const realUserHome = resolve(join(homedir(), ".lance-nuit"));

    expect(resolvedHome.startsWith(`${resolvedTmp}${sep}`)).toBe(true);
    expect(resolvedHome).not.toBe(realUserHome);
    expect(existsSync(resolvedHome)).toBe(true);
  });

  test("leaves LANCENUIT_DB undefined by default", () => {
    expect(process.env.LANCENUIT_DB).toBeUndefined();
  });

  test("overrides inherited PIPELINE_HOME and clears LANCENUIT_DB, then removes the temp dir on exit", () => {
    const script = [
      'import { existsSync } from "node:fs";',
      "const home = process.env.PIPELINE_HOME ?? null;",
      "const db = process.env.LANCENUIT_DB ?? null;",
      "const exists = home !== null ? existsSync(home) : false;",
      "console.log(JSON.stringify({ home, db, exists }));",
    ].join(" ");

    const result = Bun.spawnSync({
      cmd: [process.execPath, "--preload", "./tests/isolate-kit-home.ts", "-e", script],
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PIPELINE_HOME: "/some/real/home",
        LANCENUIT_DB: "/some/real.sqlite",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const stderr = new TextDecoder().decode(result.stderr);
    expect(result.exitCode, `subprocess failed: ${stderr}`).toBe(0);

    const stdout = new TextDecoder().decode(result.stdout).trim();
    const payload = JSON.parse(stdout) as { home: string | null; db: string | null; exists: boolean };

    expect(payload.home).not.toBeNull();
    expect(payload.home).not.toBe("/some/real/home");
    expect(payload.home).not.toBe(process.env.PIPELINE_HOME);
    expect(resolve(payload.home!).startsWith(`${resolve(tmpdir())}${sep}`)).toBe(true);
    expect(payload.exists).toBe(true);
    expect(payload.db).toBeNull();
    expect(existsSync(payload.home!)).toBe(false);
  });
});
