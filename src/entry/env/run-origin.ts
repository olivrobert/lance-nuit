// Who started or resumed a run, as the caller's environment names it (an app's
// thread, say), so that the app finds the runs it launched without parsing
// commands. `tools/night-vm/night.sh` does the same for a night, next to it.
//
// The record is the `origin` column of the run's row in the runs database. The
// last caller wins; a caller without the variable leaves the previous record.
import { recordOriginOf } from "../../run/index.js";
import { errorMessage } from "../../shared/lib/errors.js";
import { log } from "../../shared/runtime/logging.js";

export const RUN_ORIGIN_VARIABLE = "LANCENUIT_ORIGIN";

const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

/** Best effort: a run never stops because its origin could not be recorded.
 *  Returns the origin recorded, `null` when none was. `_now` is kept for the
 *  callers of the former file record. */
export function recordRunOrigin(
  run: { runId?: string; run_dir: string },
  env: NodeJS.ProcessEnv = process.env,
  _now: () => Date = () => new Date(),
): string | null {
  const origin = env[RUN_ORIGIN_VARIABLE]?.trim();
  if (!origin) return null;
  if (!PLAIN_NAME.test(origin)) {
    log.warn(`Ignoring ${RUN_ORIGIN_VARIABLE}, not a plain name: ${origin}`);
    return null;
  }
  const { runId } = run;
  if (runId === undefined) return null;
  try {
    return recordOriginOf(runId, origin, env) ? origin : null;
  } catch (error) {
    log.warn(`Could not record the origin of run ${runId}: ${errorMessage(error)}`);
    return null;
  }
}
