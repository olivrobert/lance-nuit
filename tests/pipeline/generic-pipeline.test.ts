import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../../src/run/record/run.js";
import { buildPipelineContext } from "../../src/definition/pipeline/context.js";
import { finalizeRun } from "../../src/run/record/run-transitions.js";
import { makeRunStep } from "../../src/run/record/run-step.js";
import { NULL_RUN_OUTPUT } from "../../src/execution/run-output.js";
import { executeRunSteps, stepLoopDeps } from "../../src/execution/step/step-loop.js";
import { forgetRun, readRunRowOf } from "../runs-db.ts";

test("generic bash pipeline: an arbitrary identifier never accesses the Jira gateway", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pipeline-phase5-generic-"));
  const runDir = mkdtempSync(join(tmpdir(), "pipeline-phase5-run-"));
  const ticket = "arbitrary-execution-id";
  forgetRun("phase5-generic");
  const context = buildPipelineContext({ cwd, ticket });

  // The context retains historical Jira values, but any attempt to create or
  // access the gateway fails this focused smoke test.
  Object.defineProperty(context, "workItem", {
    configurable: true,
    enumerable: true,
    get(): never {
      throw new Error("generic bash pipeline touched the work-item gateway");
    },
  });

  const step = makeRunStep({
    id: "shell",
    name: "Generic shell command",
    runner: "bash",
    command: "printf 'generic-ok'",
  });
  const run: Run = {
    schemaVersion: 2,
    runId: "phase5-generic",
    name: "generic-shell",
    pipeline: "generic-shell",
    pipeline_path: join(cwd, "generic.ts"),
    run_dir: runDir,
    ticket,
    status: "RUNNING",
    steps: [step],
  };

  const outcome = await executeRunSteps(run, { resuming: false }, stepLoopDeps(NULL_RUN_OUTPUT), context);
  finalizeRun(run, outcome);

  expect(outcome.failed).toBe(false);
  expect(run.status).toBe("PASS");
  expect(step.status).toBe("done");
  expect(readRunRowOf(run.runId!)?.stateJson).toContain(ticket);
  const attemptLog = readFileSync(join(runDir, "steps", "shell", "attempt-001", "output.log"), "utf8");
  expect(attemptLog).toContain("generic-ok");
});
