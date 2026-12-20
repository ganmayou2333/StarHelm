/**
 * StarHelm backend entry point.
 *
 * The core owns the task state machine, SQLite persistence, git worktrees,
 * evidence collection, recovery and cleanup. It deliberately contains no CLI,
 * no HTTP server and no progress rendering: a later CLI subscribes to `on()`
 * events and calls these methods.
 */
export { StarHelm } from './core.js';
export type {
  CleanupResult,
  HistoryEntry,
  PlanSnapshot,
  ProcessBarrier,
  RecoveryResult,
  StarHelmEvent,
  StarHelmOptions,
  TaskSnapshot,
} from './core.js';
export type { TaskReviewView, ReviewCheckView } from './review.js';
export type { RunGraph, RunGraphNode, RunGraphNodeKind, RunGraphEvidence } from './rungraph.js';
export { exampleOrganization, normalizeOrganization, ORG_ROLE_KINDS } from './org.js';
export type { Organization, OrgGroup, OrgRole, OrgRoleKind } from './org.js';
export type {
  AcceptanceCriterion,
  CheckEvidenceView,
  CheckExecutor,
  CheckRunContext,
  CheckRunResult,
  CheckRunStatus,
  CriterionAssessment,
  EvidenceEnvelope,
  ExecutionAgent,
  ExecutorContext,
  ExecutorRequest,
  ExecutorResult,
  FormalCheckView,
  HelmAcceptance,
  HelmAcceptRequest,
  HelmAgent,
  HelmCallContext,
  HelmDraft,
  HelmDraftRequest,
  HelmScope,
} from './agents.js';
export {
  buildExecutorPrompt,
  pathInScope,
  scopeViolations,
  validateAcceptance,
  validateDraft,
  validateScopePath,
} from './agents.js';
export {
  checkSnapshot,
  commandLineOf,
  isPathInside,
  loadConfigFile,
  normalizeConfig,
} from './config.js';
export type { CheckConfig, LimitsConfig, RawIsolationAttestation, StarHelmConfig } from './config.js';
export {
  buildClaudeCodeArgs,
  buildClaudeCodeSettings,
  CLAUDE_CODE_CHANNEL_ENV_ALLOWLIST,
  ClaudeCodeExecutor,
  ClaudeCodeHelm,
  extractClaudeStructuredAnswer,
  readClaudeChannelEnv,
  redactClaudeOutput,
} from './claude-code.js';
export type {
  ClaudeCodeCliOptions,
  ClaudeCodeMode,
  ClaudeCodePermissionSettings,
} from './claude-code.js';
export { ErrorCode, StarHelmError, isStarHelmError } from './errors.js';
export type { ErrorCodeValue } from './errors.js';
export { isTerminal, TERMINAL_STATUSES, TRANSITIONS } from './state.js';
export type { TaskStatus } from './state.js';
export { LocalCheckExecutor } from './checks.js';
export {
  ALLOWED_ISOLATION_MECHANISMS,
  PermissionGate,
  PURPOSE_LABEL,
} from './permissions.js';
export type {
  AttestationInspection,
  EnforcementInspection,
  IsolationStatus,
  PurposeIsolationStatus,
  SpawnPurpose,
} from './permissions.js';
export {
  LAUNCH_PATH_STATUS,
  describeLaunchPath,
  isIsolationEnforcement,
} from './isolation.js';
export type {
  EnforcedSpawn,
  EnforcedSpawnOptions,
  IsolationEnforcement,
  IsolationMechanism,
  LaunchPathStatus,
} from './isolation.js';
export { NodeProcessControl, ProcessRegistry } from './processes.js';
export type { ProcessControl } from './processes.js';
export {
  buildCodexArgs,
  CodexCliExecutor,
  CodexCliHelm,
} from './codex.js';
export type { CodexCliOptions, CodexMode } from './codex.js';

// Deterministic test doubles. Exported so the CLI can run an end-to-end demo
// without Codex; they are clearly not isolation and never claim to be.
export {
  defaultAcceptance,
  defaultDraft,
  FakeCheckExecutor,
  FakeExecutor,
  FakeHelm,
  sleep,
  writeWorktreeFile,
} from './testing/fakes.js';
export type {
  AcceptHandler,
  DraftHandler,
  FakeCheckBehavior,
  FakeExecutorOptions,
} from './testing/fakes.js';
