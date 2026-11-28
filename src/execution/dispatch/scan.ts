//
// Scan strategy: deterministic, zero-token discovery followed by a sequential
// loop that always continues. A stopped run is escalated; a failed ticket is
// logged and the next ticket is processed.
//
// Discovery goes through `WorkItemGateway`: this strategy requests a logical queue
// and state without knowing how a tracker represents or queries them. Providers
// can therefore be replaced without changing this file.
//
// The loop itself lives in loop.ts; this file contains scan-specific behavior only.
//
// A scan is the only strategy that leaves a durable record
// (`execution/dispatch/file-scan-store.ts`, mirrored to SQLite via
// `SqliteScanStore`). Its writer lives in the `ScanSession`
// that `open` creates for each scan and the loop hands to every hook; the loop
// stays agnostic of what the session holds.

import type { Pipeline } from "../../definition/index.js";
import { type ScanRecord, type ScanStore, SqliteScanStore } from "../../run/index.js";
import { errorMessage } from "../../shared/lib/errors.js";
import { runSupervisedCommand } from "../../shared/process/process-runner.js";
import { log } from "../../shared/runtime/logging.js";
import { DispatchAbort } from "./abort.js";
import type { DispatchEnv, DispatchOutcome, DispatchStrategy } from "./dispatch-strategy.js";
import { FileScanStore } from "./file-scan-store.js";
import { ScanRecordWriter } from "./scan-record-writer.js";

/** Resolve the scan ticket limit. `--limit` takes precedence over the work-item
 * source; two undefined values mean unlimited. Invalid pipeline values are
 * ignored because they are configuration errors, not reasons to abort scanning.
 */
export function resolveScanLimit(cliLimit?: number, pipelineLimit?: number): number | undefined {
  for (const candidate of [cliLimit, pipelineLimit]) {
    if (candidate != null && Number.isInteger(candidate) && candidate >= 1) return candidate;
  }
  return undefined;
}

type ScanSource = NonNullable<Pipeline["work_item_source"]>;

/** What one scan carries from its validation to its end. */
export interface ScanSession {
  queue: ScanSource["queue"];
  limit: number | undefined;
  query: string | undefined;
  record: ScanRecordWriter;
}

/** Check that this scan can run, then prepare its durable record without writing
 *  it yet. Throws DispatchAbort before any tracker access when it cannot run. */
export function openScanSession(env: DispatchEnv): ScanSession {
  const source = env.def.work_item_source;
  const scan = source?.scan;
  if (!source || !scan) {
    log.error(`Scan unavailable: pipeline "${env.def.name}" declares no scannable work-item source.`);
    throw new DispatchAbort(1);
  }

  // Keep this check here rather than in the adapter: workItem.project is a
  // provider-neutral required setting and scan is the last point where the user
  // can act. A provider-specific refusal would not identify the file to edit, so
  // fail before the first network call.
  if (!env.ctx.config.workItem.project) {
    log.error("Scan unavailable: workItem.project not found (.lance-nuit/config.json or $JIRA_PREFIX in CLAUDE.md).");
    throw new DispatchAbort(1);
  }

  return sessionFor(env, source, scan);
}

/** Fan-out store used by default scans while JSON scan files (`night-vm`) and
 *  SQLite coexist. Each target is isolated so a mirror failure never blocks
 *  the primary file store and a file failure never prevents the mirror write. */
class CompositeScanStore implements ScanStore {
  private mirrorWarned = false;

  constructor(
    private readonly primary: ScanStore,
    private readonly mirror: ScanStore,
  ) {}

  write(record: ScanRecord): void {
    let primaryError: unknown;
    let primaryFailed = false;
    try {
      this.primary.write(record);
    } catch (error) {
      // Defer rethrowing until the mirror has had a chance to write so one
      // store failing never prevents the other from persisting the transition.
      primaryError = error;
      primaryFailed = true;
    }
    try {
      this.mirror.write(record);
    } catch (error) {
      // Best-effort mirror: SQLite telemetry must not block the primary JSON
      // scan record or abort the scan; report the failure once per session.
      if (!this.mirrorWarned) {
        this.mirrorWarned = true;
        log(`⚠ SQLite scan record mirror failed (the scan itself is unaffected): ${errorMessage(error).trim()}`);
      }
    }
    if (primaryFailed) throw primaryError;
  }
}

/** Build the default dual store (JSON file + SQLite mirror). If initializing
 *  the SQLite mirror fails, fall back to the file store alone so the scan
 *  still opens and writes its primary record. */
function defaultScanStore(projRoot: string): ScanStore {
  const primary = new FileScanStore({ projRoot });
  let mirror: ScanStore | null = null;
  try {
    mirror = new SqliteScanStore({ projRoot });
  } catch (error) {
    // Best-effort mirror: failing to open SQLite must not prevent a scan from
    // starting or writing its JSON record.
    log(`⚠ SQLite scan store could not be initialized (falling back to JSON record): ${errorMessage(error).trim()}`);
  }
  return mirror ? new CompositeScanStore(primary, mirror) : primary;
}

/** The file store lands in the project's `pipeline-history/`, the same cross-run
 *  directory as `runs.jsonl`, mirrored into SQLite; tests inject their own store
 *  through `env.scanStore`. */
function sessionFor(env: DispatchEnv, source: ScanSource, scan: NonNullable<ScanSource["scan"]>): ScanSession {
  // The queue is declared alongside the source step that materializes tickets.
  // env.def was loaded once during boot; do not load it again here.
  const queue = source.queue;
  // Resolved before discovery: the limit is a pure function of the CLI flag and
  // the source, and the record must carry it even if the tracker never answers.
  const limit = resolveScanLimit(env.limit, scan.limit);
  const store = env.scanStore ?? defaultScanStore(env.ctx.cwd);
  const record = new ScanRecordWriter(store, {
    pipeline: env.def.name,
    provider: env.ctx.workItem.provider,
    project: env.ctx.config.workItem.project,
    queue,
    limit: limit ?? null,
  });
  return { queue, limit, query: scan.query, record };
}

/** The branch every ticket of this scan starts from: an explicit --base-branch,
 *  otherwise the configured one. Children and the between-ticket checkout must
 *  agree on it, or later tickets build on a base the operator did not ask for. */
function scanBaseBranch(env: DispatchEnv): string {
  return env.ctx.baseBranch ?? env.ctx.config.baseBranch;
}

export const scanStrategy: DispatchStrategy<ScanSession> = {
  id: "scan",
  flag: "--scan",
  isActive: (args) => args.scan,
  desc: "Discover tickets in the tracker and process them sequentially (continue on failure).",
  ticketError: "--scan does not accept a ticket (it discovers tickets in the tracker).",

  open: openScanSession,

  async tickets(env: DispatchEnv, session: ScanSession): Promise<string[]> {
    const { queue, limit, query, record } = session;
    const gateway = env.ctx.workItem;
    // First write, before any network call: an interrupted discovery still
    // leaves a record, with `discovered: null`.
    record.begin();

    let all: string[];
    try {
      // Log engine-neutral terms rather than a provider-specific query or marker;
      // the next provider may use a different dialect.
      log(`\n🔎 Scan ${gateway.provider} — project ${env.ctx.config.workItem.project}, queue ${queue}, state todo`);
      // A pipeline-owned query is the one exception: it is provider-specific by
      // design, so show it as written — it is what the author must debug.
      if (query) log(`   query: ${query}`);
      all = await gateway.findCandidates({ queue, state: "todo", ...(query ? { query } : {}) });
    } catch (error) {
      // An unreachable tracker is not an empty scan. Treating it as empty would
      // report success with no tickets processed.
      const reason = errorMessage(error).trim();
      record.aborted("discovery", reason);
      log.error(`Scan aborted — ticket discovery failed: ${reason}`);
      throw new DispatchAbort(1);
    }

    // Apply the limit after discovery so the report can say how many tickets were
    // deferred; a silent query limit would look like there was nothing else to do.
    const tickets = limit == null ? all : all.slice(0, limit);
    record.discovered(all, tickets);
    if (tickets.length > 0) log(`📋 ${tickets.length} ticket(s): ${tickets.join(", ")}`);
    if (all.length > tickets.length) {
      const dropped = all.slice(tickets.length);
      log.warn(`Limit ${limit} reached — ${dropped.length} ticket(s) deferred: ${dropped.join(", ")}`);
      log(`  Re-run the scan to process them, or use --limit <n> to expand the limit.`);
    }
    if (tickets.length > 0) log("");
    return tickets;
  },

  onEmpty() {
    return { message: "ℹ No tickets to process.", code: 0 };
  },

  /** Give children the effective base branch, unless passthrough already carries
   *  an explicit --base-branch. */
  childArgs(env: DispatchEnv): string[] {
    return env.passthrough.includes("--base-branch") ? [] : ["--base-branch", scanBaseBranch(env)];
  },

  banner(ticket: string): string {
    return `\n────────── Ticket ${ticket} ──────────`;
  },

  skipMessage(ticket: string): string {
    return `  ✓ ${ticket} already complete — resuming: skipped.`;
  },

  /** Return to the effective base branch before the next ticket. A skipped ticket ran no
   * work, so checking out again could unnecessarily fail on a dirty tree. */
  async betweenTickets(
    _ticket: string,
    env: DispatchEnv,
    info: { skipped: boolean },
    session: ScanSession,
  ): Promise<boolean> {
    if (info.skipped) return true;
    const base = scanBaseBranch(env);
    const co = await runSupervisedCommand("git", ["checkout", base], {
      cwd: env.ctx.cwd,
      timeoutMs: 120_000,
    });
    if (co.status === 0) return true;
    log.warn(
      `git checkout ${base} failed (dirty tree?) — subsequent tickets would start from an inconsistent state; stopping scan.`,
    );
    log(`${co.stdout}${co.stderr}`.trim());
    // The loop only learns that the hook refused; keep the reason for `onHalted`.
    session.record.noteHaltDetail(`git checkout ${base} failed: ${`${co.stdout}${co.stderr}`.trim()}`);
    return false;
  },

  onTicketStarted(ticket: string, _env: DispatchEnv, session: ScanSession): void {
    session.record.ticketStarted(ticket);
  },

  onTicketFinished(outcome: DispatchOutcome, _env: DispatchEnv, session: ScanSession): void {
    session.record.ticketFinished(outcome.ticket, outcome.outcome, outcome.runId ?? null);
  },

  onHalted(reason: string, _env: DispatchEnv, session: ScanSession): void {
    session.record.haltedBetweenTickets(reason);
  },

  report(outcomes: DispatchOutcome[], tickets: string[], env: DispatchEnv): void {
    const of = (kind: DispatchOutcome["outcome"]): DispatchOutcome[] => outcomes.filter((o) => o.outcome === kind);
    const line = (label: string, list: DispatchOutcome[]): string =>
      `${label} : ${list.length}${list.length ? ` → ${list.map((o) => o.ticket).join(", ")}` : ""}`;

    log(`\n──────────── Scan ${env.def.name} complete ────────────`);
    log(`Scanned tickets: ${tickets.length}`);
    log(line("Fixed    ", of("fixed")));
    log(line("Escalated", of("escalated")));
    // Only a scan given --until has such tickets; elsewhere the line is noise.
    if (of("until").length > 0) log(line("Until    ", of("until")));
    log(line("Failed   ", of("failed")));
  },

  /** An empty queue is a COMPLETE scan too: left open, every idle night would
   *  read as a scan interrupted mid-flight. */
  finish(session: ScanSession): void {
    session.record.finished();
  },
};
