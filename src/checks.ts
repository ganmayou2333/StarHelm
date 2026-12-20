import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { CheckExecutor, CheckRunContext, CheckRunResult } from './agents.js';
import { commandLineOf, type CheckConfig } from './config.js';
import { messageOf } from './errors.js';
import { requestCancelLaunch } from './windows-launcher.js';
import { redact } from './hub/adapters/claude-code/redact.js';
import { RedactedLogSink } from './redact-log.js';
import type { PermissionGate } from './permissions.js';
import type { ProcessControl, ProcessRegistry } from './processes.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * Runs a formal check as an independent child process, streaming its output into
 * StarHelm's own log file. It can only spawn through an enforcement-bound launch
 * path; this build ships none, so it refuses before creating a log or starting a
 * process. An attestation file alone is never sufficient.
 */
export class LocalCheckExecutor implements CheckExecutor {
  readonly kind = 'local-process';
  private readonly gate: PermissionGate;
  private readonly processes: ProcessRegistry;
  private readonly control: ProcessControl;
  private readonly now: () => Date;
  private readonly killGraceMs: number;

  constructor(options: {
    gate: PermissionGate;
    processes: ProcessRegistry;
    control: ProcessControl;
    now: () => Date;
    killGraceMs?: number;
  }) {
    this.gate = options.gate;
    this.processes = options.processes;
    this.control = options.control;
    this.now = options.now;
    this.killGraceMs = options.killGraceMs ?? 10_000;
  }

  async run(check: CheckConfig, context: CheckRunContext): Promise<CheckRunResult> {
    // Refuse before spawning anything. This returns only when a real enforcing
    // launch path is bound, and this build ships none: an attestation file by
    // itself can never reach the spawn below.
    const enforcement = this.gate.requireEnforcement('checks');
    if (context.signal.aborted) {
      return { status: 'cancelled', exitCode: null, durationMs: 0 };
    }
    mkdirSync(path.dirname(context.logPath), { recursive: true });

    const startedAt = this.now();
    // Decode and redact the complete stream before any byte reaches the log:
    // a secret value or a UTF-8 character can cross chunk boundaries.
    const logSink = new RedactedLogSink(context.logPath, redact);
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const write = (text: string, channel: 'head' | 'stdout' | 'stderr' | 'tail' = 'head'): void => {
      logSink.write(channel, text);
    };
    write('# StarHelm formal check\n');
    write(`# id: ${check.id}\n`);
    write(`# title: ${check.title}\n`);
    write(`# required: ${check.required}\n`);
    write(`# command: ${commandLineOf(check)}\n`);
    write(`# cwd: ${path.join(context.worktreePath, check.cwd)}\n`);
    write(`# started: ${startedAt.toISOString()}\n\n`);

    let exitCode: number | null = null;
    let timedOut = false;
    let cancelled = false;
    let spawnError: string | null = null;
    let exitObserved = false;

    const child = enforcement.spawn(check.command, check.args, {
      cwd: path.join(context.worktreePath, check.cwd),
      env: {
        STARHELM_TASK_ID: context.taskId,
        STARHELM_CHECK_ID: check.id,
      },
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const pid = child.pid;
    let finishHandle: ((code: number | null) => void) | null = null;
    child.stdout?.on('data', (chunk: Buffer) => write(stdoutDecoder.write(chunk), 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => write(stderrDecoder.write(chunk), 'stderr'));

    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const kill = (): void => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (typeof pid === 'number') void this.control.killTree(pid);
    };
    // Give the launcher a chance to write its own closed receipt (with the real
    // disposition) before the tree is killed outright. The reason travels with
    // the request so a check timeout is not recorded as an operator cancel.
    const requestGracefulStop = (reason: 'cancel' | 'timeout' = 'cancel'): void => {
      if (killTimer) return;
      requestCancelLaunch(child, reason);
      killTimer = setTimeout(kill, Math.min(this.killGraceMs, 10_000));
    };

    const closed = new Promise<{ code: number | null }>((resolve) => {
      child.once('error', (error) => {
        spawnError = messageOf(error);
        resolve({ code: null });
      });
      child.once('close', (code) => {
        exitObserved = true;
        finishHandle?.(code);
        resolve({ code });
      });
    });

    const clearStopTimer = (): void => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
    };
    void closed.then(clearStopTimer);
    const abortHandler = (): void => {
      cancelled = true;
      requestGracefulStop('cancel');
    };
    if (typeof pid === 'number') {
      try {
        // The stop channel must be durable before the launch can arm: a cancel
        // that arrives later goes through the sentinel, not a tree kill.
        finishHandle = context.track(pid, `check:${check.id}`, {
          command: check.command,
          args: check.args,
        }, { requestStop: requestGracefulStop });
      } catch (error) {
        requestGracefulStop();
        try { await Promise.race([closed, delay(this.killGraceMs + 15_000)]); }
        finally { write(stdoutDecoder.end(), 'stdout'); write(stderrDecoder.end(), 'stderr'); await logSink.end(); }
        throw error;
      }
    }
    context.signal.addEventListener('abort', abortHandler, { once: true });

    if (context.signal.aborted) abortHandler();

    const timeoutTimer = setTimeout(() => {
      if (exitObserved) return;
      timedOut = true;
      requestGracefulStop('timeout');
    }, check.timeoutMs);

    const raced = await Promise.race([
      closed,
      delay(check.timeoutMs + this.killGraceMs).then(() => ({ code: null, stuck: true as const })),
    ]);
    exitCode = raced.code;
    clearTimeout(timeoutTimer);
    context.signal.removeEventListener('abort', abortHandler);

    if ('stuck' in raced && raced.stuck) {
      kill();
      spawnError ??= 'child process did not exit after the kill signal';
    }
    if (!exitObserved && typeof pid === 'number') {
      // The close event may arrive slightly later; ask the OS once more.
      if (this.control.isAlive(pid)) spawnError ??= 'child process is still running';
    }

    const durationMs = Math.max(0, this.now().getTime() - startedAt.getTime());
    let status: CheckRunResult['status'];
    if (cancelled) status = 'cancelled';
    else if (spawnError) status = 'error';
    else if (timedOut) status = 'timed_out';
    else if (exitCode === 0) status = 'passed';
    else status = 'failed';

    write(stdoutDecoder.end(), 'stdout');
    write(stderrDecoder.end(), 'stderr');
    write(`\n# exit code: ${exitCode === null ? 'none' : exitCode}\n`, 'tail');
    write(`# duration_ms: ${durationMs}\n`, 'tail');
    write(`# status: ${status}\n`, 'tail');
    if (spawnError) write(`# error: ${spawnError}\n`, 'tail');
    if (timedOut) write(`# timed out after ${check.timeoutMs}ms\n`, 'tail');

    await logSink.end();

    return {
      status,
      exitCode,
      durationMs,
      ...(exitObserved ? { logPath: context.logPath } : {}),
      ...(spawnError ? { error: spawnError } : {}),
    };
  }
}
