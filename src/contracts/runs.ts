// What `lancenuit runs --json` prints: the runs of the runs database, for an
// application that finds the runs it launched by the origin it gave them
// (`LANCENUIT_ORIGIN`) and must not read the database itself.
//
// Within version 1 a field may be added, never removed, renamed or retyped, and
// an enumeration may gain a value: a reader ignores the fields it does not know
// and treats an unknown value as "other". Anything else is version 2.
//
// The step detail stays in `snapshot`, the run snapshot as the runner records
// it, versioned by its own `schemaVersion`: this contract does not freeze a
// second model of the steps. A new snapshot schema version is a new version of
// this list too. The snapshot is the record, not a reading: a step still
// `running` in an `interrupted` run runs nowhere and reads as `aborted`.

export const RUN_LIST_SCHEMA_VERSION = 1;

/** The status a later `lancenuit run` would judge: a snapshot without a verdict
 *  that no live process holds is `ABORTED`, never `RUNNING`. */
export type ListedRunStatus = "RUNNING" | "PASS" | "FAIL" | "STOPPED" | "ABORTED" | "SUPERSEDED";

/** A wait for a human, from the run's journal: from the last entry before a
 *  resume to that resume. */
export interface ListedRunPause {
  stoppedAt: string;
  /** Absent while the run still waits. */
  resumedAt?: string;
  /** Why the run stopped. Free text from the pipeline: escape it. */
  reason?: string;
  /** The human decision the resume carried. */
  decision?: "approved" | "rejected";
}

/** The run snapshot, schema version 2 (`guide/persistence.md`), whole: steps,
 *  attempts, usage, children, outcome. */
export interface ListedRunSnapshot {
  readonly schemaVersion?: 2;
}

export interface ListedRun {
  runId: string;
  /** Canonical root of the project the run belongs to. */
  projectRoot: string;
  ticket?: string;
  pipeline: string;
  /** Set on a run a composed node launched. */
  parentRunId?: string;
  /** Who last started or resumed the run (`LANCENUIT_ORIGIN`). */
  origin?: string;
  effectiveStatus: ListedRunStatus;
  /** No verdict and no live process holds the run: its runner died, and
   *  `effectiveStatus` is `ABORTED`. */
  interrupted: boolean;
  /** A live process, or the one running its parent, holds the run now. */
  held: boolean;
  /** Directory of the run's logs: `feed.jsonl` and
   *  `steps/<step>/attempt-<NNN>/output.log`. */
  logDir?: string;
  /** Directory of the run's work item: `artifacts/` lives there. Absent for a
   *  run without a ticket. */
  ticketDir?: string;
  createdAt?: string;
  updatedAt?: string;
  pauses: ListedRunPause[];
  snapshot: ListedRunSnapshot;
}

export interface RunList {
  schemaVersion: typeof RUN_LIST_SCHEMA_VERSION;
  generatedAt: string;
  /** Most recently updated first. */
  runs: ListedRun[];
}
