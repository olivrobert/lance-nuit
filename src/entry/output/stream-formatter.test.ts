import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const formatter = join(import.meta.dir, "stream-formatter.ts");
const finished = `${JSON.stringify({ type: "runner.finished", status: "FAIL", ts: "2026-01-01T00:00:00.000Z" })}\n`;
const afterwards = `${JSON.stringify({ type: "pipeline-step", name: "later" })}\n`;

function run(args: string[]): string {
  const result = spawnSync(process.execPath, [formatter, ...args], {
    input: finished + afterwards,
    encoding: "utf-8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  return result.stdout;
}

test("shows the terminal marker and keeps reading without auto-close", () => {
  const out = run([]);
  expect(out).toContain("run finished: FAIL");
  expect(out).toContain("step: later");
});

test("stops at the terminal marker with auto-close", () => {
  const out = run(["--auto-close"]);
  expect(out).toContain("run finished: FAIL");
  expect(out).not.toContain("later");
});
