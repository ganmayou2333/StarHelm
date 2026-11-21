import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AcceptanceCriterion,
  CheckExecutor,
  CheckRunContext,
  CheckRunResult,
  CheckRunStatus,
  ExecutionAgent,
  ExecutorContext,
  ExecutorRequest,
  ExecutorResult,
  HelmAcceptRequest,
  HelmAcceptance,
  HelmAgent,
  HelmCallContext,
  HelmDraft,
  HelmDraftRequest,
} from '../agents.js';

/**
 * These are test doubles. They are NOT isolation: they never claim to prove a
 * sandbox boundary, which is why tests can use them while the real Codex and
 * local-check adapters keep refusing to run.
 */

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

export function writeWorktreeFile(worktreePath: string, relativePath: string, content: string): void {
  const target = path.join(worktreePath, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

export type DraftHandler = (request: HelmDraftRequest) => unknown | Promise<unknown>;
export type AcceptHandler = (request: HelmAcceptRequest) => unknown | Promise<unknown>;

export function defaultDraft(request: HelmDraftRequest): HelmDraft {
  return {
    objective: request.goal,
    scope: { allowedPaths: ['**'], deniedPaths: [] },
    acceptanceCriteria: [
      { id: 'ac-1', description: 'the requested change is implemented' },
      { id: 'ac-2', description: 'formal checks pass' },
    ],
    risk: 'low',
  };
}

export function defaultAcceptance(request: HelmAcceptRequest): HelmAcceptance {
  return {
    approved: true,
    reasons: ['changes match the acceptance criteria and all required checks passed'],
    reviewedDiffSha256: request.changes.diffSha256,
    criteria: request.draft.acceptanceCriteria.map((criterion) => ({
      id: criterion.id,
      satisfied: true,
    })),
  };
}

export class FakeHelm implements HelmAgent {
  readonly kind = 'fake-helm';
  readonly draftCalls: HelmDraftRequest[] = [];
  readonly acceptCalls: HelmAcceptRequest[] = [];
  private draftHandler: DraftHandler;
  private acceptHandler: AcceptHandler;

  constructor(options: { draft?: DraftHandler; accept?: AcceptHandler } = {}) {
    this.draftHandler = options.draft ?? defaultDraft;
    this.acceptHandler = options.accept ?? defaultAcceptance;
  }

  setDraft(handler: DraftHandler): this {
    this.draftHandler = handler;
    return this;
  }

  setAccept(handler: AcceptHandler): this {
    this.acceptHandler = handler;
    return this;
  }

  async draft(request: HelmDraftRequest, _context: HelmCallContext): Promise<unknown> {
    this.draftCalls.push(request);
    return this.draftHandler(request);
  }

  async accept(request: HelmAcceptRequest, _context: HelmCallContext): Promise<unknown> {
    this.acceptCalls.push(request);
    return this.acceptHandler(request);
  }
}

export interface FakeExecutorOptions {
  write?: (context: {
    worktreePath: string;
    request: ExecutorRequest;
    context: ExecutorContext;
  }) => void | Promise<void>;
  delayMs?: number;
  exitCode?: number | null;
  claimedChecks?: string[];
  summary?: string;
  honorSignal?: boolean;
  onRun?: (request: ExecutorRequest, context: ExecutorContext) => void | Promise<void>;
}

export class FakeExecutor implements ExecutionAgent {
  readonly kind = 'fake-executor';
  readonly calls: ExecutorRequest[] = [];
  starts = 0;
  aborts = 0;
  private readonly options: FakeExecutorOptions;

  constructor(options: FakeExecutorOptions = {}) {
    this.options = options;
  }

  async run(request: ExecutorRequest, context: ExecutorContext): Promise<ExecutorResult> {
    this.calls.push(request);
    this.starts += 1;
    const startedAt = new Date().toISOString();
    try {
      if (this.options.onRun) await this.options.onRun(request, context);
      if (this.options.write) {
        await this.options.write({ worktreePath: request.worktreePath, request, context });
      }
      if ((this.options.delayMs ?? 0) > 0) {
        await sleep(this.options.delayMs ?? 0, this.options.honorSignal === false ? undefined : context.signal);
      }
    } catch (error) {
      if (context.signal.aborted) this.aborts += 1;
      throw error;
    }
    return {
      exitCode: this.options.exitCode === undefined ? 0 : this.options.exitCode,
      startedAt,
      finishedAt: new Date().toISOString(),
      ...(this.options.summary === undefined ? {} : { summary: this.options.summary }),
      ...(this.options.claimedChecks === undefined
        ? {}
        : { claimedChecks: this.options.claimedChecks }),
    };
  }
}

export interface FakeCheckBehavior {
  status?: CheckRunStatus;
  exitCode?: number | null;
  delayMs?: number;
  skipLog?: boolean;
  logText?: string;
  after?: (context: CheckRunContext) => void | Promise<void>;
}

export class FakeCheckExecutor implements CheckExecutor {
  readonly kind = 'fake-check';
  readonly calls: Array<{ checkId: string; worktreePath: string }> = [];
  readonly behaviors = new Map<string, FakeCheckBehavior>();

  constructor(behaviors: Record<string, FakeCheckBehavior> = {}) {
    for (const [id, behavior] of Object.entries(behaviors)) this.behaviors.set(id, behavior);
  }

  set(checkId: string, behavior: FakeCheckBehavior): this {
    this.behaviors.set(checkId, behavior);
    return this;
  }

  async run(
    check: { id: string; title: string; command: string; args: string[]; cwd: string; required: boolean; timeoutMs: number },
    context: CheckRunContext,
  ): Promise<CheckRunResult> {
    this.calls.push({ checkId: check.id, worktreePath: context.worktreePath });
    const behavior = this.behaviors.get(check.id) ?? {};
    const startedMs = Date.now();
    if ((behavior.delayMs ?? 0) > 0) await sleep(behavior.delayMs ?? 0, context.signal);
    if (behavior.after) await behavior.after(context);

    const exitCode = behavior.exitCode === undefined ? 0 : behavior.exitCode;
    const status: CheckRunStatus = behavior.status ?? (exitCode === 0 ? 'passed' : 'failed');

    if (!behavior.skipLog) {
      mkdirSync(path.dirname(context.logPath), { recursive: true });
      writeFileSync(
        context.logPath,
        behavior.logText ?? `# fake check ${check.id}\n# status: ${status}\n# exitCode: ${exitCode}\n`,
        'utf8',
      );
    }

    return {
      status,
      exitCode,
      durationMs: Date.now() - startedMs,
      ...(behavior.skipLog ? {} : { logPath: context.logPath }),
    };
  }
}

export type { AcceptanceCriterion };
