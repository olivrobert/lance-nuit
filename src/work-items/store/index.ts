//
// Entry of the work-item store: what the runner keeps next to a ticket, outside
// any run — the artifacts, the human decisions bound to them, and the freshness
// lock that says whether a step's outputs still answer to its inputs. Code outside this
// folder imports this file only (`module-work-item-store-entry-only` in
// `.dependency-cruiser.cjs`); the other files are internals.

// The freshness lock.
export {
  clearStamp,
  commitPass,
  describeStale,
  type Fingerprint,
  type Freshness,
  type IgnoredAdvance,
  readInputs,
  readLock,
  readSource,
  restampOutputs,
  sourceKey,
  stampKey,
  type StaleReason,
  type StepStamp,
  stepFreshness,
  type UnavailableSource,
} from "./step-lock.js";

// Layout: where a work item keeps artifacts, decisions and the lock.
export { artifactKey, isReservedArtifactName, isValidSubjectToken, workItemLayout } from "./layout.js";

// Decisions and approvals.
export {
  type ApprovalDecision,
  decisionActor,
  decisionMatchesArtifact,
  gateDecisionStatus,
  MAX_REJECTION_REASON,
  pendingRejection,
  type RecordedApproval,
  readDecision,
  readDecisionIn,
  recordApproval,
  recordRejection,
  rejectionStatus,
} from "./decisions.js";

// Artifact store.
export { FileWorkItemArtifactStore } from "./file-work-item-artifact-store.js";
