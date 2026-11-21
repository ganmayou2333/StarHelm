import { createWriteStream } from 'node:fs';
import path from 'node:path';
import type {
  CheckExecutor,
  ExecutionAgent,
  ExecutorContext,
  ExecutorRequest,
  ExecutorResult,
  HelmAcceptRequest,
  HelmAgent,
  HelmCallContext,
  HelmDraftRequest,
} from './agents.js';
import { ErrorCode, fail, messageOf } from './errors.js';
import { PermissionGate } from './permissions.js';
import type { ProcessControl } from './processes.js';

export type CodexMode = 'read-only' | 'workspace-write';

export interface CodexCliOptions {
  executable?: string;
  model?: string;
  extraArgs?: string[];
}

const FORBIDDEN_EXTRA_ARGS = [
  '--dangerously-bypass-approvals-and-sandbox',
  '--full-auto',
  '--yolo',
  '--dangerously-bypass-hook-trust',
];

function assertSafeExtraArgs(extraArgs: string[] | undefined): void {
  if (!extraArgs) return;
  for (const arg of extraArgs) {
    if (FORBIDDEN_EXTRA_ARGS.includes(arg) || arg.includes('danger-full-access')) {
      fail(ErrorCode.InvalidInput, `refusing unsafe Codex argument: ${arg}`, { arg });
    }
  }
}

/**
 * Builds the Codex CLI invocation.
 *
 * - Read-only Helm calls use `--sandbox read-only`.
 * - The write-capable execution agent uses `--sandbox workspace-write` and
 *   explicitly disables command network access, so "Codex may reach the model
 *   service" does not silently become "commands run by the agent may use the
 *   network".
 *
 * Flag names are pinned here so they can be audited against the installed Codex
 * version before this adapter is enabled. It is intentionally not exercised in
 * tests: Codex is not installed, and the permission boundary is unverified.
 */
export function buildCodexArgs(
  mode: CodexMode,
  options: { workdir: string; prompt: string; model?: string; extraArgs?: string[] },
): string[] {
  assertSafeExtraArgs(options.extraArgs);
  const args: string[] = ['exec', '--sandbox', mode, '--cd', path.resolve(options.workdir), '--json'];
  if (mode === 'workspace-write') {
    args.push('-c', 'sandbox_workspace_write.network_access=false');
  }
  if (options.model) args.push('--model', options.model);
  if (options.extraArgs) args.push(...options.extraArgs);
  // Passed as the final positional argument; prompts are small and bounded by
  // the task brief, so they stay well under the Windows command-line limit.
  args.push(options.prompt);
  return args;
}

interface CodexCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

class CodexCliTransport {
  private readonly gate: PermissionGate;
  private readonly options: CodexCliOptions;
  private readonly control: ProcessControl;
  private readonly executable: string;

  constructor(options: {
    gate: PermissionGate;
    control: ProcessControl;
    cli?: CodexCliOptions;
  }) {
    this.gate = options.gate;
    this.control = options.control;
    this.options = options.cli ?? {};
    this.executable = this.options.executable ?? 'codex';
  }

  async run(params: {
    purpose: 'codex-readonly' | 'codex-write';
    mode: CodexMode;
    workdir: string;
    prompt: string;
    signal: AbortSignal;
    logPath?: string;
    track?: (pid: number, role: string, command?: unknown) => (exitCode: number | null) => void;
  }): Promise<CodexCommandResult> {
    // Guard first: no bound, implemented enforcement means no spawn, ever. An
    // attestation file records a measurement but cannot authorise this call.
    const enforcement = this.gate.requireEnforcement(params.purpose);
    const args = buildCodexArgs(params.mode, {
      workdir: params.workdir,
      prompt: params.prompt,
      ...(this.options.model === undefined ? {} : { model: this.options.model }),
      ...(this.options.extraArgs === undefined ? {} : { extraArgs: this.options.extraArgs }),
    });

    const log = params.logPath
      ? createWriteStream(params.logPath, { flags: 'w' })
      : null;
    const writeLog = (text: string): void => {
      if (log && !log.destroyed) log.write(text);
    };
    const startedAt = new Date().toISOString();
    writeLog(`# Codex CLI (${params.mode})\n# started: ${startedAt}\n# args: ${JSON.stringify(args.slice(0, -1))}\n\n`);

    const child = enforcement.spawn(this.executable, args, {
      cwd: params.workdir,
      env: { ...process.env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });

    let finish: ((exitCode: number | null) => void) | null = null;
    if (typeof child.pid === 'number' && params.track) {
      finish = params.track(child.pid, `codex:${params.mode}`, { executable: this.executable, mode: params.mode });
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => {
      out.push(chunk);
      writeLog(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      err.push(chunk);
      writeLog(chunk.toString('utf8'));
    });

    const abort = (): void => {
      if (typeof child.pid === 'number') void this.control.killTree(child.pid);
    };
    params.signal.addEventListener('abort', abort, { once: true });

    const closed = await new Promise<CodexCommandResult>((resolve) => {
      child.once('error', (error) => {
        writeLog(`\n# spawn error: ${messageOf(error)}\n`);
        resolve({ code: null, stdout: '', stderr: messageOf(error) });
      });
      child.once('close', (code) => {
        resolve({
          code,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        });
      });
    });
    params.signal.removeEventListener('abort', abort);
    if (finish) finish(closed.code);
    writeLog(`\n# exit code: ${closed.code === null ? 'none' : closed.code}\n`);
    if (log) {
      await new Promise<void>((resolve) => log.end(() => resolve()));
    }
    return closed;
  }
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        // Fall through to the typed error.
      }
    }
  }
  fail(ErrorCode.HelmCallFailed, 'Codex output did not contain a JSON object', {
    preview: text.slice(0, 500),
  });
}

function draftPrompt(request: HelmDraftRequest): string {
  return [
    'You are Helm, the read-only planning agent of StarHelm. Do not modify files.',
    'Produce one structured task brief for the execution agent.',
    'Return ONLY a JSON object with this exact shape and no markdown fences:',
    '{"objective":string,"scope":{"allowedPaths":string[],"deniedPaths":string[]},',
    '"acceptanceCriteria":[{"id":string,"description":string}],"notes"?:string,"risk"?:"low"|"medium"|"high"}',
    'allowedPaths are repository-relative globs or directories; never use absolute paths or "..".',
    'Formal checks below are fixed by local configuration; you cannot change them.',
    '',
    JSON.stringify(request, null, 2),
  ].join('\n');
}

function acceptPrompt(request: HelmAcceptRequest): string {
  return [
    'You are Helm, the read-only acceptance agent of StarHelm. Do not modify files.',
    'Judge the task using ONLY the evidence below. The execution agent self-report is not evidence.',
    'Return ONLY a JSON object with this exact shape and no markdown fences:',
    '{"approved":boolean,"reasons":string[],"reviewedDiffSha256":string,',
    '"criteria":[{"id":string,"satisfied":boolean,"note"?:string}],"notes"?:string}',
    `reviewedDiffSha256 MUST be exactly "${request.changes.diffSha256}".`,
    'Assess every criterion exactly once. Only approve when all criteria are satisfied and all required checks passed.',
    '',
    JSON.stringify(request, null, 2),
  ].join('\n');
}

/**
 * Helm over the Codex CLI. Each call is a fresh process: no session is reused
 * across draft and acceptance, so a stale conversational context cannot leak
 * into the acceptance decision.
 */
export class CodexCliHelm implements HelmAgent {
  readonly kind = 'codex-cli';
  private readonly transport: CodexCliTransport;

  constructor(options: { gate: PermissionGate; control: ProcessControl; cli?: CodexCliOptions }) {
    this.transport = new CodexCliTransport(options);
  }

  async draft(request: HelmDraftRequest, context: HelmCallContext): Promise<unknown> {
    const result = await this.transport.run({
      purpose: 'codex-readonly',
      mode: 'read-only',
      workdir: request.repo.path,
      prompt: draftPrompt(request),
      signal: context.signal,
    });
    if (result.code !== 0) {
      fail(ErrorCode.HelmCallFailed, `Codex draft call exited with code ${result.code}`, {
        stderr: result.stderr.slice(0, 2000),
      });
    }
    return extractJsonObject(result.stdout);
  }

  async accept(request: HelmAcceptRequest, context: HelmCallContext): Promise<unknown> {
    const result = await this.transport.run({
      purpose: 'codex-readonly',
      mode: 'read-only',
      workdir: request.repo.path,
      prompt: acceptPrompt(request),
      signal: context.signal,
    });
    if (result.code !== 0) {
      fail(ErrorCode.HelmCallFailed, `Codex acceptance call exited with code ${result.code}`, {
        stderr: result.stderr.slice(0, 2000),
      });
    }
    return extractJsonObject(result.stdout);
  }
}

/**
 * Write-capable execution agent over Codex CLI. It shares no session with Helm.
 * It has no plain-subprocess path: spawning requires an enforcement-bound launch
 * path that is implemented and attested, and this build ships none.
 */
export class CodexCliExecutor implements ExecutionAgent {
  readonly kind = 'codex-cli';
  private readonly gate: PermissionGate;
  private readonly transport: CodexCliTransport;

  constructor(options: { gate: PermissionGate; control: ProcessControl; cli?: CodexCliOptions }) {
    this.gate = options.gate;
    this.transport = new CodexCliTransport(options);
  }

  async run(request: ExecutorRequest, context: ExecutorContext): Promise<ExecutorResult> {
    this.gate.assert('codex-write');
    const startedAt = new Date().toISOString();
    const result = await this.transport.run({
      purpose: 'codex-write',
      mode: 'workspace-write',
      workdir: request.worktreePath,
      prompt: request.prompt,
      signal: context.signal,
      logPath: context.logPath,
      track: context.track,
    });
    return {
      exitCode: result.code,
      startedAt,
      finishedAt: new Date().toISOString(),
      ...(context.logPath ? { logPath: context.logPath } : {}),
      ...(result.code === 0 ? {} : { error: result.stderr.slice(0, 2000) }),
    };
  }
}

export type { CheckExecutor };
