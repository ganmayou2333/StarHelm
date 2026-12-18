/**
 * Typed errors for StarHelm. Every refusal or failure the core reports uses one
 * of these codes so callers (and the later CLI) can react without string
 * matching, and tests can assert the exact reason a task was not advanced.
 */
export const ErrorCode = {
  InvalidInput: 'INVALID_INPUT',
  ConfigInvalid: 'CONFIG_INVALID',

  // The v1 hub host answers only to a local caller with a valid bearer token.
  HubUnauthorized: 'HUB_UNAUTHORIZED',
  HubForbidden: 'HUB_FORBIDDEN',
  HubNotFound: 'HUB_NOT_FOUND',
  HubMethodNotAllowed: 'HUB_METHOD_NOT_ALLOWED',
  HubAlreadyRunning: 'HUB_ALREADY_RUNNING',
  HubStaticUnavailable: 'HUB_STATIC_UNAVAILABLE',
  HubTokenProtectionFailed: 'HUB_TOKEN_PROTECTION_FAILED',

  // The v1 ACP client talks to an untrusted agent process over stdio.
  AcpTimeout: 'ACP_TIMEOUT',
  AcpProtocol: 'ACP_PROTOCOL',
  AcpRemote: 'ACP_REMOTE_ERROR',
  AcpMethodNotFound: 'ACP_METHOD_NOT_FOUND',
  AcpTransport: 'ACP_TRANSPORT',

  // The v1 adapters reach a harness through a bridge and probe what it can do.
  AdapterLaunchFailed: 'ADAPTER_LAUNCH_FAILED',
  AdapterAuthRequired: 'ADAPTER_AUTH_REQUIRED',

  RepoNotFound: 'REPO_NOT_FOUND',
  RepoNotGit: 'REPO_NOT_GIT',
  RepoDirty: 'REPO_DIRTY',
  RepoNoCommit: 'REPO_NO_COMMIT',
  RepoBare: 'REPO_BARE',
  PathInsideRepo: 'PATH_INSIDE_REPO',

  WorktreeCreateFailed: 'WORKTREE_CREATE_FAILED',
  WorktreeDirty: 'WORKTREE_DIRTY',
  WorktreeMissing: 'WORKTREE_MISSING',
  WorktreeRemoveFailed: 'WORKTREE_REMOVE_FAILED',

  TaskBusy: 'TASK_BUSY',
  LockUncertain: 'LOCK_UNCERTAIN',
  TaskNotFound: 'TASK_NOT_FOUND',
  TaskWrongState: 'TASK_WRONG_STATE',
  ApprovalRequired: 'APPROVAL_REQUIRED',
  ApprovalMismatch: 'APPROVAL_MISMATCH',
  ActiveTaskExists: 'ACTIVE_TASK_EXISTS',

  PermissionUnverified: 'PERMISSION_UNVERIFIED',
  ProcessUnconfirmed: 'PROCESS_UNCONFIRMED',

  HelmInvalidDraft: 'HELM_INVALID_DRAFT',
  HelmInvalidAcceptance: 'HELM_INVALID_ACCEPTANCE',
  HelmRejected: 'HELM_REJECTED',
  HelmCallFailed: 'HELM_CALL_FAILED',

  ExecutorFailed: 'EXECUTOR_FAILED',
  CheckEvidenceMissing: 'CHECK_EVIDENCE_MISSING',
  CheckFailed: 'CHECK_FAILED',
  NoRequiredChecks: 'NO_REQUIRED_CHECKS',
  EvidenceDrift: 'EVIDENCE_DRIFT',
  ScopeViolation: 'SCOPE_VIOLATION',
  HistoryMutated: 'HISTORY_MUTATED',
  BaselineDirty: 'BASELINE_DIRTY',

  Cancelled: 'CANCELLED',
  Interrupted: 'INTERRUPTED',
  Internal: 'INTERNAL',
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

export class StarHelmError extends Error {
  readonly code: ErrorCodeValue;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCodeValue, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'StarHelmError';
    this.code = code;
    this.details = details;
  }
}

export function isStarHelmError(value: unknown): value is StarHelmError {
  return value instanceof StarHelmError;
}

export function fail(
  code: ErrorCodeValue,
  message: string,
  details: Record<string, unknown> = {},
): never {
  throw new StarHelmError(code, message, details);
}

export function isAbortError(value: unknown): boolean {
  return (
    value instanceof Error &&
    (value.name === 'AbortError' || value.name === 'TimeoutError')
  );
}

export function messageOf(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
