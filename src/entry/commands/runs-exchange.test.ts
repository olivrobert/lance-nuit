import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { forgetRun, readRunRowOf, seedRun } from "../../../tests/runs-db.ts";
import type { PersistedRun } from "../../run/persisted.js";
import { parseRunnerArgs } from "../cli/parse.js";
import { CliError } from "../cli-options.js";
import type { CommandEnvironment } from "./runner-command.js";
import { exportRunsCommand, importRuns, importRunsCommand, parseProjectRemap } from "./runs-exchange.js";

const dirs: string[] = [];
const environment = {} as CommandEnvironment;

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

/** A finished run that spent $2, in its own project directory. */
function projectWithRun(): { project: string; runId: string } {
  const project = tempDir("lancenuit-export-");
  const runId = `r-${basename(project)}`;
  seedRun(
    {
      schemaVersion: 2,
      runId,
      name: "dev",
      pipeline: "dev",
      ticket: "X-1",
      status: "PASS",
      createdAt: "2026-11-28T01:00:00.000Z",
      updatedAt: "2026-11-28T02:00:00.000Z",
      cwd: project,
      steps: [
        { id: "build", status: "done", retries: 0, attempts: [], control: { duration_ms: 1, total_cost_usd: 2 } },
      ],
    } as unknown as PersistedRun,
    { cwd: project, latest: true, events: [{ ts: "t1", type: "run.started", runId }] },
  );
  return { project, runId };
}

async function silenced<T>(action: () => T | Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  const out = process.stdout.write;
  const err = process.stderr.write;
  let stdout = "";
  let stderr = "";
  process.stdout.write = ((chunk: string, done?: () => void) => {
    stdout += chunk;
    done?.();
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => {
    stderr += chunk;
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await action();
    return { result, stdout, stderr };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

function runCommand(command: typeof exportRunsCommand, argv: string[]) {
  return silenced(() => command.run(parseRunnerArgs(argv), environment));
}

test("the night VM's forms: export a project to a file, import it under the host's run directory", async () => {
  const { project, runId } = projectWithRun();
  const bundleFile = join(tempDir("lancenuit-bundle-"), "runs-bundle.json");
  const exported = await runCommand(exportRunsCommand, ["--export-runs", "--project", project, "--out", bundleFile]);
  expect(exported.result).toBe(0);
  expect(exported.stdout).toBe("");
  forgetRun(runId);

  const runDir = tempDir("lancenuit-night-run-");
  const imported = await runCommand(importRunsCommand, [
    "--import-runs",
    bundleFile,
    "--remap-project",
    `${project}=${runDir}`,
  ]);
  expect(imported.result).toBe(0);
  expect(imported.stderr).toContain("imported runs: 1 (updated 0, skipped 0), events: 1");

  const row = readRunRowOf(runId);
  expect(row?.projectRoot).toBe(runDir);
  expect(row?.projectName).toBe(basename(runDir));
  expect(row?.isLatest).toBe(true);
  expect(row?.logDir?.startsWith(`${runDir}/`)).toBe(true);
  expect(JSON.parse(row?.stateJson ?? "{}").cwd).toBe(runDir);
});

test("export-runs without --out writes the bundle to stdout", async () => {
  const { project, runId } = projectWithRun();
  const { result, stdout } = await runCommand(exportRunsCommand, ["--export-runs", "--project", project]);
  expect(result).toBe(0);
  expect(JSON.parse(stdout).runs.map((run: { runId: string }) => run.runId)).toEqual([runId]);
});

test("an imported run's figures come from its snapshot, not from the bundle", async () => {
  const { project, runId } = projectWithRun();
  const file = join(tempDir("lancenuit-bundle-"), "bundle.json");
  await runCommand(exportRunsCommand, ["--export-runs", "--project", project, "--out", file]);
  const bundle = JSON.parse(readFileSync(file, "utf-8"));
  bundle.runs[0].metrics.costUsd = 999;
  writeFileSync(file, JSON.stringify(bundle));
  forgetRun(runId);

  silenced(() => importRuns(file));
  expect(readRunRowOf(runId)?.metrics.costUsd).toBe(2);
});

test("a bundle holding one invalid snapshot imports nothing", async () => {
  const first = projectWithRun();
  const second = projectWithRun();
  const file = join(tempDir("lancenuit-bundle-"), "bundle.json");
  await runCommand(exportRunsCommand, [
    "--export-runs",
    "--project",
    first.project,
    "--project",
    second.project,
    "--out",
    file,
  ]);
  const bundle = JSON.parse(readFileSync(file, "utf-8"));
  expect(bundle.runs).toHaveLength(2);
  bundle.runs[1].state.steps = [{ id: "broken" }];
  writeFileSync(file, JSON.stringify(bundle));
  forgetRun(first.runId);
  forgetRun(second.runId);

  const { result, stderr } = await runCommand(importRunsCommand, ["--import-runs", file]);
  expect(result).toBe(1);
  expect(stderr).toContain("snapshot rejected");
  expect(readRunRowOf(first.runId)).toBeNull();
  expect(readRunRowOf(second.runId)).toBeNull();
});

test("import-runs refuses a missing file", async () => {
  const { result, stderr } = await runCommand(importRunsCommand, ["--import-runs", "/nonexistent/bundle.json"]);
  expect(result).toBe(1);
  expect(stderr).toContain("import-runs:");
});

test("export-runs refuses a --since that is not a date", async () => {
  expect((await runCommand(exportRunsCommand, ["--export-runs", "--since", "30d"])).result).toBe(1);
});

test("parseProjectRemap splits on the first = and refuses a missing side", () => {
  expect(parseProjectRemap("/srv/project=/tmp")).toEqual({ from: "/srv/project", to: realpathSync("/tmp") });
  expect(() => parseProjectRemap("/srv/project")).toThrow();
  expect(() => parseProjectRemap("=/tmp")).toThrow();
});

test("the runs database options belong to their command", () => {
  expect(parseRunnerArgs(["--export-runs", "--project", "/a", "--project", "/b"]).projects).toEqual(["/a", "/b"]);
  expect(parseRunnerArgs(["--import-runs", "f.json", "--remap-project", "/a=/b"]).remapProjects).toEqual(["/a=/b"]);
  expect(parseRunnerArgs(["--migrate-runs", "--root", "/a", "--dry-run"])).toMatchObject({
    roots: ["/a"],
    dryRun: true,
  });
  expect(() => parseRunnerArgs(["--remap-project", "/a=/b"])).toThrow(CliError);
  expect(() => parseRunnerArgs(["--project", "/a"])).toThrow(CliError);
  expect(() => parseRunnerArgs(["--dry-run"])).toThrow(CliError);
  expect(() => parseRunnerArgs(["--import-runs"])).toThrow(CliError);
  expect(() => parseRunnerArgs(["--export-runs", "X-1"])).toThrow(CliError);
  expect(() => parseRunnerArgs(["--since", "2026-01-01"])).toThrow(CliError);
});
