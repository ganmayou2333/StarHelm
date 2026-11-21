import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CheckExecutor, CheckRunContext, CheckRunResult } from '../../src/agents.js';
import type { CheckConfig } from '../../src/config.js';
import { ErrorCode, fail, messageOf } from '../../src/errors.js';

type Receipt = { version: 1; activeProcesses: 0; disposition: 'Exited' | 'TimedOut' | 'Cancelled'; exitCode: number | null };

function parseReceipt(text: string): Receipt {
  const record = JSON.parse(text) as Partial<Receipt> | null;
  if (!record || record.version !== 1 || record.activeProcesses !== 0 ||
      (record.disposition === 'Exited'
        ? !Number.isInteger(record.exitCode) || record.exitCode! < 0 || record.exitCode! > 0xffffffff
        : (record.disposition !== 'TimedOut' && record.disposition !== 'Cancelled') || record.exitCode !== null)) {
    throw new Error('invalid Windows Job completion receipt');
  }
  return record as Receipt;
}

/** Explicit test adapter only: a caller cannot select a command line, executable, or checkout. */
export class WindowsTaskFixture implements CheckExecutor {
  readonly kind = 'windows-appcontainer-task-fixture';

  constructor(private readonly root: string, private readonly onOutput?: (chunk: Buffer) => void) {}

  async run(check: CheckConfig, context: CheckRunContext): Promise<CheckRunResult> {
    const { taskId, logPath, signal } = context;
    const mode = check.args[0];
    const expected = path.join(this.root, 'instance', 'worktrees', taskId);
    if (process.platform !== 'win32' || process.arch !== 'x64' ||
        !/^sh-\d{8}t\d{6}z-[a-f0-9]{6}$/.test(taskId) ||
        path.resolve(context.worktreePath).toLowerCase() !== path.resolve(expected).toLowerCase() ||
        check.command !== 'starhelm-windows-fixture' || check.cwd !== '.' || check.args.length !== 1 ||
        (mode !== 'pass' && mode !== 'fail' && mode !== 'hold') || check.timeoutMs > 60_000) {
      fail(ErrorCode.PermissionUnverified, 'the Windows task fixture does not support this check');
    }
    if (signal.aborted) return { status: 'cancelled', exitCode: null, durationMs: 0 };

    const startedAt = performance.now();
    const bin = path.join(this.root, 'bin');
    const log = createWriteStream(logPath, { flags: 'wx' });
    const persisted = finished(log).then(() => null, (error: unknown) => messageOf(error));
    const child = spawn(path.join(bin, 'IsolationProbe.exe'), ['task-check', taskId, mode, String(check.timeoutMs)], {
      stdio: ['pipe', 'pipe', 'pipe'], cwd: bin, windowsHide: true, shell: false,
      env: { SystemRoot: process.env.SystemRoot, STARHELM_PROBE_FIXTURE_SECRET: 'host-only-canary' },
    });
    let launcherError: string | undefined;
    child.on('error', (error) => { launcherError ??= messageOf(error); });
    child.stdin.on('error', (error) => { launcherError ??= messageOf(error); });
    const stop = () => { if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end(); };
    log.on('error', stop);
    const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('error', (error) => { launcherError ??= messageOf(error); stop(); });
      stream.on('data', (chunk: Buffer) => {
        if (!log.destroyed && !log.write(chunk)) {
          stream.pause();
          const resume = () => {
            log.removeListener('drain', resume);
            log.removeListener('close', resume);
            stream.resume();
          };
          log.once('drain', resume);
          log.once('close', resume);
        }
        this.onOutput?.(chunk);
      });
    }
    let finish: ((code: number | null) => void) | undefined;
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (child.pid !== undefined) {
        finish = context.track(child.pid, `check:${check.id}`, { mode }, stop);
        this.onOutput?.(Buffer.from(`fixture launcher ${child.pid}\n`));
      }
      if (signal.aborted || log.destroyed) stop();
      else child.stdin.write('S');
    } catch (error) {
      launcherError = messageOf(error);
      stop();
    }

    // A second deadline is only a wedged-helper guard, not a successful check timeout.
    const guard = new AbortController();
    const wait = sleep(check.timeoutMs + 4000, 'unconfirmed' as const, { signal: guard.signal, ref: false })
      .catch(() => 'unconfirmed' as const);
    const code = await Promise.race([closed, wait]);
    guard.abort();
    signal.removeEventListener('abort', stop);
    if (code === 'unconfirmed') {
      stop();
      log.destroy();
      void closed.then((exit) => finish?.(exit));
      return { status: 'error', exitCode: null, durationMs: Math.round(performance.now() - startedAt), error: 'launcher exit unconfirmed' };
    }
    stop();
    finish?.(code);

    const receiptPath = path.join(bin, `${taskId}.receipt.json`);
    let receipt: Receipt | undefined;
    try {
      if (code !== 0) throw new Error(`launcher exit ${code}`);
      receipt = parseReceipt(await readFile(receiptPath, 'utf8'));
      await unlink(receiptPath);
    } catch (error) {
      launcherError ??= messageOf(error);
    }
    const exitCode = receipt?.exitCode ?? null;
    const status: CheckRunResult['status'] = launcherError || !receipt ? 'error'
      : receipt.disposition === 'Cancelled' ? 'cancelled'
      : receipt.disposition === 'TimedOut' ? 'timed_out'
      : exitCode === 0 ? 'passed' : 'failed';
    log.end(`\n# StarHelm fixture: status=${status}; exit=${exitCode ?? 'none'}; activeProcesses=${receipt?.activeProcesses ?? 'unconfirmed'}\n`);
    const logError = await persisted;
    return {
      status: logError ? 'error' : status, exitCode,
      durationMs: Math.round(performance.now() - startedAt),
      ...(!logError && !launcherError && receipt ? { logPath } : {}),
      ...(logError || launcherError ? { error: logError ?? launcherError } : {}),
    };
  }
}
