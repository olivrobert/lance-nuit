import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { seedRun } from "../../../tests/runs-db.ts";
import type { PersistedRun } from "../../run/persisted.js";
import { parseRunnerArgs } from "../cli/parse.js";
import { CliError } from "../cli-options.js";
import type { CommandEnvironment } from "./runner-command.js";
import { listRuns, runsListCommand } from "./runs-list.js";

const dirs: string[] = [];
const environment = {} as CommandEnvironment;

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lancenuit-runs-list-")));
  dirs.push(dir);
  return dir;
}

interface Seeded {
  project: string;
  runId: string;
  logDir: string;
  origin: string;
}

function seed(options: {
  status: string;
  ticket?: string;
  origin?: string;
  lock?: { pid: number };
  events?: Record<string, unknown>[];
  suffix?: string;
}): Seeded {
  const project = tempDir();
  const runId = `r-${basename(project)}${options.suffix ?? ""}`;
  const origin = options.origin ?? `chief:${basename(project)}`;
  const { logDir } = seedRun(
    {
      schemaVersion: 2,
      runId,
      name: "dev",
      pipeline: "dev",
      ...(options.ticket ? { ticket: options.ticket } : {}),
      status: options.status,
      createdAt: "2026-11-28T01:00:00.000Z",
      updatedAt: "2026-11-28T02:00:00.000Z",
      cwd: project,
      steps: [{ id: "build", status: "running", retries: 0, attempts: [] }],
    } as unknown as PersistedRun,
    {
      cwd: project,
      latest: true,
      origin,
      ...(options.lock ? { lock: options.lock } : {}),
      ...(options.events ? { events: options.events } : {}),
    },
  );
  return { project, runId, logDir, origin };
}

const stopped = (ts: string) => ({
  ts,
  type: "run.stopped",
  phase: "review",
  reason: "needs a decision",
  logPath: null,
});
const resumed = (ts: string) => ({ ts, type: "run.resumed", pipeline: "dev", steps: null, skip: null, until: null });

test("lists the runs an origin launched, with their work item, logs, pauses and snapshot", () => {
  const run = seed({
    status: "STOPPED",
    ticket: "X-1",
    events: [
      { ts: "2026-11-28T01:00:00.000Z", type: "run.started", pipeline: "dev", ticket: "X-1" },
      stopped("2026-11-28T01:10:00.000Z"),
      resumed("2026-11-28T01:30:00.000Z"),
      stopped("2026-11-28T01:40:00.000Z"),
    ],
  });
  seed({ status: "PASS", ticket: "X-1" });

  const list = listRuns({ origin: run.origin }, () => new Date("2026-11-28T03:00:00.000Z"));

  expect(list.schemaVersion).toBe(1);
  expect(list.generatedAt).toBe("2026-11-28T03:00:00.000Z");
  expect(list.runs).toHaveLength(1);
  const [listed] = list.runs;
  expect(listed).toMatchObject({
    runId: run.runId,
    projectRoot: run.project,
    ticket: "X-1",
    pipeline: "dev",
    origin: run.origin,
    effectiveStatus: "STOPPED",
    interrupted: false,
    held: false,
    logDir: run.logDir,
    ticketDir: join(run.project, ".lance-nuit", "work-items", "X-1"),
    createdAt: "2026-11-28T01:00:00.000Z",
    updatedAt: "2026-11-28T02:00:00.000Z",
  });
  expect(listed?.pauses).toEqual([
    { stoppedAt: "2026-11-28T01:10:00.000Z", resumedAt: "2026-11-28T01:30:00.000Z", reason: "needs a decision" },
    { stoppedAt: "2026-11-28T01:40:00.000Z", reason: "needs a decision" },
  ]);
  expect(listed?.snapshot).toMatchObject({ schemaVersion: 2, runId: run.runId, steps: [{ id: "build" }] });
});

test("a run without a verdict is running while a live process holds it, interrupted otherwise", () => {
  const held = seed({ status: "RUNNING", ticket: "X-2", lock: { pid: process.ppid } });
  const dead = seed({ status: "RUNNING", ticket: "X-2" });

  expect(listRuns({ origin: held.origin }).runs[0]).toMatchObject({
    effectiveStatus: "RUNNING",
    interrupted: false,
    held: true,
  });
  expect(listRuns({ origin: dead.origin }).runs[0]).toMatchObject({
    effectiveStatus: "ABORTED",
    interrupted: true,
    held: false,
  });
});

test("--run picks one run; a run without a ticket has no work item", () => {
  const run = seed({ status: "PASS" });

  const list = listRuns({ runId: run.runId });

  expect(list.runs.map((listed) => listed.runId)).toEqual([run.runId]);
  expect(list.runs[0]?.ticket).toBeUndefined();
  expect(list.runs[0]?.ticketDir).toBeUndefined();
  expect(listRuns({ runId: run.runId, origin: "someone-else" }).runs).toEqual([]);
});

test("runs --json prints the list on stdout; without --json it explains and fails", async () => {
  const run = seed({ status: "PASS", ticket: "X-3" });
  const write = process.stdout.write;
  let stdout = "";
  process.stdout.write = ((chunk: string, done?: () => void) => {
    stdout += chunk;
    done?.();
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await runsListCommand.run(
      parseRunnerArgs(["--runs", "--json", "--origin", run.origin, "--run", run.runId]),
      environment,
    );
    expect(code).toBe(0);
  } finally {
    process.stdout.write = write;
  }
  expect(JSON.parse(stdout).runs.map((listed: { runId: string }) => listed.runId)).toEqual([run.runId]);
  expect(await runsListCommand.run(parseRunnerArgs(["--runs"]), environment)).toBe(1);
});

test("the runs options belong to the runs command", () => {
  expect(() => parseRunnerArgs(["--origin", "chief:1"])).toThrow(CliError);
  expect(() => parseRunnerArgs(["--json"])).toThrow(CliError);
  expect(() => parseRunnerArgs(["--runs", "X-1"])).toThrow(CliError);
  expect(() => parseRunnerArgs(["--runs", "--export-runs"])).toThrow(CliError);
  expect(parseRunnerArgs(["--runs", "--json", "--run", "r-1"]).runId).toBe("r-1");
});
