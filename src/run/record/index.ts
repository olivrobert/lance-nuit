//
// Entry of the run record: a run's snapshot, journal, lock and closure (rows of
// the runs database), its attempt logs and feed (files), the transitions that
// change them, and the cost ledger and budget kept inside the run. Code outside
// this folder imports this file only (`module-run-record-entry-only` in
// `.dependency-cruiser.cjs`); the other files are internals.
//
// Outside this folder a run is a `RunView` (`run/run.ts`), read-only at every
// depth: the operations below take it back and alone write the run, its journal
// and its snapshot. The mutable run is internal (`run.ts`).
//
// The groups below say what each part of the surface is for. The entry exports
// only what code outside the folder calls.

// Attempts and their logs, and the cost ledger and budget a run is held to: an
// attempt is opened and settled here, the ledger an execution spends against is
// opened here, and every site about to spend asks the one cost gate.
export {
  type AttemptResult,
  type CostWarning,
  type OpenedAttempt,
  openAttempt,
  settleAttempt,
} from "./attempt-lifecycle.js";
export { childCostCeiling, isBudgetExceeded, type RunBudget, strictCostAccountingFor } from "./budget.js";
// Composed child calls: the state of an orchestration node and the transitions
// of a child run's reference.
export {
  bindChildRunDir,
  commitChildCall,
  completedSuccessfully,
  declareChild,
  failChildLaunch,
  freezeOrchestrationItems,
  isChildSettled,
  openOrchestration,
  recordChildStarted,
  settleChild,
  skipChild,
} from "./child-transitions.js";
// Human closure of a run, which `lancenuit close` and the dashboard read.
export { type ClosableRun, closeRun, isClosureCurrent, type RunClosure, reopenRun } from "./closure.js";
export {
  chargeChildReconciliation,
  expectAllowances,
  figuresSpend,
  openRunLedger,
  type RunSpend,
  releaseAllowance,
  reserveAllowance,
  runProvesUnpricedSpend,
  runSpend,
  runUsage,
  type Spend,
} from "./cost-accounting.js";
// What a run, a step or an attempt spent, as every reader prints it: the console
// report, the history, the dashboard and the statistics read the same figures.
export { measuredTokens } from "./cost-figures.js";
export { costGate, inheritChildBudgetStop, ledgerStops } from "./cost-stop-events.js";
// Run locations, selection and the run lock. The layout of `runs/` and the
// `latest` selection are known only below: a reader asks for a run by what it
// wants, never by a path it builds.
export { type RunJournalReport, readRunJournal, relativeRunPath } from "./run-journal.js";
export { type RunMetrics, runMetrics } from "./run-metrics.js";
// The snapshot parser the import of the former run files and of runs bundles judges each state with.
export { diagnoseRunSnapshotText, type RunSnapshotDiagnostic, readRunSnapshotDiagnostic } from "./run-snapshot.js";
// Opening a run: its directory selected, its snapshot restored with the journal
// or a new run created, and every write that does, under the definition and
// selection the caller's policy gives. The stores also serve as ports: the
// statistics of the run a process just executed read its journal through one,
// `--inspect` lists snapshots through the other before reading each with
// `readListedRun`, and a composed child is booted with its own.
export {
  forkRun,
  type InvocationSelection,
  type OpenedRun,
  openRun,
  type RunScope,
  type StrictSnapshotRead,
} from "./run-opening.js";
// What a run or a step still owes, read from its steps.
export {
  forkPending,
  isPersistedRunComplete,
  isSettledStatus,
  lastPassInterrupted,
  owesWork,
  remainingWork,
  replayedAfterInterruption,
} from "./run-predicates.js";
// Reading a run: the snapshot reconciled with its journal and the status a
// reader shows, the attempts and events only the journal holds, and the journal
// health `--inspect` reports.
export {
  hasWorkItemRuns,
  lastFeedEvent,
  listWorkItemLatestRuns,
  listRecordedRuns,
  listWorkItemRootRuns,
  type RecordedRun,
  type RunHistory,
  type RunRead,
  readChildRun,
  readLatestRun,
  readListedRun,
  readRun,
  readRunHistory,
} from "./run-read.js";
export { type JournalPause, runPausesOf } from "./run-pauses.js";
export {
  discardedResumeNotice,
  type ExplicitRunSelection,
  type ForkSource,
  selectExplicitRun,
  selectForkSource,
} from "./run-selection.js";
// Meaning of a run status: the status a reader shows, what that status says, and
// the one precedence that picks a run's status, report headline and exit code.
export {
  awaitsHuman,
  effectiveStatus,
  effectiveStepStatus,
  hasVerdict,
  isCompleted,
  isFailure,
  isFinishedStatus,
  isHalted,
  isResumableStatus,
  type RunEndingKind,
  runEnding,
  VERDICT_STATUSES,
} from "./run-status.js";
export {
  attemptCommandPath,
  findStepLog,
  latestAttemptLog,
  logicalAttemptLogPath,
  matchesStepSelector,
  stepLogDir,
} from "./run-timeline.js";
// Run and step transitions during execution.
export {
  abortRun,
  absorbStepFailure,
  clearLiveCost,
  finalizeRun,
  type RunOutcome,
  recordStepVerdict,
  reportLiveCost,
  stopRun,
  updateStep,
} from "./run-transitions.js";
export { recordedVerdict } from "./run-verdict.js";
// The named writes of a step's bookkeeping during execution, and of the human
// decision an invocation journals: each writes its field or its journal event,
// and saves the run when the snapshot carries what it changed.
export {
  bindSession,
  consumeRetry,
  type RetryQuota,
  recordDecision,
  recordSkip,
  recordStale,
  recordUnavailableSource,
  refundRetry,
} from "./step-bookkeeping.js";
export { runFeedFilePath } from "./stores/file-run-event-store.js";
export { FileRunLogStore } from "./stores/file-run-log-store.js";
export {
  createRunStateStore,
  latestRunHolder,
  type RunsLocation,
  recordOriginOf,
  runsLocationOf,
  wouldResumeLatest,
} from "./stores/run-storage.js";
