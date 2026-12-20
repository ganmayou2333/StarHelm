import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildExecutorPrompt,
  scopeViolations,
  validateAcceptance,
  validateDraft,
  type AcceptanceCriterion,
  type CheckExecutor,
  type CriterionAssessment,
  type ExecutorResult,
  type ExecutionAgent,
  type HelmAcceptRequest,
  type HelmAgent,
  type HelmDraft,
  type HelmScope,
} from './agents.js';
import { LocalCheckExecutor } from './checks.js';
import { ClaudeCodeExecutor, ClaudeCodeHelm, type ClaudeCodeCliOptions } from './claude-code.js';
import { readLaunchEvidence, loadWindowsLauncherEnforcement, type LaunchEvidence } from './windows-launcher.js';
import {
  checkSnapshot,
  commandLineOf,
  loadConfigFile,
  normalizeConfig,
  type CheckConfig,
  type StarHelmConfig,
} from './config.js';
import { Store, type CheckRunRow, type TaskRow } from './db.js';
import {
  ErrorCode,
  StarHelmError,
  fail,
  isStarHelmError,
  messageOf,
  type ErrorCodeValue,
} from './errors.js';
import {
  assertEntryWorkspaceClean,
  assertRepository,
  branchAheadCount,
  collectChangeSet,
  createTaskWorktree,
  computeDiffSha,
  deleteBranch,
  removeTaskWorktree,
  statusEntries,
  type StatusEntry,
} from './git.js';
import { hashJson, newInstanceId, newTaskId, sha256FileOrNull, sha256Hex } from './ids.js';
import type { IsolationEnforcement } from './isolation.js';
import { InstanceLock, type LockHolder } from './lock.js';
import { PermissionGate, type IsolationStatus } from './permissions.js';
import { NodeProcessControl, ProcessRegistry, type ProcessControl, type SupervisedCheck } from './processes.js';
import { renderReportMarkdown, type ReportModel, type ReportPlan } from './report.js';
import { buildReviewView, type TaskReviewView } from './review.js';
import { readRunGraph, type RunGraph } from './rungraph.js';
import { OrgStore, exampleOrganization, normalizeOrganization, type Organization } from './org.js';
import {
  ACTIVE_STATUSES,
  RUNNING_STATUSES,
  assertTransition,
  isTerminal,
  type TaskStatus,
} from './state.js';

export interface StarHelmOptions {
  /** Parsed local config object, or a path to a JSON config outside the repo. */
  config?: unknown;
  configPath?: string;
  helm?: HelmAgent;
  executor?: ExecutionAgent;
  /**
   * Controlled Claude Code agents (Issue #118). When given, both Helm
   * (draft/accept, purpose claude-code-readonly) and the write executor
   * (purpose claude-code-write) run through the verified Windows launcher.
   * Provide either this or helm/executor, not both.
   */
  claudeCode?: ClaudeCodeCliOptions;
  /** Defaults to the local-process runner, which refuses until isolation is attested. */
  checkExecutor?: CheckExecutor;
  /**
   * Extension seam for a measured enforcing launcher. This build ships no way
   * to construct one, so real Codex and formal checks stay refused even when a
   * complete attestation file is configured.
   */
  isolationEnforcement?: IsolationEnforcement;
  processControl?: ProcessControl;
  now?: () => Date;
  instanceId?: string;
  isPidAlive?: (pid: number) => boolean;
  onEvent?: (event: StarHelmEvent) => void;
  /** Trusted launcher audit directories whose durable exit receipts are checked on recovery. */
  launchReceiptDirs?: string[];
}

export interface StarHelmEvent {
  type: string;
  taskId: string | null;
  at: string;
  payload?: unknown;
}

export interface PlanSnapshot {
  planHash: string;
  objective: string;
  scope: HelmScope;
  acceptanceCriteria: import('./agents.js').AcceptanceCriterion[];
  notes?: string;
  risk?: string;
  checks: Array<CheckConfig & { commandLine: string }>;
}

export interface TaskSnapshot {
  id: string;
  goal: string;
  status: TaskStatus;
  outcome: string | null;
  failure: { code: string; reason: string } | null;
  repoPath: string;
  baseSha: string;
  branch: string;
  worktreePath: string;
  artifactsDir: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  attempt: number;
  planHash: string | null;
  plan: PlanSnapshot | null;
  approval: { approvedBy: string; at: string; planHash: string } | null;
  rejection: { rejectedBy: string; reason: string; at: string } | null;
  checks: Array<CheckConfig & { commandLine: string; latestRun: CheckRunRow | null }>;
  evidence: Array<{
    stage: string;
    diffSha256: string | null;
    files: StatusEntry[];
    shortStat: string;
    capturedAt: string;
    clean: boolean;
  }>;
  executor: (ExecutorResult & { kind: string }) | null;
  acceptance: {
    approved: boolean;
    reasons: string[];
    reviewedDiffSha256: string;
    criteria: CriterionAssessment[];
    notes?: string;
  } | null;
  artifacts: Array<{ kind: string; path: string; sha256: string | null; bytes: number | null }>;
  reports: { json: string | null; markdown: string | null };
  worktreeExists: boolean;
  permissions: IsolationStatus;
}

export interface HistoryEntry {
  task: TaskSnapshot;
  reports: { json: string | null; markdown: string | null };
}

export interface ProcessBarrier {
  taskId: string;
  reason: string;
  pids: number[];
  at: string;
}

export interface RecoveryResult {
  status: 'ok' | 'busy';
  holder?: LockHolder | null;
  recovered: Array<{ taskId: string; previousStatus: TaskStatus; uncertainPids: number[] }>;
  barrier: ProcessBarrier | null;
}

export interface CleanupResult {
  taskId: string;
  worktreeRemoved: boolean;
  worktreePath: string;
  branch: string;
  branchKept: boolean;
  branchCommitsAhead: number | null;
  reports: Array<{ kind: string; path: string; sha256: string | null }>;
}

interface ActiveRun {
  controller: AbortController;
  cancelReason: string | null;
  done: Promise<void>;
  finish: () => void;
}

interface ChangeEvidence {
  diffSha: string;
  files: StatusEntry[];
  shortStat: string;
  diffPath: string;
  patch: string;
  headSha: string;
  capturedAt: string;
}

interface ExecutorRecord extends ExecutorResult {
  kind: string;
}

const BARRIER_KEY = 'process_barrier';
const ACTIVE_TASK_KEY = 'active_task_id';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Fingerprints the complete change set, including new files. */
function truncate(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

function cancelledError(reason: string): StarHelmError {
  return new StarHelmError(ErrorCode.Cancelled, reason, { reason });
}

function rejectOnAbort(signal: AbortSignal, error: Error): { promise: Promise<never>; dispose: () => void } {
  let listener: (() => void) | null = null;
  const promise = new Promise<never>((_, reject) => {
    listener = () => reject(error);
    signal.addEventListener('abort', listener, { once: true });
  });
  return {
    promise,
    dispose: () => {
      if (listener) signal.removeEventListener('abort', listener);
    },
  };
}

/**
 * StarHelm core. One instance data directory holds at most one active task;
 * reads never take the lock so history stays available while a task runs.
 *
 * Not wired here on purpose: rendering progress, reading stdin, and the CLI.
 * Events are emitted from the core; a later CLI decides how to display them.
 */
export class StarHelm {
  readonly config: Readonly<StarHelmConfig>;
  private readonly helm: HelmAgent;
  private readonly executor: ExecutionAgent;
  private readonly checkExecutor: import('./agents.js').CheckExecutor;
  private readonly store: Store;
  private readonly lock: InstanceLock;
  private readonly gate: PermissionGate;
  private readonly processes: ProcessRegistry;
  private readonly control: ProcessControl;
  private readonly now: () => Date;
  private readonly listeners = new Set<(event: StarHelmEvent) => void>();
  private readonly runs = new Map<string, ActiveRun>();
  private readonly instanceId: string;
  private readonly onEvent: ((event: StarHelmEvent) => void) | undefined;
  private readonly launchReceiptDirs: string[];
  private readonly orgStore: OrgStore;
  private lockDepth = 0;
  private closed = false;

  private constructor(options: {
    config: StarHelmConfig;
    helm: HelmAgent;
    executor: ExecutionAgent;
    checkExecutor: import('./agents.js').CheckExecutor;
    store: Store;
    lock: InstanceLock;
    control: ProcessControl;
    gate: PermissionGate;
    now: () => Date;
    instanceId: string;
    onEvent?: (event: StarHelmEvent) => void;
    launchReceiptDirs: string[];
  }) {
    this.config = options.config;
    this.helm = options.helm;
    this.executor = options.executor;
    this.checkExecutor = options.checkExecutor;
    this.store = options.store;
    this.lock = options.lock;
    this.control = options.control;
    this.now = options.now;
    this.instanceId = options.instanceId;
    this.onEvent = options.onEvent;
    this.gate = options.gate;
    this.launchReceiptDirs = options.launchReceiptDirs;
    this.orgStore = new OrgStore(options.config.dataDir);
    this.processes = new ProcessRegistry(options.store, options.control, options.now);
  }

  static async open(options: StarHelmOptions): Promise<StarHelm> {
    if (!options || typeof options !== 'object') {
      fail(ErrorCode.InvalidInput, 'StarHelm.open requires an options object');
    }
    let config: StarHelmConfig;
    if (options.configPath) {
      config = await loadConfigFile(options.configPath);
    } else if (options.config !== undefined) {
      config = normalizeConfig(options.config);
    } else {
      fail(ErrorCode.ConfigInvalid, 'StarHelm.open requires config or configPath');
    }
    const useClaudeCode = options.claudeCode !== undefined;
    if (useClaudeCode) {
      if (options.helm || options.executor) {
        fail(ErrorCode.InvalidInput, 'provide either helm/executor or claudeCode, not both');
      }
      if (typeof options.claudeCode?.executable !== 'string' || !path.isAbsolute(options.claudeCode.executable)) {
        fail(ErrorCode.InvalidInput, 'claudeCode.executable must be an absolute path');
      }
      if (!config.claudeCodeReadonlyLaunchPath || !config.claudeCodeWriteLaunchPath) {
        fail(ErrorCode.PermissionUnverified, 'controlled Claude Code requires config.claudeCodeReadonlyLaunchPath and config.claudeCodeWriteLaunchPath');
      }
    } else {
      if (!options.helm || typeof options.helm.draft !== 'function' || typeof options.helm.accept !== 'function') {
        fail(ErrorCode.InvalidInput, 'a Helm agent implementing draft() and accept() is required');
      }
      if (!options.executor || typeof options.executor.run !== 'function') {
        fail(ErrorCode.InvalidInput, 'an execution agent implementing run() is required');
      }
    }

    mkdirSync(config.dataDir, { recursive: true });
    mkdirSync(path.join(config.dataDir, 'tasks'), { recursive: true });
    mkdirSync(config.worktreesDir, { recursive: true });

    const store = new Store(path.join(config.dataDir, 'starhelm.db'));
    const now = options.now ?? (() => new Date());
    const control = options.processControl ?? new NodeProcessControl();
    const instanceId = options.instanceId ?? newInstanceId();
    const lock = new InstanceLock(path.join(config.dataDir, 'starhelm.lock'), {
      instanceId,
      now,
      ...(options.isPidAlive ? { isAlive: options.isPidAlive } : {}),
    });
    // Purpose-level launch paths: each config section binds exactly one
    // purpose; an explicit option covers a single purpose as well (tests and
    // custom adapters). Codex purposes stay refused until their own section
    // is configured.
    const enforcements: import('./isolation.js').IsolationEnforcement[] = [];
    if (options.isolationEnforcement) enforcements.push(options.isolationEnforcement);
    if (config.checksLaunchPath) {
      if (process.platform !== 'win32') {
        fail(ErrorCode.ConfigInvalid, 'config.checksLaunchPath requires Windows');
      }
      if (enforcements.some((item) => item.purpose === 'checks')) {
        fail(ErrorCode.ConfigInvalid, 'provide either config.checksLaunchPath or an explicit checks enforcement, not both');
      }
      enforcements.push(await loadWindowsLauncherEnforcement({
        launcherPath: config.checksLaunchPath.launcherPath,
        configPath: config.checksLaunchPath.configPath,
        purpose: 'checks',
        declaredMechanism: config.checksLaunchPath.mechanism,
        ...(config.checksLaunchPath.manifestPath ? { manifestPath: config.checksLaunchPath.manifestPath } : {}),
        ...(config.checksLaunchPath.timeoutMs !== undefined ? { timeoutMs: config.checksLaunchPath.timeoutMs } : {}),
        ...(config.checksLaunchPath.verifyTimeoutMs !== undefined
          ? { verifyTimeoutMs: config.checksLaunchPath.verifyTimeoutMs } : {}),
      }));
    }
    if (config.codexReadonlyLaunchPath) {
      if (process.platform !== 'win32') {
        fail(ErrorCode.ConfigInvalid, 'config.codexReadonlyLaunchPath requires Windows');
      }
      if (enforcements.some((item) => item.purpose === 'codex-readonly')) {
        fail(ErrorCode.ConfigInvalid, 'provide either config.codexReadonlyLaunchPath or an explicit codex-readonly enforcement, not both');
      }
      enforcements.push(await loadWindowsLauncherEnforcement({
        launcherPath: config.codexReadonlyLaunchPath.launcherPath,
        configPath: config.codexReadonlyLaunchPath.configPath,
        purpose: 'codex-readonly',
        declaredMechanism: config.codexReadonlyLaunchPath.mechanism,
        ...(config.codexReadonlyLaunchPath.manifestPath ? { manifestPath: config.codexReadonlyLaunchPath.manifestPath } : {}),
        ...(config.codexReadonlyLaunchPath.timeoutMs !== undefined ? { timeoutMs: config.codexReadonlyLaunchPath.timeoutMs } : {}),
        ...(config.codexReadonlyLaunchPath.verifyTimeoutMs !== undefined
          ? { verifyTimeoutMs: config.codexReadonlyLaunchPath.verifyTimeoutMs } : {}),
      }));
    }
    for (const [purpose, section, field] of [
      ['claude-code-readonly', config.claudeCodeReadonlyLaunchPath, 'claudeCodeReadonlyLaunchPath'],
      ['claude-code-write', config.claudeCodeWriteLaunchPath, 'claudeCodeWriteLaunchPath'],
    ] as const) {
      if (!section) continue;
      if (process.platform !== 'win32') {
        fail(ErrorCode.ConfigInvalid, `config.${field} requires Windows`);
      }
      if (enforcements.some((item) => item.purpose === purpose)) {
        fail(ErrorCode.ConfigInvalid, `provide either config.${field} or an explicit ${purpose} enforcement, not both`);
      }
      enforcements.push(await loadWindowsLauncherEnforcement({
        launcherPath: section.launcherPath,
        configPath: section.configPath,
        purpose,
        declaredMechanism: section.mechanism,
        ...(section.manifestPath ? { manifestPath: section.manifestPath } : {}),
        ...(section.timeoutMs !== undefined ? { timeoutMs: section.timeoutMs } : {}),
        ...(section.verifyTimeoutMs !== undefined ? { verifyTimeoutMs: section.verifyTimeoutMs } : {}),
      }));
    }
    const gate = new PermissionGate(config.isolation, {
      now,
      enforcements,
      ...(config.isolationByPurpose ? { attestations: config.isolationByPurpose } : {}),
    });
    const checkExecutor =
      options.checkExecutor ??
      new LocalCheckExecutor({
        gate,
        processes: new ProcessRegistry(store, control, now),
        control,
        now,
      });

    const helm = useClaudeCode
      ? new ClaudeCodeHelm({ gate, control, cli: options.claudeCode! })
      : options.helm!;
    const executor = useClaudeCode
      ? new ClaudeCodeExecutor({ gate, control, cli: options.claudeCode! })
      : options.executor!;
    const instance = new StarHelm({
      config,
      helm,
      executor,
      checkExecutor,
      store,
      lock,
      control,
      gate,
      now,
      instanceId,
      launchReceiptDirs: [...new Set([
        ...(options.launchReceiptDirs ?? []),
        // A real launcher knows where it writes its host records and receipts;
        // wire that directory automatically so evidence checks cannot silently
        // no-op when the caller forgets the separate option.
        ...enforcements.flatMap((item) => (item.auditDir ? [item.auditDir] : [])),
      ])],
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    });
    await instance.recoverOnOpen();
    return instance;
  }

  // ---- events -----------------------------------------------------------

  on(type: string, listener: (event: StarHelmEvent) => void): () => void {
    const wrapped = (event: StarHelmEvent): void => {
      if (type === '*' || event.type === type) listener(event);
    };
    this.listeners.add(wrapped);
    return () => {
      this.listeners.delete(wrapped);
    };
  }

  private emit(taskId: string | null, type: string, payload?: unknown): void {
    if (this.closed) return;
    const at = this.now().toISOString();
    try {
      this.store.appendEvent(taskId, type, payload, at);
    } catch {
      // Event persistence must never break the task pipeline.
    }
    const event: StarHelmEvent = { type, taskId, at, ...(payload === undefined ? {} : { payload }) };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A broken listener must not affect task state.
      }
    }
    if (this.onEvent) {
      try {
        this.onEvent(event);
      } catch {
        // Same rule as above.
      }
    }
  }

  // ---- locking ----------------------------------------------------------

  private async withLock<T>(owner: string, body: () => Promise<T>): Promise<T> {
    this.lock.acquire(owner);
    this.lockDepth += 1;
    try {
      return await body();
    } finally {
      this.lockDepth -= 1;
      if (this.lockDepth === 0) this.lock.release();
    }
  }

  private readBarrier(): ProcessBarrier | null {
    const raw = this.store.getMeta(BARRIER_KEY);
    if (!raw) return null;
    const parsed = parseJson<ProcessBarrier | null>(raw, null);
    return parsed && typeof parsed.taskId === 'string' ? parsed : null;
  }

  /** Rebuild a missing derived barrier from durable registrations, even for terminal tasks. */
  private refreshProcessBarrier(): void {
    if (this.readBarrier()) return;
    const pending = this.processes.reapExited();
    if (pending.length > 0) {
      const taskId = pending[0].task_id;
      this.persistProcessBarrier(taskId, pending.filter((row) => row.task_id === taskId).map(({ pid }) => pid));
    }
  }

  private unconfirmedLaunches(taskId?: string): LaunchEvidence[] {
    return readLaunchEvidence(this.launchReceiptDirs).filter((item) => {
      if (item.status !== 'unconfirmed') return false;
      if (!taskId) return true;
      // Evidence without a task binding could belong to the task being cleaned
      // up or resolved. Dropping it would let scoped cleanup delete a worktree
      // while a process may still be running, so treat it as blocking.
      if (item.host === null || typeof item.host.taskId !== 'string') return true;
      return item.host.taskId === taskId;
    });
  }

  /**
   * Reads the durable launch evidence directly. The persisted barrier is only a
   * cached projection: a missing or stale barrier must never admit a launch whose
   * process tree exit is unconfirmed.
   */
  private assertNoUnconfirmedLaunches(taskId?: string): void {
    const pending = this.unconfirmedLaunches(taskId);
    if (pending.length === 0) return;
    const launchId = pending[0].host?.launchId ?? 'receipt-only';
    const unattributed = taskId !== undefined && pending[0].host?.taskId !== taskId;
    fail(
      ErrorCode.ProcessUnconfirmed,
      taskId
        ? unattributed
          ? `task ${taskId} is blocked by a launch that cannot be attributed to a task: ${pending[0].reason}`
          : `task ${taskId} has a launch without a bound exit proof: ${pending[0].reason}`
        : `new tasks are blocked: launch ${launchId} has no bound exit proof (${pending[0].reason})`,
      { taskId: taskId ?? null, launchId, reason: pending[0].reason },
    );
  }

  private assertNoBarrier(): void {
    this.refreshProcessBarrier();
    const barrier = this.readBarrier();
    if (!barrier) return;
    fail(
      ErrorCode.ProcessUnconfirmed,
      `new tasks are blocked: processes from task ${barrier.taskId} have no confirmed exit`,
      { barrier },
    );
  }

  private persistProcessBarrier(taskId: string, pids: number[], reason?: string): void {
    if (pids.length === 0 && !reason) return;
    if (this.readBarrier()) return;
    const barrier: ProcessBarrier = {
      taskId,
      reason: reason ?? '无法确认进程树已退出；已阻止新的任务',
      pids,
      at: this.now().toISOString(),
    };
    this.store.setMeta(BARRIER_KEY, JSON.stringify(barrier));
    this.emit(null, 'instance.blocked', { barrier });
  }

  private confirmTrackedProcessExits(taskId: string): number[] {
    const pids = this.processes.reapExited(taskId).map(({ pid }) => pid);
    this.persistProcessBarrier(taskId, pids);
    return pids;
  }

  private assertNoActiveTask(): void {
    const activeId = this.store.getMeta(ACTIVE_TASK_KEY);
    if (activeId) {
      const row = this.store.getTask(activeId);
      if (row && !isTerminal(row.status)) {
        fail(ErrorCode.TaskBusy, `StarHelm is busy with task ${activeId}`, {
          activeTaskId: activeId,
          status: row.status,
        });
      }
      this.store.deleteMeta(ACTIVE_TASK_KEY);
    }
    // Defensive: an active row without meta still blocks a second task.
    const activeRows = this.store.listTasksByStatuses(ACTIVE_STATUSES);
    const active = activeRows[0];
    if (active) {
      this.store.setMeta(ACTIVE_TASK_KEY, active.id);
      fail(ErrorCode.TaskBusy, `StarHelm is busy with task ${active.id}`, { activeTaskId: active.id });
    }
  }

  private clearActiveTask(taskId: string): void {
    if (this.store.getMeta(ACTIVE_TASK_KEY) === taskId) this.store.deleteMeta(ACTIVE_TASK_KEY);
  }

  // ---- task creation ----------------------------------------------------

  async createTask(input: { goal: string }): Promise<TaskSnapshot> {
    const goal = typeof input?.goal === 'string' ? input.goal.trim() : '';
    if (goal === '') fail(ErrorCode.InvalidInput, 'task goal must be a non-empty string');
    if (goal.length > 4000) fail(ErrorCode.InvalidInput, 'task goal is too long');

    return this.withLock('create', async () => {
      this.assertNoBarrier();
      this.assertNoUnconfirmedLaunches();
      this.assertNoActiveTask();

      const facts = await assertRepository(this.config.repoPath);
      await assertEntryWorkspaceClean(this.config.repoPath);

      const createdAt = this.now().toISOString();
      const taskId = newTaskId(this.now());
      const branch = `starhelm/task-${taskId}`;
      const artifactsDir = path.join(this.config.dataDir, 'tasks', taskId);
      const worktreePath = path.join(this.config.worktreesDir, taskId);
      mkdirSync(artifactsDir, { recursive: true });

      this.store.insertTask({
        id: taskId,
        repo_path: facts.root,
        base_sha: facts.headSha,
        branch,
        worktree_path: worktreePath,
        artifacts_dir: artifactsDir,
        status: 'preparing',
        goal,
        plan_hash: null,
        plan_json: null,
        approval_json: null,
        rejection_json: null,
        executor_json: null,
        acceptance_json: null,
        failure_code: null,
        failure_reason: null,
        outcome: null,
        attempt: 0,
        created_at: createdAt,
        updated_at: createdAt,
        started_at: null,
        finished_at: null,
        cleanup_json: null,
      });
      this.store.setMeta(ACTIVE_TASK_KEY, taskId);
      this.emit(taskId, 'task.created', {
        goal,
        repoPath: facts.root,
        baseSha: facts.headSha,
        branch,
        worktreePath,
      });

      try {
        await createTaskWorktree({
          repoPath: facts.root,
          worktreePath,
          branch,
          baseSha: facts.headSha,
        });
        this.emit(taskId, 'task.worktree_created', { worktreePath, branch });

        const draftRequest = {
          taskId,
          goal,
          repo: {
            path: facts.root,
            baseSha: facts.headSha,
            branch,
            worktreePath,
          },
          workspace: {
            topLevelEntries: this.topLevelEntries(facts.root),
            trackedFileCount: null,
          },
          formalChecks: this.config.checks.map((check) => ({
            id: check.id,
            title: check.title,
            commandLine: commandLineOf(check),
            required: check.required,
            timeoutMs: check.timeoutMs,
          })),
          limits: { draftTimeoutMs: this.config.limits.helmTimeoutMs },
        };
        const draft = await this.callHelmDraft(draftRequest);

        // Formal checks are snapshotted from local config here, before the human
        // is asked to confirm; approval is bound to this exact snapshot.
        const checks = checkSnapshot(this.config.checks);
        this.store.replaceChecks(taskId, checks);

        const planJson = {
          objective: draft.objective,
          scope: draft.scope,
          acceptanceCriteria: draft.acceptanceCriteria,
          ...(draft.notes === undefined ? {} : { notes: draft.notes }),
          ...(draft.risk === undefined ? {} : { risk: draft.risk }),
          baseSha: facts.headSha,
          branch,
          repoPath: facts.root,
          checks,
        };
        const planHash = hashJson(planJson);
        const updatedAt = this.now().toISOString();
        this.store.updateTask(taskId, {
          status: 'awaiting_approval',
          plan_hash: planHash,
          plan_json: JSON.stringify({ ...planJson, planHash }),
          updated_at: updatedAt,
        });
        this.emit(taskId, 'task.awaiting_approval', {
          planHash,
          plan: this.snapshot(taskId).plan,
          checks: checks.map((check) => ({
            id: check.id,
            title: check.title,
            commandLine: commandLineOf(check),
            required: check.required,
            timeoutMs: check.timeoutMs,
          })),
          message: 'explicit human approval is required before any write-capable execution agent runs',
        });
        return this.snapshot(taskId);
      } catch (error) {
        await this.handleCreateFailure(taskId, error);
        throw error;
      }
    });
  }

  private topLevelEntries(repoPath: string): string[] {
    try {
      return readdirSync(repoPath)
        .filter((name) => name !== '.git')
        .sort()
        .slice(0, 50);
    } catch {
      return [];
    }
  }

  private async handleCreateFailure(taskId: string, error: unknown): Promise<void> {
    const row = this.store.getTask(taskId);
    if (!row || isTerminal(row.status)) return;
    const reason = messageOf(error);
    const cancelled = isStarHelmError(error) && error.code === ErrorCode.Cancelled;
    const code: ErrorCodeValue = isStarHelmError(error) ? error.code : ErrorCode.Internal;
    const finishedAt = this.now().toISOString();
    this.store.updateTask(taskId, {
      status: cancelled ? 'cancelled' : 'failed',
      outcome: cancelled ? 'cancelled' : 'failed',
      failure_code: code,
      failure_reason: reason,
      finished_at: finishedAt,
      updated_at: finishedAt,
    });
    this.clearActiveTask(taskId);
    await this.processes.killOpen(taskId);
    this.confirmTrackedProcessExits(taskId);
    await this.writeReportSafely(taskId);
    this.emit(taskId, cancelled ? 'task.cancelled' : 'task.failed', { code, reason, phase: 'create' });
  }

  private async callHelmDraft(request: import('./agents.js').HelmDraftRequest): Promise<HelmDraft> {
    const timeoutMs = this.config.limits.helmTimeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const guard = rejectOnAbort(
      timeoutSignal,
      new StarHelmError(ErrorCode.HelmCallFailed, `Helm draft call timed out after ${timeoutMs}ms`, {
        taskId: request.taskId,
      }),
    );
    try {
      const raw = await Promise.race([
        this.helm.draft(request, { signal: timeoutSignal, timeoutMs, purpose: 'draft' }),
        guard.promise,
      ]);
      return validateDraft(raw);
    } catch (error) {
      if (isStarHelmError(error)) throw error;
      throw new StarHelmError(ErrorCode.HelmCallFailed, `Helm draft call failed: ${messageOf(error)}`, {
        taskId: request.taskId,
      });
    } finally {
      guard.dispose();
    }
  }

  // ---- approval ---------------------------------------------------------

  async approveTask(taskId: string, options: { approvedBy: string; planHash: string }): Promise<TaskSnapshot> {
    const approvedBy = typeof options?.approvedBy === 'string' ? options.approvedBy.trim() : '';
    if (approvedBy === '') fail(ErrorCode.InvalidInput, 'approval requires a human identity in approvedBy');
    const planHash = typeof options?.planHash === 'string' ? options.planHash : '';

    return this.withLock(taskId, async () => {
      const row = this.mustGet(taskId);
      if (row.status !== 'awaiting_approval') {
        if (row.status === 'approved') fail(ErrorCode.TaskWrongState, 'task is already approved', { taskId });
        fail(ErrorCode.TaskWrongState, `task cannot be approved from status ${row.status}`, { taskId, status: row.status });
      }
      if (!row.plan_hash) fail(ErrorCode.TaskWrongState, 'task has no plan to approve', { taskId });
      if (planHash !== row.plan_hash) {
        fail(ErrorCode.ApprovalMismatch, 'approval does not match the plan and formal checks shown at confirmation', {
          taskId,
          expectedPlanHash: row.plan_hash,
          receivedPlanHash: planHash,
        });
      }
      const at = this.now().toISOString();
      const approval = { approvedBy, at, planHash };
      this.store.updateTask(taskId, {
        status: 'approved',
        approval_json: JSON.stringify(approval),
        updated_at: at,
      });
      this.emit(taskId, 'task.approved', { approval });
      return this.snapshot(taskId);
    });
  }

  async rejectTask(taskId: string, options: { rejectedBy: string; reason: string }): Promise<TaskSnapshot> {
    const rejectedBy = typeof options?.rejectedBy === 'string' ? options.rejectedBy.trim() : '';
    if (rejectedBy === '') fail(ErrorCode.InvalidInput, 'rejection requires a human identity in rejectedBy');
    const reason = typeof options?.reason === 'string' ? options.reason.trim() : '';
    if (reason === '') fail(ErrorCode.InvalidInput, 'rejection requires a reason');

    return this.withLock(taskId, async () => {
      const row = this.mustGet(taskId);
      if (row.status !== 'awaiting_approval') {
        fail(ErrorCode.TaskWrongState, `task cannot be rejected from status ${row.status}`, {
          taskId,
          status: row.status,
        });
      }
      const at = this.now().toISOString();
      const rejection = { rejectedBy, reason, at };
      this.store.updateTask(taskId, {
        status: 'rejected',
        outcome: 'rejected',
        rejection_json: JSON.stringify(rejection),
        failure_code: 'REJECTED',
        failure_reason: reason,
        finished_at: at,
        updated_at: at,
      });
      this.clearActiveTask(taskId);
      await this.processes.killOpen(taskId);
      this.confirmTrackedProcessExits(taskId);
      await this.writeReportSafely(taskId);
      this.emit(taskId, 'task.rejected', { rejection });
      return this.snapshot(taskId);
    });
  }

  // ---- execution --------------------------------------------------------

  async runTask(taskId: string): Promise<TaskSnapshot> {
    return this.withLock(taskId, async () => {
      const row = this.mustGet(taskId);
      if (row.status === 'awaiting_approval') {
        fail(ErrorCode.ApprovalRequired, 'explicit human approval is required before execution', { taskId });
      }
      if (row.status !== 'approved') {
        fail(ErrorCode.TaskWrongState, `task cannot run from status ${row.status}`, {
          taskId,
          status: row.status,
        });
      }
      this.assertNoBarrier();
      this.assertNoUnconfirmedLaunches();
      const active = this.store.getMeta(ACTIVE_TASK_KEY);
      if (active && active !== taskId) {
        fail(ErrorCode.TaskBusy, `StarHelm is busy with task ${active}`, { activeTaskId: active });
      }
      this.store.setMeta(ACTIVE_TASK_KEY, taskId);

      const run: ActiveRun = {
        controller: new AbortController(),
        cancelReason: null,
        done: Promise.resolve(),
        finish: () => {},
      };
      const gate = deferred();
      run.done = gate.promise;
      run.finish = gate.resolve;
      this.runs.set(taskId, run);

      try {
        const checks = this.store.listChecks(taskId);
        await this.executePipeline(row, checks);
      } finally {
        this.runs.delete(taskId);
        run.finish();
      }
      return this.snapshot(taskId);
    });
  }

  private async executePipeline(task: TaskRow, checks: CheckConfig[]): Promise<void> {
    const taskId = task.id;
    const run = this.runs.get(taskId);
    if (!run) fail(ErrorCode.Internal, 'execution pipeline started without a run context', { taskId });

    const worktreePath = task.worktree_path;
    const artifactsDir = task.artifacts_dir;
    const baseSha = task.base_sha;
    const attempt = task.attempt + 1;
    const plan = this.parsePlan(task);
    if (!plan) {
      await this.finalizeFailure(taskId, {
        code: ErrorCode.Internal,
        reason: 'task has no approved plan to execute against',
      });
      return;
    }

    const requiredChecks = checks.filter((check) => check.required);
    let executorRecord: ExecutorRecord | null = null;
    let acceptance: import('./agents.js').HelmAcceptance | null = null;
    // Held in an object so TypeScript does not narrow it to null across the
    // helper closures that record a failure.
    const failureBox: { current: { code: ErrorCodeValue; reason: string } | null } = { current: null };
    let changeEvidence: ChangeEvidence | null = null;
    let postCheckSha: string | null = null;
    let finalStatus: TaskStatus = 'failed';
    let outcome = 'failed';
    const reasons: string[] = [];

    const noteFailure = (code: ErrorCodeValue, reason: string): void => {
      if (!failureBox.current) failureBox.current = { code, reason };
    };
    const assertNoFailure = (): void => {
      const failure = failureBox.current;
      if (failure) throw new StarHelmError(failure.code, failure.reason);
    };
    const assertNotCancelled = (): void => {
      if (run.cancelReason) throw cancelledError(run.cancelReason);
    };
    const timeoutFailure = (label: string, ms: number): StarHelmError =>
      new StarHelmError(ErrorCode.ExecutorFailed, `${label} timed out after ${ms}ms`, { taskId, label });

    try {
      assertNotCancelled();
      const startedAt = this.now().toISOString();

      // 1. The baseline must still be clean; otherwise "actual changes" would
      // include something the executor did not produce.
      const baselineEntries = await statusEntries(worktreePath);
      this.store.upsertEvidence({
        task_id: taskId,
        stage: 'baseline',
        diff_sha256: sha256Hex(''),
        files_json: JSON.stringify({ files: [], shortStat: '' }),
        captured_at: startedAt,
        clean: baselineEntries.length === 0 ? 1 : 0,
      });
      if (baselineEntries.length > 0) {
        noteFailure(
          ErrorCode.BaselineDirty,
          `task worktree had uncommitted changes before execution started: ${baselineEntries
            .slice(0, 10)
            .map((entry) => entry.path)
            .join(', ')}`,
        );
        assertNoFailure();
      }

      this.transition(taskId, 'running', { started_at: startedAt, attempt });
      this.emit(taskId, 'task.running', { attempt, worktreePath, baseSha });

      // 2. Write-capable execution agent, inside the task worktree only.
      assertNotCancelled();
      const executorStartedAt = this.now().toISOString();
      const executorLogPath = path.join(artifactsDir, 'executor.log');
      const executorTimeoutMs = this.config.limits.executorTimeoutMs;
      const executorTimeoutSignal = AbortSignal.timeout(executorTimeoutMs);
      const executorSignal = AbortSignal.any([run.controller.signal, executorTimeoutSignal]);
      const executorGuard = rejectOnAbort(
        executorTimeoutSignal,
        timeoutFailure('execution agent', executorTimeoutMs),
      );
      const executorRequest = {
        taskId,
        goal: task.goal,
        worktreePath,
        baseSha,
        branch: task.branch,
        scope: plan.scope,
        acceptanceCriteria: plan.acceptanceCriteria,
        prompt: buildExecutorPrompt({
          goal: task.goal,
          scope: plan.scope,
          acceptanceCriteria: plan.acceptanceCriteria,
          baseSha,
          branch: task.branch,
        }),
      };
      let result: ExecutorResult;
      try {
        this.emit(taskId, 'executor.started', { kind: this.executor.kind, logPath: executorLogPath });
        result = await Promise.race([
          this.executor.run(executorRequest, {
            signal: executorSignal,
            timeoutMs: executorTimeoutMs,
            logPath: executorLogPath,
            track: (pid, role, command, supervision) => this.trackProcess(taskId, pid, role, command, supervision),
          }),
          executorGuard.promise,
        ]);
      } catch (error) {
        if (run.cancelReason) throw cancelledError(run.cancelReason);
        const refused =
          isStarHelmError(error) && error.code === ErrorCode.PermissionUnverified
            ? ErrorCode.PermissionUnverified
            : ErrorCode.ExecutorFailed;
        executorRecord = {
          kind: this.executor.kind,
          exitCode: null,
          startedAt: executorStartedAt,
          finishedAt: this.now().toISOString(),
          logPath: executorLogPath,
          error: messageOf(error),
        };
        this.store.updateTask(taskId, { executor_json: JSON.stringify(executorRecord) });
        noteFailure(
          refused,
          refused === ErrorCode.PermissionUnverified
            ? messageOf(error)
            : `execution agent failed: ${messageOf(error)}`,
        );
        throw new StarHelmError(refused, failureBox.current?.reason ?? 'execution agent failed');
      } finally {
        executorGuard.dispose();
      }

      executorRecord = {
        kind: this.executor.kind,
        exitCode: result.exitCode,
        startedAt: result.startedAt ?? executorStartedAt,
        finishedAt: result.finishedAt ?? this.now().toISOString(),
        ...(result.summary === undefined ? {} : { summary: result.summary }),
        ...(result.claimedChecks === undefined ? {} : { claimedChecks: result.claimedChecks }),
        ...(result.logPath === undefined ? { logPath: executorLogPath } : { logPath: result.logPath }),
        ...(result.error === undefined ? {} : { error: result.error }),
      };
      this.store.updateTask(taskId, { executor_json: JSON.stringify(executorRecord) });
      this.emit(taskId, 'executor.finished', {
        exitCode: executorRecord.exitCode,
        claimedChecks: executorRecord.claimedChecks ?? [],
        note: 'self-reported checks are recorded but never used as evidence',
      });

      if (executorRecord.exitCode !== 0) {
        noteFailure(
          ErrorCode.ExecutorFailed,
          `execution agent exited with code ${executorRecord.exitCode === null ? 'unknown' : executorRecord.exitCode}`,
        );
      }

      assertNotCancelled();
      if (this.confirmTrackedProcessExits(taskId).length > 0) {
        throw new StarHelmError(ErrorCode.ProcessUnconfirmed, 'cannot confirm process exit after execution');
      }

      // 3. Collect what actually changed, from the locked baseline, new files included.
      changeEvidence = await this.captureEvidence(taskId, worktreePath, baseSha, 'executor', 'diff.patch');
      if (changeEvidence.headSha !== baseSha) {
        noteFailure(
          ErrorCode.HistoryMutated,
          'the execution agent moved HEAD; StarHelm never commits, so this change set is not reviewable',
        );
      }
      const violations = scopeViolations(changeEvidence.files, plan.scope);
      if (violations.length > 0) {
        noteFailure(
          ErrorCode.ScopeViolation,
          `changes outside the approved scope: ${violations.slice(0, 10).join(', ')}`,
        );
      }
      if (changeEvidence.files.length === 0) {
        noteFailure(ErrorCode.ExecutorFailed, 'execution produced no changes against the locked baseline');
      }
      assertNoFailure();

      // 4. Formal checks, run by StarHelm itself.
      this.transition(taskId, 'checking');
      this.emit(taskId, 'task.checking', { checks: checks.map((check) => check.id) });
      if (requiredChecks.length === 0) {
        noteFailure(
          ErrorCode.NoRequiredChecks,
          'local config defines no required formal check, so the result cannot be verified',
        );
      }

      for (const check of checks) {
        assertNotCancelled();
        const logPath = path.join(artifactsDir, 'checks', `${check.id}-a${attempt}.log`);
        mkdirSync(path.dirname(logPath), { recursive: true });
        const runId = randomUUID();
        const checkStartedAt = this.now().toISOString();
        this.store.insertCheckRun({
          id: runId,
          task_id: taskId,
          check_id: check.id,
          attempt,
          status: 'running',
          exit_code: null,
          timed_out: 0,
          started_at: checkStartedAt,
          finished_at: null,
          duration_ms: null,
          log_path: logPath,
          log_sha256: null,
          error: null,
        });
        this.emit(taskId, 'check.started', {
          checkId: check.id,
          required: check.required,
          commandLine: commandLineOf(check),
          logPath,
        });

        const checkTimeoutMs = check.timeoutMs + this.config.limits.cancelGraceMs;
        const checkTimeoutSignal = AbortSignal.timeout(checkTimeoutMs);
        const checkSignal = AbortSignal.any([run.controller.signal, checkTimeoutSignal]);
        const checkGuard = rejectOnAbort(checkTimeoutSignal, timeoutFailure(`check ${check.id}`, checkTimeoutMs));
        let checkResult: import('./agents.js').CheckRunResult;
        try {
          checkResult = await Promise.race([
            this.checkExecutor.run(check, {
              worktreePath,
              logPath,
              signal: checkSignal,
              taskId,
              track: (pid, role, command, supervision) => this.trackProcess(taskId, pid, role, command, supervision),
            }),
            checkGuard.promise,
          ]);
        } catch (error) {
          if (!run.cancelReason && isStarHelmError(error) && error.code === ErrorCode.PermissionUnverified) {
            this.store.updateCheckRun(runId, {
              status: 'error',
              finished_at: this.now().toISOString(),
              error: error.message,
            });
            noteFailure(ErrorCode.PermissionUnverified, error.message);
            throw error;
          }
          checkResult = {
            status: run.cancelReason ? 'cancelled' : 'error',
            exitCode: null,
            durationMs: Math.max(0, this.now().getTime() - Date.parse(checkStartedAt)),
            error: run.cancelReason ?? messageOf(error),
          };
        } finally {
          checkGuard.dispose();
        }

        if ((checkResult.status === 'passed' && checkResult.exitCode !== 0)
          || (checkResult.status === 'failed' && (checkResult.exitCode === null || checkResult.exitCode === 0))) {
          checkResult = {
            ...checkResult,
            status: 'error',
            error: `check result ${checkResult.status} contradicts its exit code ${checkResult.exitCode}`,
          };
        }
        if (run.cancelReason) {
          checkResult = { ...checkResult, status: 'cancelled', error: run.cancelReason };
        }
        const survivors = this.confirmTrackedProcessExits(taskId);
        const logSha = survivors.length === 0 && checkResult.logPath === logPath
          ? await sha256FileOrNull(logPath)
          : null;
        const finishedAt = this.now().toISOString();
        this.store.updateCheckRun(runId, {
          status: checkResult.status,
          exit_code: checkResult.exitCode,
          timed_out: checkResult.status === 'timed_out' ? 1 : 0,
          finished_at: finishedAt,
          duration_ms: checkResult.durationMs,
          log_path: logPath,
          log_sha256: logSha,
          error: checkResult.error ?? null,
        });
        this.emit(taskId, 'check.finished', {
          checkId: check.id,
          required: check.required,
          status: checkResult.status,
          exitCode: checkResult.exitCode,
          logPath,
          logSha256: logSha,
          evidenceOk: logSha !== null,
        });
        if (survivors.length > 0) {
          noteFailure(ErrorCode.ProcessUnconfirmed, `cannot confirm process exit after check ${check.id}`);
          assertNoFailure();
        }
        assertNotCancelled();
      }

      // 5. Freeze the final change set and prove the evidence did not drift
      // while the checks ran.
      const post = await this.captureEvidence(taskId, worktreePath, baseSha, 'post_check', 'diff-post-check.patch');
      postCheckSha = post.diffSha;
      if (post.headSha !== baseSha) {
        noteFailure(ErrorCode.HistoryMutated, 'HEAD moved during formal checks');
      }
      if (post.diffSha !== changeEvidence.diffSha) {
        noteFailure(
          ErrorCode.EvidenceDrift,
          'the worktree changed after execution; the reviewed evidence no longer matches the final state',
        );
      }
      assertNoFailure();

      const runs = this.store.listCheckRuns(taskId, attempt);
      const runFor = (checkId: string): CheckRunRow | undefined => runs.find((item) => item.check_id === checkId);
      const requiredFailedChecks = requiredChecks.filter((check) => {
        const checkRun = runFor(check.id);
        return checkRun?.status === 'failed' || checkRun?.status === 'timed_out';
      });
      const missingEvidence = checks.filter((check) => {
        const checkRun = runFor(check.id);
        return !checkRun || checkRun.log_sha256 === null
          || (check.required && (checkRun.status === 'error' || checkRun.status === 'cancelled'));
      });

      if (requiredFailedChecks.length > 0) {
        noteFailure(
          ErrorCode.CheckFailed,
          `required formal checks did not pass: ${requiredFailedChecks.map((check) => check.id).join(', ')}`,
        );
      } else if (missingEvidence.length > 0) {
        noteFailure(
          ErrorCode.CheckEvidenceMissing,
          `no complete check evidence for: ${missingEvidence.map((check) => check.id).join(', ')}`,
        );
      }
      // A failed required check is a failure; missing evidence or the absence of
      // required checks is "unverified". Neither may reach acceptance.
      assertNoFailure();

      // 6. Helm acceptance, a third and independent read-only call.
      this.transition(taskId, 'verifying');
      const acceptanceTimeoutMs = this.config.limits.helmTimeoutMs;
      const acceptanceTimeoutSignal = AbortSignal.timeout(acceptanceTimeoutMs);
      const acceptanceGuard = rejectOnAbort(
        acceptanceTimeoutSignal,
        new StarHelmError(ErrorCode.HelmCallFailed, `Helm acceptance timed out after ${acceptanceTimeoutMs}ms`, {
          taskId,
        }),
      );
      const evidenceViews = checks.map((check) => {
        const checkRun = runFor(check.id);
        return {
          id: check.id,
          title: check.title,
          commandLine: commandLineOf(check),
          required: check.required,
          status: checkRun ? checkRun.status : 'not_run',
          exitCode: checkRun ? checkRun.exit_code : null,
          timedOut: checkRun ? checkRun.timed_out === 1 : false,
          logPath: checkRun ? checkRun.log_path : null,
          logSha256: checkRun ? checkRun.log_sha256 : null,
        };
      });
      // A truncated patch cannot bind the acceptance to the final change set,
      // so it is never sent: an unreadable diff is unverified evidence.
      const diffView = truncate(changeEvidence.patch, 150_000);
      const acceptRequest: HelmAcceptRequest = {
        taskId,
        goal: task.goal,
        repo: { path: task.repo_path, baseSha, branch: task.branch, worktreePath },
        draft: {
          objective: plan.objective,
          scope: plan.scope,
          acceptanceCriteria: plan.acceptanceCriteria,
          ...(plan.notes === undefined ? {} : { notes: plan.notes }),
          ...(plan.risk === undefined ? {} : { risk: plan.risk as 'low' | 'medium' | 'high' }),
        },
        changes: {
          diffSha256: post.diffSha,
          files: changeEvidence.files,
          shortStat: changeEvidence.shortStat,
          diffPath: changeEvidence.diffPath,
          diffText: diffView.text,
          diffTruncated: diffView.truncated,
          capturedAt: changeEvidence.capturedAt,
        },
        checks: evidenceViews,
        requiredCheckCount: requiredChecks.length,
      };
      if (diffView.truncated) {
        noteFailure(
          ErrorCode.HelmInvalidAcceptance,
          `refusing to accept from a truncated diff: ${changeEvidence.patch.length} bytes exceed the 150000-byte acceptance payload`,
        );
        assertNoFailure();
      }
      this.emit(taskId, 'helm.acceptance_started', { diffSha256: post.diffSha });
      let rawAcceptance: unknown;
      try {
        rawAcceptance = await Promise.race([
          this.helm.accept(acceptRequest, {
            signal: acceptanceTimeoutSignal,
            timeoutMs: acceptanceTimeoutMs,
            purpose: 'accept',
          }),
          acceptanceGuard.promise,
        ]);
      } finally {
        acceptanceGuard.dispose();
      }
      acceptance = validateAcceptance(rawAcceptance, {
        criteriaIds: plan.acceptanceCriteria.map((criterion) => criterion.id),
      });
      this.store.updateTask(taskId, { acceptance_json: JSON.stringify(acceptance) });
      this.emit(taskId, 'helm.acceptance_finished', {
        approved: acceptance.approved,
        reviewedDiffSha256: acceptance.reviewedDiffSha256,
        reasons: acceptance.reasons,
      });

      if (acceptance.reviewedDiffSha256 !== post.diffSha) {
        noteFailure(
          ErrorCode.EvidenceDrift,
          'Helm reviewed a different diff than the final change set; acceptance cannot be trusted',
        );
        assertNoFailure();
      }
      if (!acceptance.approved) {
        noteFailure(
          ErrorCode.HelmRejected,
          `Helm did not approve the task: ${acceptance.reasons.join('; ') || 'no reason given'}`,
        );
        assertNoFailure();
      }

      finalStatus = 'ready_for_review';
      outcome = 'passed';
      reasons.push('all required formal checks passed');
      reasons.push('Helm acceptance reviewed the final diff and approved');
      assertNotCancelled();
    } catch (error) {
      if (run.cancelReason) {
        finalStatus = 'cancelled';
        outcome = 'cancelled';
        failureBox.current = { code: ErrorCode.Cancelled, reason: run.cancelReason };
      } else if (failureBox.current) {
        // Failure was recorded explicitly and rethrown only for control flow.
        finalStatus = this.statusForFailure(failureBox.current.code);
        outcome = finalStatus === 'unverified' ? 'unverified' : 'failed';
      } else if (isStarHelmError(error)) {
        failureBox.current = { code: error.code, reason: error.message };
        finalStatus = this.statusForFailure(error.code);
        outcome = finalStatus === 'unverified' ? 'unverified' : 'failed';
      } else {
        failureBox.current = { code: ErrorCode.Internal, reason: messageOf(error) };
        finalStatus = 'failed';
        outcome = 'failed';
      }
    }

    // A cancellation arriving during the final stage still wins.
    if (run.cancelReason) {
      finalStatus = 'cancelled';
      outcome = 'cancelled';
      failureBox.current = { code: ErrorCode.Cancelled, reason: run.cancelReason };
    }

    if (failureBox.current) {
      finalStatus = this.statusForFailure(failureBox.current.code);
      outcome =
        finalStatus === 'unverified'
          ? 'unverified'
          : finalStatus === 'cancelled'
            ? 'cancelled'
            : 'failed';
      if (reasons.length === 0) reasons.push(failureBox.current.reason);
    }

    await this.finalizeRun({
      taskId,
      status: finalStatus,
      outcome,
      failure: failureBox.current,
      executor: executorRecord,
      acceptance,
      reasons,
    });
  }

  private statusForFailure(code: ErrorCodeValue): TaskStatus {
    if (code === ErrorCode.NoRequiredChecks || code === ErrorCode.CheckEvidenceMissing) return 'unverified';
    if (code === ErrorCode.PermissionUnverified || code === ErrorCode.ProcessUnconfirmed) return 'unverified';
    // Q20: if the acceptance output is invalid, or the reviewed evidence does
    // not match the final change set, the task is not proven — not failed.
    // An actual required-check failure or an explicit Helm rejection stays failed.
    if (code === ErrorCode.HelmInvalidAcceptance || code === ErrorCode.EvidenceDrift) {
      return 'unverified';
    }
    // A call that produced no structured answer is missing evidence, not a
    // proven failure: a malformed or absent acceptance output must not turn the
    // task into failed.
    if (code === ErrorCode.HelmCallFailed) return 'unverified';
    if (code === ErrorCode.Cancelled) return 'cancelled';
    return 'failed';
  }

  private outcomeForStatus(status: TaskStatus, code?: ErrorCodeValue): string {
    if (status === 'unverified') return 'unverified';
    if (status === 'cancelled') return 'cancelled';
    if (code === ErrorCode.Cancelled) return 'cancelled';
    return 'failed';
  }

  private parsePlan(task: TaskRow): (HelmDraft & { planHash?: string }) | null {
    if (!task.plan_json) return null;
    const parsed = parseJson<Record<string, unknown> | null>(task.plan_json, null);
    if (!parsed) return null;
    const scope = parsed.scope as HelmScope | undefined;
    const criteria = parsed.acceptanceCriteria as import('./agents.js').AcceptanceCriterion[] | undefined;
    if (!scope || !Array.isArray(scope.allowedPaths) || !Array.isArray(criteria)) return null;
    return {
      objective: String(parsed.objective ?? ''),
      scope: { allowedPaths: scope.allowedPaths, deniedPaths: scope.deniedPaths ?? [] },
      acceptanceCriteria: criteria,
      ...(typeof parsed.notes === 'string' ? { notes: parsed.notes } : {}),
      ...(typeof parsed.risk === 'string' ? { risk: parsed.risk as 'low' | 'medium' | 'high' } : {}),
      ...(typeof parsed.planHash === 'string' ? { planHash: parsed.planHash } : {}),
    };
  }

  private transition(
    taskId: string,
    to: TaskStatus,
    patch: { started_at?: string; attempt?: number } = {},
  ): void {
    const row = this.mustGet(taskId);
    if (row.status === to) return;
    // Illegal transitions are programmer errors inside the core, but they must
    // never silently rewrite a terminal task, so they fail loudly.
    assertTransition(row.status, to);
    this.store.updateTask(taskId, {
      status: to,
      updated_at: this.now().toISOString(),
      ...(patch.started_at === undefined ? {} : { started_at: patch.started_at }),
      ...(patch.attempt === undefined ? {} : { attempt: patch.attempt }),
    });
    this.emit(taskId, 'task.status', { from: row.status, to });
  }

  private async captureEvidence(
    taskId: string,
    worktreePath: string,
    baseSha: string,
    stage: 'executor' | 'post_check',
    patchFileName: string,
  ): Promise<ChangeEvidence> {
    const row = this.store.getTask(taskId);
    if (!row) fail(ErrorCode.TaskNotFound, `task not found: ${taskId}`, { taskId });
    const artifactsDir = row.artifacts_dir;
    const tempIndexPath = path.join(artifactsDir, `tmp-index-${randomUUID()}`);
    const changeSet = await collectChangeSet({ worktreePath, baseSha, tempIndexPath });
    const diffSha = computeDiffSha(changeSet.patch, changeSet.files);
    const diffPath = path.join(artifactsDir, patchFileName);
    await writeFile(diffPath, changeSet.patch, 'utf8');
    const capturedAt = this.now().toISOString();
    this.store.upsertEvidence({
      task_id: taskId,
      stage,
      diff_sha256: diffSha,
      files_json: JSON.stringify({ files: changeSet.files, shortStat: changeSet.shortStat }),
      captured_at: capturedAt,
      clean: changeSet.files.length === 0 ? 1 : 0,
    });
    this.registerArtifact(taskId, patchFileName, diffPath, sha256Hex(changeSet.patch));
    return {
      diffSha,
      files: changeSet.files,
      shortStat: changeSet.shortStat,
      diffPath,
      patch: changeSet.patch,
      headSha: changeSet.headSha,
      capturedAt,
    };
  }

  private trackProcess(
    taskId: string,
    pid: number,
    role: string,
    command?: unknown,
    supervision?: SupervisedCheck,
  ): (exitCode: number | null) => void {
    let handle: number | null = null;
    try {
      handle = this.processes.track(taskId, pid, role, command, supervision);
    } catch (error) {
      if (supervision) throw error; // A supervised launcher must not arm before durable registration.
    }
    return (exitCode: number | null) => {
      if (handle === null) return;
      try {
        this.processes.end(handle, exitCode);
      } catch {
        // Process bookkeeping must not break task finalization.
      }
    };
  }

  private async finalizeRun(options: {
    taskId: string;
    status: TaskStatus;
    outcome: string;
    failure: { code: string; reason: string } | null;
    executor: ExecutorRecord | null;
    acceptance: import('./agents.js').HelmAcceptance | null;
    reasons: string[];
  }): Promise<void> {
    const finishedAt = this.now().toISOString();
    this.confirmTrackedProcessExits(options.taskId);
    this.store.updateTask(options.taskId, {
      status: options.status,
      outcome: options.outcome,
      failure_code: options.failure?.code ?? null,
      failure_reason: options.failure?.reason ?? null,
      finished_at: finishedAt,
      updated_at: finishedAt,
      ...(options.executor ? { executor_json: JSON.stringify(options.executor) } : {}),
      ...(options.acceptance ? { acceptance_json: JSON.stringify(options.acceptance) } : {}),
    });
    this.clearActiveTask(options.taskId);
    await this.writeReportSafely(options.taskId);
    this.emit(options.taskId, `task.${options.status}`, {
      outcome: options.outcome,
      failure: options.failure,
      reasons: options.reasons,
    });
  }

  private async finalizeFailure(taskId: string, failure: { code: ErrorCodeValue; reason: string }): Promise<void> {
    const status = this.statusForFailure(failure.code);
    await this.finalizeRun({
      taskId,
      status,
      outcome: this.outcomeForStatus(status, failure.code),
      failure,
      executor: null,
      acceptance: null,
      reasons: [failure.reason],
    });
  }

  // ---- cancellation -----------------------------------------------------

  async cancelTask(taskId: string, options: { reason?: string } = {}): Promise<TaskSnapshot> {
    const reason = typeof options.reason === 'string' && options.reason.trim() !== ''
      ? options.reason.trim()
      : 'cancelled by user';
    return this.withLock(taskId, async () => {
      const row = this.mustGet(taskId);
      if (isTerminal(row.status)) {
        fail(ErrorCode.TaskWrongState, `task is already ${row.status}`, { taskId, status: row.status });
      }
      const run = this.runs.get(taskId);
      if (run) {
        run.cancelReason = reason;
        run.controller.abort();
        this.emit(taskId, 'task.cancel_requested', { reason });
        // Try to stop the task and everything it spawned.
        await this.processes.killOpen(taskId);
        await run.done;
        return this.snapshot(taskId);
      }

      const at = this.now().toISOString();
      this.store.updateTask(taskId, {
        status: 'cancelled',
        outcome: 'cancelled',
        failure_code: ErrorCode.Cancelled,
        failure_reason: reason,
        finished_at: at,
        updated_at: at,
      });
      this.clearActiveTask(taskId);
      await this.processes.killOpen(taskId);
      this.confirmTrackedProcessExits(taskId);
      await this.writeReportSafely(taskId);
      this.emit(taskId, 'task.cancelled', { reason });
      return this.snapshot(taskId);
    });
  }

  // ---- recovery ---------------------------------------------------------

  private async recoverOnOpen(): Promise<void> {
    const busy = this.lock.holderIfBusy();
    if (busy) {
      this.emit(null, 'instance.busy', { holder: busy });
      return;
    }
    try {
      await this.recover();
    } catch (error) {
      // A concurrent instance may have taken the lock between the probe and the
      // acquisition; that is not an error for this instance, just "not me".
      if (!(isStarHelmError(error) && error.code === ErrorCode.TaskBusy)) {
        this.emit(null, 'instance.recovery_failed', { error: messageOf(error) });
      }
    }
  }

  /**
   * Marks tasks that were mid-flight in a dead process as interrupted and
   * preserves their evidence. It never restarts or redispatches anything.
   */
  async recover(): Promise<RecoveryResult> {
    const busy = this.lock.holderIfBusy();
    if (busy) {
      return { status: 'busy', holder: busy, recovered: [], barrier: this.readBarrier() };
    }
    return this.withLock('recover', async () => {
      const stuck = this.store.listTasksByStatuses(RUNNING_STATUSES);
      const recovered: RecoveryResult['recovered'] = [];
      for (const row of stuck) {
        const uncertainPids = this.confirmTrackedProcessExits(row.id);
        const at = this.now().toISOString();
        const reason = `任务在 ${row.status} 阶段被中断；StarHelm 未自动续跑或重派`;
        // A file may have been flushed by the check when the host died, but the host
        // did not commit a result. Preserve it as diagnostics, never hash it as evidence.
        for (const check of this.store.listCheckRuns(row.id, row.attempt)) {
          if (check.status !== 'running') continue;
          this.store.updateCheckRun(check.id, {
            status: 'error',
            finished_at: at,
            log_sha256: null,
            error: 'host interrupted before confirming check completion',
          });
        }
        this.store.updateTask(row.id, {
          status: 'interrupted',
          outcome: 'interrupted',
          failure_code: ErrorCode.Interrupted,
          failure_reason: reason,
          finished_at: at,
          updated_at: at,
        });
        this.clearActiveTask(row.id);
        await this.writeReportSafely(row.id);
        this.emit(row.id, 'task.interrupted', {
          previousStatus: row.status,
          uncertainPids,
        });
        recovered.push({ taskId: row.id, previousStatus: row.status, uncertainPids });
      }

      for (const launch of this.unconfirmedLaunches()) {
        const taskId = launch.host?.taskId ?? 'unknown';
        const launchId = launch.host?.launchId ?? 'receipt-only';
        this.persistProcessBarrier(taskId, [],
          `launch ${launchId} has no bound exit receipt (${launch.reason}); new tasks and cleanup are blocked`);
        this.emit(taskId, 'instance.blocked', { launchId, reason: launch.reason });
      }

      const activeId = this.store.getMeta(ACTIVE_TASK_KEY);
      if (activeId) {
        const row = this.store.getTask(activeId);
        if (!row || isTerminal(row.status)) this.store.deleteMeta(ACTIVE_TASK_KEY);
      }
      this.refreshProcessBarrier();
      return { status: 'ok', recovered, barrier: this.readBarrier() };
    });
  }

  /**
   * Clears the "unconfirmed processes" barrier only after every registered
   * process tree for the interrupted task has a confirmed exit. Operator
   * confirmation does not replace a missing launcher completion record.
   */
  async resolveInterruption(
    taskId: string,
    options: { confirmProcessesStopped: boolean },
  ): Promise<TaskSnapshot> {
    if (!options || options.confirmProcessesStopped !== true) {
      fail(ErrorCode.InvalidInput, 'resolveInterruption requires confirmProcessesStopped: true');
    }
    return this.withLock(taskId, async () => {
      const row = this.mustGet(taskId);
      const barrier = this.readBarrier();
      if (row.status !== 'interrupted' && (!isTerminal(row.status) ||
          (barrier?.taskId !== taskId && this.processes.open(taskId).length === 0))) {
        fail(ErrorCode.TaskWrongState, `task has no process interruption to resolve (status ${row.status})`, {
          taskId,
          status: row.status,
        });
      }
      const unconfirmed = this.processes.reapExited(taskId);
      if (unconfirmed.length > 0) {
        fail(
          ErrorCode.ProcessUnconfirmed,
          'registered process trees still lack confirmed exit',
          { taskId, pids: unconfirmed.map((process) => process.pid) },
        );
      }
      this.assertNoUnconfirmedLaunches(taskId);
      if (barrier?.taskId === taskId) this.store.deleteMeta(BARRIER_KEY);
      this.emit(taskId, 'task.interruption_resolved', { taskId });
      return this.snapshot(taskId);
    });
  }

  // ---- cleanup ----------------------------------------------------------

  /**
   * Explicit only. Refuses to remove a worktree that still holds unsaved work,
   * and never deletes reports or evidence.
   */
  async cleanupTask(
    taskId: string,
    options: { confirm: boolean; deleteBranch?: boolean },
  ): Promise<CleanupResult> {
    if (!options || options.confirm !== true) {
      fail(ErrorCode.InvalidInput, 'cleanup requires confirm: true');
    }
    return this.withLock(taskId, async () => {
      const row = this.mustGet(taskId);
      if (!isTerminal(row.status)) {
        fail(ErrorCode.TaskWrongState, 'cancel the task before cleaning up its worktree', {
          taskId,
          status: row.status,
        });
      }
      const barrier = this.readBarrier();
      const unconfirmed = this.confirmTrackedProcessExits(taskId);
      if (barrier?.taskId === taskId || unconfirmed.length > 0) {
        fail(ErrorCode.ProcessUnconfirmed, 'confirm process exit before cleaning up this worktree', { taskId, pids: unconfirmed, barrier: this.readBarrier() });
      }
      this.assertNoUnconfirmedLaunches(taskId);
      const worktreePath = row.worktree_path;
      let worktreeRemoved = false;
      if (existsSync(worktreePath)) {
        const entries = await statusEntries(worktreePath);
        if (entries.length > 0) {
          fail(
            ErrorCode.WorktreeDirty,
            'refusing to remove a worktree with unsaved changes; commit, stash or discard them first',
            { taskId, worktreePath, entries: entries.slice(0, 50), count: entries.length },
          );
        }
        await removeTaskWorktree({ repoPath: row.repo_path, worktreePath });
        worktreeRemoved = true;
      }
      const ahead = await branchAheadCount(row.repo_path, row.base_sha, row.branch);
      let branchKept = true;
      if (options.deleteBranch === true) {
        if (ahead === null) {
          // Never delete a branch when its commit state is unknown.
          fail(
            ErrorCode.Internal,
            'cannot determine whether the task branch has commits; refusing to delete it',
            { taskId, branch: row.branch },
          );
        }
        if (ahead === 0) {
          await deleteBranch(row.repo_path, row.branch);
          branchKept = false;
        }
      }
      const reports = this.store
        .listArtifacts(taskId)
        .filter((artifact) => artifact.kind.startsWith('report.'))
        .map((artifact) => ({ kind: artifact.kind, path: artifact.path, sha256: artifact.sha256 }));
      for (const report of reports) {
        if (!existsSync(report.path)) {
          fail(ErrorCode.Internal, `report file is missing and will not be deleted: ${report.path}`, {
            taskId,
            path: report.path,
          });
        }
      }
      const at = this.now().toISOString();
      const cleanup = {
        at,
        worktreePath,
        worktreeRemoved,
        branch: row.branch,
        branchKept,
        branchCommitsAhead: ahead,
        reportsKept: reports,
      };
      this.store.updateTask(taskId, { cleanup_json: JSON.stringify(cleanup), updated_at: at });
      this.emit(taskId, 'task.cleanup', cleanup);
      return {
        taskId,
        worktreeRemoved,
        worktreePath,
        branch: row.branch,
        branchKept,
        branchCommitsAhead: ahead,
        reports,
      };
    });
  }

  // ---- reads ------------------------------------------------------------

  getTask(taskId: string): TaskSnapshot | null {
    const row = this.store.getTask(taskId);
    return row ? this.snapshotFromRow(row) : null;
  }

  listTasks(limit = 50): TaskSnapshot[] {
    return this.store.listTasks(limit).map((row) => this.snapshotFromRow(row));
  }

  /** History stays readable while another process holds the task lock. */
  history(limit = 50): HistoryEntry[] {
    return this.store.listTasks(limit).map((row) => {
      const task = this.snapshotFromRow(row);
      return { task, reports: task.reports };
    });
  }

  permissions(): IsolationStatus {
    return this.gate.status();
  }

  /**
   * Read-only review view (Issue #9): baseline, branch, worktree, file list,
   * line diff, check logs and Helm acceptance in one snapshot, plus a drift
   * probe between the captured snapshot and the live worktree. It never
   * modifies the workspace or Git state and carries no commit/push/merge path.
   */
  async getTaskReview(taskId: string): Promise<TaskReviewView> {
    const row = this.mustGet(taskId);
    const model = this.buildReportModel(row);
    return buildReviewView(model, { now: this.now });
  }

  /**
   * Run graph (Issue #10): the task's trajectory drawn strictly from persisted
   * events, with evidence links back to the plan, logs and acceptance. Planned
   * steps that never happened are listed separately, never drawn as executed.
   */
  getTaskRunGraph(taskId: string): RunGraph {
    const row = this.mustGet(taskId);
    return readRunGraph(this.store, row, this.now);
  }

  /**
   * 虚拟组织（Issue #12）：呈现层的角色定义与绑定。组织关系与一次任务实际
   * 发生的流程分开；调整绑定不授予任何底层执行权限——真实执行仍由任务审批
   * 与隔离闸门控制。
   */
  getOrganization(): Organization | null {
    return this.orgStore.load();
  }

  /** 没有用户定义时返回内置示例（Helm 协调 + 工程/测试/审阅分工）。 */
  describeOrganizationExample(): Organization {
    return exampleOrganization();
  }

  defineOrganization(input: unknown): Organization {
    const organization = normalizeOrganization(input);
    this.orgStore.save(organization);
    return organization;
  }

  async readReport(taskId: string): Promise<{
    taskId: string;
    markdownPath: string | null;
    jsonPath: string | null;
    markdown: string | null;
    json: ReportModel | null;
    artifacts: TaskSnapshot['artifacts'];
  }> {
    const row = this.mustGet(taskId);
    const snapshot = this.snapshotFromRow(row);
    const markdownPath = snapshot.reports.markdown;
    const jsonPath = snapshot.reports.json;
    return {
      taskId,
      markdownPath,
      jsonPath,
      markdown: markdownPath ? await readFile(markdownPath, 'utf8') : null,
      json: jsonPath ? parseJson<ReportModel | null>(await readFile(jsonPath, 'utf8'), null) : null,
      artifacts: snapshot.artifacts,
    };
  }

  close(): void {
    if (this.closed) return;
    if (this.runs.size > 0) {
      fail(
        ErrorCode.TaskWrongState,
        'cannot close StarHelm while a task is running; cancel it first',
        { running: [...this.runs.keys()] },
      );
    }
    this.closed = true;
    this.lock.release();
    try {
      this.store.close();
    } catch {
      // Closing twice is harmless.
    }
  }

  // ---- snapshot / report ------------------------------------------------

  private mustGet(taskId: string): TaskRow {
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      fail(ErrorCode.InvalidInput, 'taskId must be a non-empty string');
    }
    const row = this.store.getTask(taskId);
    if (!row) fail(ErrorCode.TaskNotFound, `task not found: ${taskId}`, { taskId });
    return row;
  }

  private snapshot(taskId: string): TaskSnapshot {
    return this.snapshotFromRow(this.mustGet(taskId));
  }

  private snapshotFromRow(row: TaskRow): TaskSnapshot {
    const checks = this.store.listChecks(row.id);
    const runs = this.store.listCheckRuns(row.id);
    const latestByCheck = new Map<string, CheckRunRow>();
    for (const run of runs) latestByCheck.set(run.check_id, run);
    const parsedPlan = row.plan_json
      ? parseJson<Record<string, unknown> | null>(row.plan_json, null)
      : null;
    const plan: PlanSnapshot | null =
      parsedPlan && row.plan_hash
        ? {
            planHash: row.plan_hash,
            objective: String(parsedPlan.objective ?? ''),
            scope: parsedPlan.scope as HelmScope,
            acceptanceCriteria: parsedPlan.acceptanceCriteria as import('./agents.js').AcceptanceCriterion[],
            ...(typeof parsedPlan.notes === 'string' ? { notes: parsedPlan.notes } : {}),
            ...(typeof parsedPlan.risk === 'string' ? { risk: parsedPlan.risk } : {}),
            checks: checks.map((check) => ({ ...check, commandLine: commandLineOf(check) })),
          }
        : null;
    const evidence = this.store.listEvidence(row.id).map((item) => {
      const payload = parseJson<{ files?: StatusEntry[]; shortStat?: string }>(
        item.files_json,
        {},
      );
      return {
        stage: item.stage,
        diffSha256: item.diff_sha256,
        files: payload.files ?? [],
        shortStat: payload.shortStat ?? '',
        capturedAt: item.captured_at,
        clean: item.clean === 1,
      };
    });
    const artifacts = this.store.listArtifacts(row.id).map((artifact) => ({
      kind: artifact.kind,
      path: artifact.path,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
    }));
    const reportFor = (kind: string): string | null => {
      const matches = artifacts.filter((artifact) => artifact.kind === kind);
      return matches.length > 0 ? matches[matches.length - 1].path : null;
    };
    const executorRaw = parseJson<ExecutorRecord | null>(row.executor_json, null);
    const acceptance = parseJson<import('./agents.js').HelmAcceptance | null>(row.acceptance_json, null);
    return {
      id: row.id,
      goal: row.goal,
      status: row.status,
      outcome: row.outcome,
      failure:
        row.failure_code && row.failure_reason
          ? { code: row.failure_code, reason: row.failure_reason }
          : null,
      repoPath: row.repo_path,
      baseSha: row.base_sha,
      branch: row.branch,
      worktreePath: row.worktree_path,
      artifactsDir: row.artifacts_dir,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      attempt: row.attempt,
      planHash: row.plan_hash,
      plan,
      approval: parseJson(row.approval_json, null),
      rejection: parseJson(row.rejection_json, null),
      checks: checks.map((check) => ({
        ...check,
        commandLine: commandLineOf(check),
        latestRun: latestByCheck.get(check.id) ?? null,
      })),
      evidence,
      executor: executorRaw,
      acceptance,
      artifacts,
      reports: { json: reportFor('report.json'), markdown: reportFor('report.md') },
      worktreeExists: existsSync(row.worktree_path),
      permissions: this.gate.status(),
    };
  }

  /**
   * Reports where the write boundary comes from. A delegated-sandbox launch
   * path confines the process tree and the working copy, but the payload
   * carries the sandbox — the report must say exactly that.
   */
  private describeBoundary(): ReportModel['boundary'] {
    const status = this.gate.status();
    const delegated = 'windows-job-object-delegated-sandbox';
    const claudeDelegated = status.byPurpose['claude-code-readonly'].mechanism === delegated ||
      status.byPurpose['claude-code-write'].mechanism === delegated;
    const codexDelegated = status.byPurpose['codex-readonly'].mechanism === delegated ||
      status.byPurpose['codex-write'].mechanism === delegated;
    if (!claudeDelegated && !codexDelegated) {
      return {
        source: 'starhelm-isolation',
        mechanism: status.byPurpose.checks.mechanism ?? null,
        writeEnforcedBy: 'StarHelm 的隔离闸门（AppContainer 受限令牌）',
        note: '写入范围由 StarHelm 自己施加的隔离机制限定。',
      };
    }
    if (claudeDelegated) {
      return {
        source: 'agent-sandbox',
        mechanism: delegated,
        writeEnforcedBy: 'Claude Code 受限工具与权限规则（--restricted + 批准范围规则）',
        note: 'StarHelm 以 Job 收敛进程树并保存本次启动的退出收据；Claude Code 写入范围由其受限模式与权限规则按批准范围施加，不宣称由 AppContainer 施加文件系统写限制。',
      };
    }
    return {
      source: 'agent-sandbox',
      mechanism: delegated,
      writeEnforcedBy: '载荷自身的沙箱（Codex CLI --sandbox read-only）',
      note: 'StarHelm 只收敛进程树（Job）并提供一次性工作副本，不对载荷施加文件系统写限制。',
    };
  }

  private async writeReportSafely(taskId: string): Promise<void> {
    try {
      await this.writeReport(taskId);
    } catch (error) {
      this.emit(taskId, 'task.report_failed', { error: messageOf(error) });
    }
  }

  private async writeReport(taskId: string): Promise<void> {
    const row = this.mustGet(taskId);
    const model = this.buildReportModel(row);
    const markdown = renderReportMarkdown(model);
    const json = JSON.stringify(model, null, 2);
    const jsonPath = path.join(row.artifacts_dir, 'report.json');
    const markdownPath = path.join(row.artifacts_dir, 'report.md');
    mkdirSync(row.artifacts_dir, { recursive: true });
    await writeFile(jsonPath, json, 'utf8');
    await writeFile(markdownPath, markdown, 'utf8');
    this.registerArtifact(taskId, 'report.json', jsonPath, sha256Hex(json), Buffer.byteLength(json, 'utf8'));
    this.registerArtifact(
      taskId,
      'report.md',
      markdownPath,
      sha256Hex(markdown),
      Buffer.byteLength(markdown, 'utf8'),
    );
    this.emit(taskId, 'task.report_written', { jsonPath, markdownPath });
  }

  private registerArtifact(
    taskId: string,
    kind: string,
    artifactPath: string,
    sha256: string,
    bytes: number | null = null,
  ): void {
    try {
      this.store.addArtifact({
        task_id: taskId,
        kind,
        path: artifactPath,
        sha256,
        bytes,
        created_at: this.now().toISOString(),
      });
    } catch {
      // Artifact indexing is secondary to the file itself.
    }
  }

  private buildReportModel(row: TaskRow): ReportModel {
    const snapshot = this.snapshotFromRow(row);
    const plan = snapshot.plan;
    const reportPlan: ReportPlan | null = plan
      ? {
          planHash: plan.planHash,
          objective: plan.objective,
          scope: plan.scope,
          acceptanceCriteria: plan.acceptanceCriteria,
          ...(plan.notes === undefined ? {} : { notes: plan.notes }),
          ...(plan.risk === undefined ? {} : { risk: plan.risk }),
        }
      : null;

    const reportChecks = snapshot.checks.map((check) => {
      const run = check.latestRun;
      return {
        id: check.id,
        title: check.title,
        commandLine: check.commandLine,
        required: check.required,
        status: run ? run.status : 'not_run',
        exitCode: run ? run.exit_code : null,
        timedOut: run ? run.timed_out === 1 : false,
        durationMs: run ? run.duration_ms : null,
        logPath: run ? run.log_path : null,
        logSha256: run ? run.log_sha256 : null,
        evidenceOk: Boolean(run && run.log_sha256 !== null && run.log_path && existsSync(run.log_path)
          && (run.status === 'passed' || run.status === 'failed' || run.status === 'timed_out')),
      };
    });
    const requiredChecks = reportChecks.filter((check) => check.required);
    const requiredPassed = requiredChecks.filter((check) => check.status === 'passed').length;
    const requiredFailed = requiredChecks.filter((check) => check.status === 'failed' || check.status === 'timed_out').length;
    const requiredUnverified = requiredChecks.length - requiredPassed - requiredFailed;

    const executorEvidence = snapshot.evidence.find((item) => item.stage === 'executor');
    const postCheckEvidence = snapshot.evidence.find((item) => item.stage === 'post_check');
    const baselineEvidence = snapshot.evidence.find((item) => item.stage === 'baseline');
    const diffArtifact = snapshot.artifacts
      .filter((artifact) => artifact.kind === 'diff.patch')
      .slice(-1)[0];

    const outcome =
      row.outcome ??
      (row.status === 'ready_for_review' ? 'passed' : row.status === 'unverified' ? 'unverified' : row.status);
    const reasons: string[] = [];
    if (row.failure_reason) reasons.push(row.failure_reason);
    if (outcome === 'passed') {
      reasons.push('全部必需检查通过，Helm 验收与最终 diff 一致');
    }
    if (outcome === 'unverified') {
      reasons.push('证据不足以证明任务完成，未标记为可供人工审阅');
    }

    const acceptance = snapshot.acceptance;
    const evidenceChain = {
      baselineClean: Boolean(baselineEvidence && baselineEvidence.clean),
      headUnchanged: row.failure_code !== ErrorCode.HistoryMutated && Boolean(executorEvidence),
      diffStable: Boolean(
        executorEvidence &&
          postCheckEvidence &&
          executorEvidence.diffSha256 === postCheckEvidence.diffSha256 &&
          row.failure_code !== ErrorCode.EvidenceDrift,
      ),
      acceptanceMatchesDiff: Boolean(
        acceptance &&
          postCheckEvidence &&
          acceptance.reviewedDiffSha256 === postCheckEvidence.diffSha256,
      ),
      requiredChecksPresent: requiredChecks.length > 0,
    };

    const unverifiedReason =
      outcome === 'unverified'
        ? row.failure_reason ?? '缺少足够的验证证据'
        : undefined;

    return {
      schemaVersion: 1,
      taskId: row.id,
      generatedAt: this.now().toISOString(),
      status: row.status,
      outcome,
      failure:
        row.failure_code && row.failure_reason
          ? { code: row.failure_code, reason: row.failure_reason }
          : null,
      goal: row.goal,
      repo: {
        path: row.repo_path,
        baseSha: row.base_sha,
        branch: row.branch,
        worktreePath: row.worktree_path,
        artifactsDir: row.artifacts_dir,
      },
      timeline: {
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        attempt: row.attempt,
      },
      plan: reportPlan,
      approval: snapshot.approval,
      rejection: snapshot.rejection,
      executor: snapshot.executor
        ? {
            kind: snapshot.executor.kind,
            exitCode: snapshot.executor.exitCode,
            startedAt: snapshot.executor.startedAt,
            finishedAt: snapshot.executor.finishedAt,
            ...(snapshot.executor.summary === undefined ? {} : { summary: snapshot.executor.summary }),
            ...(snapshot.executor.claimedChecks === undefined
              ? {}
              : { claimedChecks: snapshot.executor.claimedChecks }),
            ...(snapshot.executor.logPath === undefined ? {} : { logPath: snapshot.executor.logPath }),
            ...(snapshot.executor.error === undefined ? {} : { error: snapshot.executor.error }),
            trusted: false,
          }
        : null,
      checks: reportChecks,
      checkSummary: {
        total: reportChecks.length,
        required: requiredChecks.length,
        requiredPassed,
        requiredFailed,
        requiredUnverified,
        allRequiredPassed: requiredChecks.length > 0 && requiredPassed === requiredChecks.length,
        evidenceComplete: reportChecks.length > 0 && reportChecks.every((check) => check.evidenceOk),
        requiredPresent: requiredChecks.length > 0,
      },
      changes: executorEvidence
        ? {
            diffPath: diffArtifact ? diffArtifact.path : null,
            diffSha256: executorEvidence.diffSha256,
            postCheckDiffSha256: postCheckEvidence ? postCheckEvidence.diffSha256 : null,
            files: executorEvidence.files,
            shortStat: executorEvidence.shortStat,
            capturedAt: executorEvidence.capturedAt,
          }
        : null,
      acceptance,
      evidenceChain,
      outcomeReasons: reasons,
      preserved: {
        worktreeExists: snapshot.worktreeExists,
        note: '成功、失败与中断都保留现场；StarHelm 不会自动清理，也不自动 commit、push 或 merge。',
      },
      permissions: snapshot.permissions,
      boundary: this.describeBoundary(),
      ...(unverifiedReason === undefined ? {} : { unverifiedReason }),
    };
  }
}
