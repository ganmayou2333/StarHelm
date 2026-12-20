import type { CheckConfig } from './config.js';
import { ErrorCode, fail } from './errors.js';
import type { SupervisedCheck } from './processes.js';

/** What the human sees at confirmation: formal checks, straight from local config. */
export interface FormalCheckView {
  id: string;
  title: string;
  commandLine: string;
  required: boolean;
  timeoutMs: number;
}

export interface HelmDraftRequest {
  taskId: string;
  goal: string;
  repo: {
    path: string;
    baseSha: string;
    branch: string;
    worktreePath: string;
  };
  workspace: {
    topLevelEntries: string[];
    trackedFileCount: number | null;
  };
  formalChecks: FormalCheckView[];
  limits: { draftTimeoutMs: number };
}

export interface HelmScope {
  /** Repository-relative globs/prefixes the task is allowed to modify. */
  allowedPaths: string[];
  /** Repository-relative globs/prefixes that must never be modified. */
  deniedPaths: string[];
}

export interface AcceptanceCriterion {
  id: string;
  description: string;
  evidenceHint?: string;
}

export interface HelmDraft {
  objective: string;
  scope: HelmScope;
  acceptanceCriteria: AcceptanceCriterion[];
  notes?: string;
  risk?: 'low' | 'medium' | 'high';
}

export interface CheckEvidenceView {
  id: string;
  title: string;
  commandLine: string;
  required: boolean;
  status: string;
  exitCode: number | null;
  timedOut: boolean;
  logPath: string | null;
  logSha256: string | null;
}

export interface EvidenceEnvelope {
  diffSha256: string;
  files: Array<{ status: string; path: string }>;
  shortStat: string;
  diffPath: string;
  /** The diff itself, bounded, because Helm runs read-only outside this data dir. */
  diffText: string;
  diffTruncated: boolean;
  capturedAt: string;
}

export interface HelmAcceptRequest {
  taskId: string;
  goal: string;
  repo: {
    path: string;
    baseSha: string;
    branch: string;
    worktreePath: string;
  };
  draft: HelmDraft;
  changes: EvidenceEnvelope;
  checks: CheckEvidenceView[];
  requiredCheckCount: number;
}

export interface CriterionAssessment {
  id: string;
  satisfied: boolean;
  note?: string;
}

export interface HelmAcceptance {
  approved: boolean;
  reasons: string[];
  /** The diff hash the acceptance actually reviewed. Must equal the final diff. */
  reviewedDiffSha256: string;
  criteria: CriterionAssessment[];
  notes?: string;
}

export interface HelmCallContext {
  signal: AbortSignal;
  timeoutMs: number;
  purpose: 'draft' | 'accept';
}

/**
 * Helm is called through three independent, read-only calls per task: draft,
 * then (after execution) acceptance. Implementations must not reuse a session
 * across those calls; each call returns `unknown` and the core validates it.
 */
export interface HelmAgent {
  readonly kind: string;
  draft(request: HelmDraftRequest, context: HelmCallContext): Promise<unknown>;
  accept(request: HelmAcceptRequest, context: HelmCallContext): Promise<unknown>;
}

export interface ExecutorContext {
  signal: AbortSignal;
  timeoutMs: number;
  logPath: string;
  /**
   * Registers a child process so cancellation and crash recovery can find it.
   * The returned function records the exit; call it when the child closes.
   */
  track(pid: number, role: string, command?: unknown, supervision?: SupervisedCheck): (exitCode: number | null) => void;
}

export interface ExecutorRequest {
  taskId: string;
  goal: string;
  worktreePath: string;
  baseSha: string;
  branch: string;
  scope: HelmScope;
  acceptanceCriteria: AcceptanceCriterion[];
  prompt: string;
}

export interface ExecutorResult {
  exitCode: number | null;
  startedAt: string;
  finishedAt: string;
  logPath?: string;
  summary?: string;
  /**
   * Self-reported test results. Recorded for the report only; StarHelm never
   * treats them as evidence, because only its own check runs count.
   */
  claimedChecks?: string[];
  error?: string;
}

/**
 * A write-capable execution agent. Real implementations must prove the Windows
 * isolation boundary before their first spawn; see PermissionGate.
 */
export interface ExecutionAgent {
  readonly kind: string;
  run(request: ExecutorRequest, context: ExecutorContext): Promise<ExecutorResult>;
}

export interface CheckRunContext {
  worktreePath: string;
  /** The only path the runner may return as completed log evidence. */
  logPath: string;
  signal: AbortSignal;
  taskId: string;
  /** A supervised launcher binds its live control channel and durable completion before it is armed. */
  track(pid: number, role: string, command?: unknown, supervision?: SupervisedCheck): (exitCode: number | null) => void;
}

export type CheckRunStatus = 'passed' | 'failed' | 'timed_out' | 'error' | 'cancelled';

export interface CheckRunResult {
  status: CheckRunStatus;
  exitCode: number | null;
  durationMs: number;
  /** Set only after the log at the requested path has been closed. */
  logPath?: string;
  error?: string;
}

export interface CheckExecutor {
  readonly kind: string;
  run(check: CheckConfig, context: CheckRunContext): Promise<CheckRunResult>;
}

// ---------------------------------------------------------------------------
// Structured output validation. Anything outside the documented shape is an
// invalid result, never a partially trusted one.
// ---------------------------------------------------------------------------

const ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_SCOPE_PATHS = 20;
const MAX_CRITERIA = 20;

export class ValidationProblem {
  readonly field: string;
  readonly message: string;
  constructor(field: string, message: string) {
    this.field = field;
    this.message = message;
  }
  toString(): string {
    return `${this.field}: ${this.message}`;
  }
}

function asObject(value: unknown, field: string, problems: ValidationProblem[]): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    problems.push(new ValidationProblem(field, 'must be an object'));
    return null;
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(input: Record<string, unknown>, allowed: string[], field: string, problems: ValidationProblem[]): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) problems.push(new ValidationProblem(`${field}.${key}`, 'is not an allowed field'));
  }
}

function requireNonEmptyString(
  value: unknown,
  field: string,
  max: number,
  problems: ValidationProblem[],
): string {
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push(new ValidationProblem(field, 'must be a non-empty string'));
    return '';
  }
  if (value.length > max) problems.push(new ValidationProblem(field, `must be at most ${max} characters`));
  return value.trim();
}

function optionalString(value: unknown, field: string, max: number, problems: ValidationProblem[]): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    problems.push(new ValidationProblem(field, 'must be a string'));
    return undefined;
  }
  if (value.length > max) problems.push(new ValidationProblem(field, `must be at most ${max} characters`));
  return value;
}

/** Repository-relative scope paths only; nothing may escape the worktree. */
export function validateScopePath(rawPath: string, field: string, problems: ValidationProblem[]): string {
  const value = rawPath.trim().replace(/\\/g, '/');
  if (value === '') {
    problems.push(new ValidationProblem(field, 'must not be empty'));
    return value;
  }
  if (value.length > 200) problems.push(new ValidationProblem(field, 'is too long'));
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    problems.push(new ValidationProblem(field, 'must be repository-relative'));
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment === '..' || segment === '' || segment === '.')) {
    problems.push(new ValidationProblem(field, 'must not contain empty, "." or ".." segments'));
  }
  if (value.includes('\0')) problems.push(new ValidationProblem(field, 'must not contain NUL'));
  return value;
}

export function validateDraft(raw: unknown): HelmDraft {
  const problems: ValidationProblem[] = [];
  const input = asObject(raw, 'draft', problems);
  if (!input) throw invalidDraft(problems);

  rejectUnknownKeys(
    input,
    ['objective', 'scope', 'acceptanceCriteria', 'notes', 'risk'],
    'draft',
    problems,
  );
  const objective = requireNonEmptyString(input.objective, 'draft.objective', 2000, problems);
  const notes = optionalString(input.notes, 'draft.notes', 4000, problems);

  let risk: HelmDraft['risk'];
  if (input.risk !== undefined) {
    if (input.risk === 'low' || input.risk === 'medium' || input.risk === 'high') risk = input.risk;
    else problems.push(new ValidationProblem('draft.risk', 'must be low, medium or high'));
  }

  const scopeInput = asObject(input.scope, 'draft.scope', problems);
  let allowedPaths: string[] = [];
  let deniedPaths: string[] = [];
  if (scopeInput) {
    rejectUnknownKeys(scopeInput, ['allowedPaths', 'deniedPaths'], 'draft.scope', problems);
    const allowedRaw = scopeInput.allowedPaths;
    if (!Array.isArray(allowedRaw) || allowedRaw.length === 0) {
      problems.push(new ValidationProblem('draft.scope.allowedPaths', 'must be a non-empty array'));
    } else {
      if (allowedRaw.length > MAX_SCOPE_PATHS) {
        problems.push(new ValidationProblem('draft.scope.allowedPaths', `supports at most ${MAX_SCOPE_PATHS} paths`));
      }
      allowedPaths = allowedRaw
        .filter((value): value is string => typeof value === 'string')
        .map((value, index) => validateScopePath(value, `draft.scope.allowedPaths[${index}]`, problems));
      if (allowedPaths.length !== allowedRaw.length) {
        problems.push(new ValidationProblem('draft.scope.allowedPaths', 'must contain only strings'));
      }
    }
    const deniedRaw = scopeInput.deniedPaths;
    if (deniedRaw !== undefined) {
      if (!Array.isArray(deniedRaw)) {
        problems.push(new ValidationProblem('draft.scope.deniedPaths', 'must be an array'));
      } else {
        if (deniedRaw.length > MAX_SCOPE_PATHS) {
          problems.push(new ValidationProblem('draft.scope.deniedPaths', `supports at most ${MAX_SCOPE_PATHS} paths`));
        }
        deniedPaths = deniedRaw
          .filter((value): value is string => typeof value === 'string')
          .map((value, index) => validateScopePath(value, `draft.scope.deniedPaths[${index}]`, problems));
        if (deniedPaths.length !== deniedRaw.length) {
          problems.push(new ValidationProblem('draft.scope.deniedPaths', 'must contain only strings'));
        }
      }
    }
  }

  const criteriaRaw = input.acceptanceCriteria;
  const acceptanceCriteria: AcceptanceCriterion[] = [];
  if (!Array.isArray(criteriaRaw) || criteriaRaw.length === 0) {
    problems.push(new ValidationProblem('draft.acceptanceCriteria', 'must be a non-empty array'));
  } else {
    if (criteriaRaw.length > MAX_CRITERIA) {
      problems.push(new ValidationProblem('draft.acceptanceCriteria', `supports at most ${MAX_CRITERIA} criteria`));
    }
    const seen = new Set<string>();
    criteriaRaw.forEach((item, index) => {
      const field = `draft.acceptanceCriteria[${index}]`;
      const criterion = asObject(item, field, problems);
      if (!criterion) return;
      rejectUnknownKeys(criterion, ['id', 'description', 'evidenceHint'], field, problems);
      const id = requireNonEmptyString(criterion.id, `${field}.id`, 40, problems);
      if (id && !ID_PATTERN.test(id)) {
        problems.push(new ValidationProblem(`${field}.id`, `must match ${ID_PATTERN}`));
      }
      if (id && seen.has(id)) problems.push(new ValidationProblem(`${field}.id`, 'must be unique'));
      seen.add(id);
      const description = requireNonEmptyString(criterion.description, `${field}.description`, 1000, problems);
      const evidenceHint = optionalString(criterion.evidenceHint, `${field}.evidenceHint`, 500, problems);
      acceptanceCriteria.push({
        id,
        description,
        ...(evidenceHint === undefined ? {} : { evidenceHint }),
      });
    });
  }

  if (problems.length > 0) throw invalidDraft(problems);
  return {
    objective,
    scope: { allowedPaths, deniedPaths },
    acceptanceCriteria,
    ...(notes === undefined ? {} : { notes }),
    ...(risk === undefined ? {} : { risk }),
  };
}

function invalidDraft(problems: ValidationProblem[]): Error {
  const issues = problems.map((problem) => problem.toString());
  return fail(
    ErrorCode.HelmInvalidDraft,
    `Helm returned a task brief that failed validation: ${issues.join('; ')}`,
    { issues },
  );
}

export function validateAcceptance(
  raw: unknown,
  expected: { criteriaIds: string[] },
): HelmAcceptance {
  const problems: ValidationProblem[] = [];
  const input = asObject(raw, 'acceptance', problems);
  if (!input) throw invalidAcceptance(problems);

  rejectUnknownKeys(input, ['approved', 'reasons', 'reviewedDiffSha256', 'criteria', 'notes'], 'acceptance', problems);

  if (typeof input.approved !== 'boolean') {
    problems.push(new ValidationProblem('acceptance.approved', 'must be a boolean'));
  }
  const reviewedDiffSha256 = requireNonEmptyString(
    input.reviewedDiffSha256,
    'acceptance.reviewedDiffSha256',
    128,
    problems,
  );
  if (reviewedDiffSha256 && !/^[0-9a-f]{64}$/.test(reviewedDiffSha256)) {
    problems.push(new ValidationProblem('acceptance.reviewedDiffSha256', 'must be a sha256 hex digest'));
  }

  const reasonsRaw = input.reasons;
  const reasons: string[] = [];
  if (!Array.isArray(reasonsRaw)) {
    problems.push(new ValidationProblem('acceptance.reasons', 'must be an array of strings'));
  } else {
    if (reasonsRaw.length > 20) problems.push(new ValidationProblem('acceptance.reasons', 'has too many entries'));
    for (const [index, reason] of reasonsRaw.entries()) {
      if (typeof reason !== 'string' || reason.trim() === '') {
        problems.push(new ValidationProblem(`acceptance.reasons[${index}]`, 'must be a non-empty string'));
      } else {
        reasons.push(reason.trim());
      }
    }
  }

  const criteriaRaw = input.criteria;
  const assessments: CriterionAssessment[] = [];
  if (!Array.isArray(criteriaRaw)) {
    problems.push(new ValidationProblem('acceptance.criteria', 'must be an array'));
  } else {
    const expectedIds = new Set(expected.criteriaIds);
    const seen = new Set<string>();
    criteriaRaw.forEach((item, index) => {
      const field = `acceptance.criteria[${index}]`;
      const assessment = asObject(item, field, problems);
      if (!assessment) return;
      rejectUnknownKeys(assessment, ['id', 'satisfied', 'note'], field, problems);
      const id = requireNonEmptyString(assessment.id, `${field}.id`, 40, problems);
      if (id && !expectedIds.has(id)) {
        problems.push(new ValidationProblem(`${field}.id`, 'does not match any acceptance criterion'));
      }
      if (id && seen.has(id)) problems.push(new ValidationProblem(`${field}.id`, 'is assessed more than once'));
      seen.add(id);
      if (typeof assessment.satisfied !== 'boolean') {
        problems.push(new ValidationProblem(`${field}.satisfied`, 'must be a boolean'));
      }
      const note = optionalString(assessment.note, `${field}.note`, 1000, problems);
      assessments.push({ id, satisfied: assessment.satisfied === true, ...(note === undefined ? {} : { note }) });
    });
    for (const id of expectedIds) {
      if (!seen.has(id)) {
        problems.push(new ValidationProblem('acceptance.criteria', `missing assessment for criterion "${id}"`));
      }
    }
  }

  const approved = input.approved === true;
  if (approved) {
    if (reasons.length === 0) problems.push(new ValidationProblem('acceptance.reasons', 'must explain an approval'));
    if (assessments.some((assessment) => !assessment.satisfied)) {
      problems.push(new ValidationProblem('acceptance.approved', 'cannot approve while a criterion is unsatisfied'));
    }
  }

  const notes = optionalString(input.notes, 'acceptance.notes', 4000, problems);
  if (problems.length > 0) throw invalidAcceptance(problems);

  return {
    approved,
    reasons,
    reviewedDiffSha256,
    criteria: assessments,
    ...(notes === undefined ? {} : { notes }),
  };
}

function invalidAcceptance(problems: ValidationProblem[]): Error {
  const issues = problems.map((problem) => problem.toString());
  return fail(
    ErrorCode.HelmInvalidAcceptance,
    `Helm returned an acceptance result that failed validation: ${issues.join('; ')}`,
    { issues },
  );
}

/** Does one repository-relative path fall inside the approved scope? */
export function pathInScope(filePath: string, scope: HelmScope): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const matches = (pattern: string): boolean => matchGlob(normalized, pattern);
  if (scope.deniedPaths.some(matches)) return false;
  return scope.allowedPaths.some(matches);
}

function matchGlob(filePath: string, rawPattern: string): boolean {
  const pattern = rawPattern.replace(/\\/g, '/').replace(/\/+$/, '');
  if (pattern === '') return false;
  const fileSegments = filePath.split('/');
  const patternSegments = pattern.split('/');
  const match = (fi: number, pi: number): boolean => {
    if (pi === patternSegments.length) return fi === fileSegments.length;
    const segment = patternSegments[pi];
    if (segment === '**') {
      if (match(fi, pi + 1)) return true;
      return fi < fileSegments.length && match(fi + 1, pi);
    }
    if (fi >= fileSegments.length) return false;
    if (!matchSegment(fileSegments[fi], segment)) return false;
    return match(fi + 1, pi + 1);
  };
  if (match(0, 0)) return true;
  // A bare directory in the scope allows everything below it.
  if (!pattern.includes('*') && filePath.startsWith(pattern + '/')) return true;
  return false;
}

function matchSegment(value: string, pattern: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return value === pattern;
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`).test(value);
}

export function scopeViolations(files: Array<{ path: string }>, scope: HelmScope): string[] {
  return files.filter((file) => !pathInScope(file.path, scope)).map((file) => file.path);
}

/** Prompt handed to the execution agent; scope and criteria are restated so the
 * agent cannot claim it was not told, though only the diff is trusted. */
export function buildExecutorPrompt(request: {
  goal: string;
  scope: HelmScope;
  acceptanceCriteria: AcceptanceCriterion[];
  baseSha: string;
  branch: string;
}): string {
  const lines = [
    'You are the StarHelm execution agent for one task.',
    '',
    'Goal:',
    request.goal,
    '',
    `Baseline commit: ${request.baseSha}`,
    `Branch: ${request.branch}`,
    '',
    'Allowed paths (changes outside these are rejected by StarHelm):',
    ...request.scope.allowedPaths.map((p) => `- ${p}`),
  ];
  if (request.scope.deniedPaths.length > 0) {
    lines.push('', 'Denied paths:', ...request.scope.deniedPaths.map((p) => `- ${p}`));
  }
  lines.push(
    '',
    'Acceptance criteria:',
    ...request.acceptanceCriteria.map((c) => `- [${c.id}] ${c.description}`),
    '',
    'Rules:',
    '- Modify files in this worktree only.',
    '- Do not commit, push, merge, rebase, or change the current branch.',
    '- Do not edit StarHelm configuration or reports; they live outside this repository.',
    '- Formal checks are run by StarHelm itself. Your own test output is not accepted as evidence.',
  );
  return lines.join('\n');
}
