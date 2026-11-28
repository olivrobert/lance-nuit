//
// Runtime schema of one line of the former central history
// (`pipeline-history/runs.jsonl`), which the runner no longer writes: the import
// into the runs database reads it with `parseHistoryLines`.
//
// The interfaces in `stats-core.ts` stay the authoritative types: this module
// imports them and proves, at compile time, that the schema output is
// assignable to `HistoryLine` (and `HistoryLine` to the schema input, so any
// line a former release wrote stays readable). No public type is inferred from
// a schema, and nothing the installed DSL declarations reach may import this
// module — `zod` would then leak into projects that never installed it. See
// `guide/architecture.md`, section "Persistence and observability".
//
// Diagnostic policy for this boundary: a line that fails the schema is NOT an
// error to raise. `parseHistoryLines` skips it and keeps reading — the former
// writer deliberately preserved lines it could not parse, and a reader that
// threw would lose the whole file over one truncated write.
// `diagnoseHistoryEntry` exposes the reason for tools that want it.
//
// What stays out of the schema: the reading of an absent field (`parentRunId`
// missing means "root run", `costUsd` missing means "unpriced") belongs to the
// import. Rule of thumb: the schema judges one line on its own; anything
// needing a second source of truth, or a policy, is code.

import * as z from "zod";
import { FAIL_CAUSES } from "../../contracts/backends.js";
import type { StepFailKind } from "../../contracts/backends.js";
import type { AssertAssignable, Plain } from "../../shared/lib/type-assertions.js";
import type { RunOutcomeState, RunOutcomeStopKind, RunStopKind, RunStopState } from "../persisted.js";
import type { PhaseStats, RunStatsEntry, TokenCounts, UsageStatus } from "./stats-core.js";

/* ------------------------------------------------------------------------- *
 * Compatibility rules
 *
 * - Every object is `looseObject`: a field added by a later release must not
 *   make the line unreadable by an earlier one, and vice versa.
 * - Every field is optional but `runId`, because `HistoryLine` is
 *   `Partial<RunStatsEntry> & { runId: string }`: a line may predate any schema
 *   addition, and the reader already treats each field as suspect.
 * - A field of the wrong kind, or an enumerated value this release does not
 *   know, reads as ABSENT (`tolerant`): the line is kept and aggregated on what
 *   it still says. Dropping it would silently under-report the spend of a run
 *   written by a newer runner, which is worse than showing that run with an
 *   unknown status. Only `runId` decides whether a line is a run at all — the
 *   same rule the backend NDJSON schemas apply to a provider stream.
 * ------------------------------------------------------------------------- */

const USAGE_STATUSES = ["partial", "unavailable"] as const satisfies readonly UsageStatus[];
export const RUN_STATS_STATUSES = [
  "PASS",
  "FAIL",
  "STOPPED",
  "ABORTED",
  "SUPERSEDED",
  "UNKNOWN",
] as const satisfies readonly RunStatsEntry["status"][];
const STOP_KINDS = [
  "needs-info",
  "needs-decision",
  "needs-human",
  "blocked",
  "until",
] as const satisfies readonly RunStopKind[];
const FAIL_KINDS = ["verdict", "technical"] as const satisfies readonly StepFailKind[];
const OUTCOME_STOP_KINDS = ["budget-exceeded", "cost-unaccounted"] as const satisfies readonly RunOutcomeStopKind[];

/** Wrong kind or unknown value → absent; the line survives. */
const tolerant = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

const nullableString = z.string().nullable();
const optionalNullableString = tolerant(nullableString);
const optionalString = tolerant(z.string());
const optionalNumber = tolerant(z.number());

const TokenCountsSchema = z.looseObject({
  in: z.number(),
  out: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
});

const RunStopStateSchema = z.looseObject({
  subject: optionalString,
  artifact: optionalString,
  kind: tolerant(z.enum(STOP_KINDS)),
  detail: z.string(),
});

const RunOutcomeStateSchema = z.looseObject({
  phase: nullableString,
  reason: nullableString,
  logPath: nullableString,
  resumable: z.boolean(),
  failKind: tolerant(z.enum(FAIL_KINDS)),
  failCause: tolerant(z.enum(FAIL_CAUSES)),
  at: optionalString,
  stop: tolerant(RunStopStateSchema),
  stopKind: tolerant(z.enum(OUTCOME_STOP_KINDS)),
});

const PhaseStatsSchema = z.looseObject({
  agents: z.number(),
  fixLoops: z.number(),
  tokens: TokenCountsSchema,
  provider: optionalString,
  profile: optionalString,
  costUsd: optionalNumber,
  usageStatus: tolerant(z.enum(USAGE_STATUSES)),
  costStatus: tolerant(z.enum(USAGE_STATUSES)),
  costUnknown: tolerant(z.literal(true)),
});

const ProfileTotalsSchema = z.looseObject({
  steps: z.number(),
  tokens: TokenCountsSchema,
  costUsd: optionalNumber,
});

const WarningSchema = z.looseObject({
  phase: z.string(),
  reason: z.string(),
});

/** One line of `runs.jsonl`. `runId` is the only identity the reader requires;
 * a line without one names no run and cannot be aggregated. Every other field
 * is tolerant: unreadable means absent, never "drop the line". */
export const HistoryEntrySchema = z.looseObject({
  schemaVersion: tolerant(z.literal(1)),
  runId: z.string().min(1),
  pipeline: optionalString,
  ticket: optionalNullableString,
  ticketDir: optionalNullableString,
  parentRunId: optionalNullableString,
  lot: optionalNullableString,
  lotTitle: optionalNullableString,
  sessionId: optionalNullableString,
  sessionProvider: optionalString,
  startedAt: optionalNullableString,
  endedAt: optionalNullableString,
  status: tolerant(z.enum(RUN_STATS_STATUSES)),
  outcome: tolerant(RunOutcomeStateSchema),
  failPhase: optionalNullableString,
  failReason: optionalNullableString,
  phases: tolerant(z.record(z.string(), PhaseStatsSchema)),
  totals: tolerant(TokenCountsSchema),
  usageStatus: tolerant(z.enum(USAGE_STATUSES)),
  costStatus: tolerant(z.enum(USAGE_STATUSES)),
  costUnknown: tolerant(z.literal(true)),
  models: tolerant(z.record(z.string(), TokenCountsSchema)),
  profiles: tolerant(z.record(z.string(), ProfileTotalsSchema)),
  commit: optionalNullableString,
  branch: optionalNullableString,
  fixEvents: tolerant(z.array(z.unknown())),
  sourceRunDir: optionalNullableString,
  warnings: tolerant(z.array(WarningSchema)),
  costUsd: optionalNumber,
});

/** One line of the former `runs.jsonl` as read back: every field is suspect,
 *  because a line may predate a schema addition. */
export type HistoryLine = Partial<RunStatsEntry> & { runId: string };

/** Every usable line of a `runs.jsonl` text, in file order. A malformed line,
 *  or one whose shape contradicts the schema, is skipped. */
export function parseHistoryLines(text: string): HistoryLine[] {
  const lines: HistoryLine[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A truncated write loses its own line, not the file.
      continue;
    }
    const result = HistoryEntrySchema.safeParse(parsed);
    if (result.success) lines.push(result.data);
  }
  return lines;
}

/** Human-readable reason a value is not a usable history line (not an object,
 * or no `runId`), or undefined when it is. A field that merely reads as absent
 * is not a reason: the line is usable. Not used by `parseHistoryLines`, which
 * stays silent by contract. */
export function diagnoseHistoryEntry(value: unknown): string | undefined {
  const result = HistoryEntrySchema.safeParse(value);
  return result.success ? undefined : z.prettifyError(result.error);
}

/* ------------------------------------------------------------------------- *
 * Compile-time proof that the schema and the interfaces describe the same data
 * (see `shared/lib/type-assertions.ts`).
 * ------------------------------------------------------------------------- */

type _OutputIsEntry = AssertAssignable<z.output<typeof HistoryEntrySchema>, HistoryLine>;
type _EntryIsInput = AssertAssignable<Plain<HistoryLine>, z.input<typeof HistoryEntrySchema>>;
type _Tokens = AssertAssignable<z.output<typeof TokenCountsSchema>, TokenCounts>;
type _Phase = AssertAssignable<z.output<typeof PhaseStatsSchema>, PhaseStats>;
type _Outcome = AssertAssignable<z.output<typeof RunOutcomeStateSchema>, RunOutcomeState>;
type _Stop = AssertAssignable<z.output<typeof RunStopStateSchema>, RunStopState>;
