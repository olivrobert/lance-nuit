import { appendFileSync } from "node:fs";
import { artifactScopeFor, outputFieldsOf } from "../runners.js";
import { resolveTemplateAsync } from "../../shared/language/context.js";
import { bindSession, latestAttemptLog, type RunStepView } from "../../run/index.js";
import { errorMessage } from "../../shared/lib/errors.js";
import { restampOutputs, stampKey } from "../../work-items/index.js";
import { buildFixContext, type FixRun, selectResumedSession } from "./fix-loop-runtime.js";
import { type FixResult, readCaptures, refusedCaptureEntry, runFixAttempt } from "./step-attempt.js";
import { headCommit, snapshotTree, type TreeSnapshot, treeChanges } from "./tree-snapshot.js";

/** Repair-pass result. */
export interface FixPassResult {
  fix: FixResult;
}

/** One repair pass: prompt, session, repair agent, and persistence of the session
 * forked by `--resume` and of the outputs it rewrote. The errors it repairs are
 * extracted by the caller, which owns the output they describe. */
export async function performFixAttempt(
  fx: FixRun,
  input: {
    output: string;
    /** Errors extracted from `output`. */
    errors: string;
    lastFailReason?: string;
    /** Labels for the log line (`Fix claude (2/3)`) and separator (`fix 2/3`). */
    label: string;
    banner: string;
    /** Repair-agent spawn options, with escalation already applied. */
    agentOptions: unknown;
  },
): Promise<FixPassResult | undefined> {
  const { run, step, baseCtx, budget, deps, fixSpec, resumeSession } = fx;
  const { useResume, resumedSession } = selectResumedSession(
    run,
    fixSpec,
    fx.fixBackend,
    fx.sizeThresholdKb,
    resumeSession,
    input.label,
    fx.output,
  );
  if (!useResume) {
    fx.output.emit({ type: "runner.message", level: "info", message: `  → Fix ${fixSpec.id} (${input.label})...` });
  }

  const target = useResume ? run.steps.find((candidate) => candidate.def.id === resumeSession) : undefined;

  const fixCtx = buildFixContext(baseCtx, input.output, input.errors, step.def.report_paths?.[0], input.lastFailReason);
  const prompt = (await resolveTemplateAsync(fx.fixPrompt!, fixCtx))!;
  const fix = await runFixAttempt(run, step, {
    prompt,
    budget,
    fixWithAgent: deps.runWithAgent,
    backendSpec: fixSpec,
    agentOptions: input.agentOptions,
    banner: `${input.banner}${useResume ? ` (resume "${resumeSession}")` : ""}`,
    spawn: {
      cwd: baseCtx.cwd,
      runnerDir: baseCtx.runnerDir,
      role: step.profile,
      artifactScope: artifactScopeFor(baseCtx),
      ...(useResume && resumedSession ? { resumeSession: resumedSession } : {}),
    },
    // The resumed session owes its step's captures: without their fields in the
    // request, the backend gives the repair no structured-output channel to return
    // them through, and the step's captured artifacts keep their pre-repair value.
    ...(target ? { outputFields: outputFieldsOf(target.def) } : {}),
    registry: fx.registry,
  });
  if (fx.abort.isRunAborted(run)) return undefined;

  // The --resume fork contains the repairs; write it back to the resumed step so a
  // following gate does not resume the pristine pre-fix session.
  if (useResume && resumeSession !== undefined) {
    const resumed = fix.session ?? resumedSession;
    if (target && resumed) bindSession(run, target, resumed);
    if (target && fix.ok && (await writeResumedCaptures(fx, target, fix))) await restampResumed(fx, target);
  }

  return { fix };
}

/** The repair is a pass of the resumed step for its outputs, so the captures it
 *  returned are written as that step's attempt writes them, before the restamp.
 *  One absent or refused writes none and restamps nothing: the restamp would
 *  otherwise vouch for the pre-repair artifact as the step's fresh output.
 *  Returns whether the restamp may go on. */
async function writeResumedCaptures(fx: FixRun, target: RunStepView, fix: FixResult): Promise<boolean> {
  const captures = target.def.captures ?? [];
  if (captures.length === 0) return true;
  try {
    for (const { capture, value } of readCaptures(captures, fix.structuredOutput)) {
      await capture.artifact.write(fx.baseCtx, value);
    }
    return true;
  } catch (error) {
    const failReason = errorMessage(error);
    try {
      // The structured output travels through a tool call the step log never shows.
      const log = latestAttemptLog(fx.run, fx.step);
      if (log) appendFileSync(log, refusedCaptureEntry(failReason, fix.structuredOutput));
    } catch {
      // The warning below still says why.
    }
    fx.output.emit({
      type: "runner.message",
      level: "warn",
      message: `${target.def.name} — captures not refreshed by the resumed fix, not restamped: ${failReason}`,
    });
    return false;
  }
}

/** The resumed step would otherwise find its outputs moved on the next admission,
 *  run again in a fresh session, and overwrite the repair. */
async function restampResumed(fx: FixRun, target: RunStepView): Promise<void> {
  const { baseCtx } = fx;
  if (!baseCtx.paths.workItemDir) return;
  try {
    await restampOutputs(baseCtx, target.def, stampKey(target.id, baseCtx.lot));
  } catch (error) {
    fx.output.emit({
      type: "runner.message",
      level: "warn",
      message: `${target.def.name} — not restamped after the resumed fix, it will run again: ${errorMessage(error)}`,
    });
  }
}

/** The working tree and head a repair may change. */
export interface WorkState {
  tree: TreeSnapshot;
  head: string | undefined;
}

export async function workState(cwd: string): Promise<WorkState | undefined> {
  const tree = await snapshotTree(cwd);
  return tree && { tree, head: await headCommit(cwd) };
}

/** The run directory holds the runner's own logs and state, written by the fix pass
 *  itself: a change there is not a repair. */
export function workStateChanged(before: WorkState, after: WorkState, runDir: string): boolean {
  return before.head !== after.head || treeChanges(before.tree, after.tree, [runDir]).length > 0;
}
