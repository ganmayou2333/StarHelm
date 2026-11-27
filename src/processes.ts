import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProcessRow, Store } from './db.js';
import { defaultIsAlive } from './lock.js';
import { isCompletionId, readCheckCompletion } from './check-completion.js';

const execFileAsync = promisify(execFile);

export interface SupervisedCheck {
  /**
   * Durable completion receipt id. Omit it when the bound launch receipt is the
   * durable proof for this process; the stop channel still works while live.
   */
  completionId?: string;
  /** Idempotent stop request via the live launcher channel, never a PID kill. */
  requestStop(): void;
}

export interface ProcessControl {
  isAlive(pid: number): boolean;
  /** Best-effort tree kill; must resolve even when the process is already gone. */
  killTree(pid: number): Promise<void>;
}

/**
 * Process boundaries are OS-specific. On Windows a single TerminateProcess does
 * not reach grandchildren, so a tree kill goes through taskkill /T. This is one
 * of the boundaries that still needs measurement on real Windows hosts; the
 * adapter is isolated here so a verified implementation can replace it.
 */
export class NodeProcessControl implements ProcessControl {
  isAlive(pid: number): boolean {
    return defaultIsAlive(pid);
  }

  async killTree(pid: number): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0) return;
    if (process.platform === 'win32') {
      try {
        await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 15_000,
        });
      } catch {
        // Already exited, or no permission to touch it. Liveness is re-checked
        // by the caller, which decides whether the instance stays blocked.
      }
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
}

/** Records every child process a task started so cancellation and crash
 * recovery can reason about what might still be running. */
export class ProcessRegistry {
  private readonly store: Store;
  private readonly control: ProcessControl;
  private readonly now: () => Date;
  private readonly ownedStops = new Map<number, () => void>();

  constructor(store: Store, control: ProcessControl, now: () => Date) {
    this.store = store;
    this.control = control;
    this.now = now;
  }

  track(taskId: string, pid: number, role: string, command: unknown, supervision?: SupervisedCheck): number {
    if (supervision?.completionId !== undefined && !isCompletionId(supervision.completionId)) {
      throw new Error('invalid supervised check completion ID');
    }
    const id = this.store.addProcess(taskId, pid, role, command, this.now().toISOString(), supervision?.completionId ?? null);
    if (supervision) this.ownedStops.set(id, () => supervision.requestStop());
    return id;
  }

  end(handle: number, exitCode: number | null): void {
    const row = this.store.getOpenProcess(handle);
    if (!row || (row.completion_id !== null && !this.hasCompletion(row))) return;
    this.close(row.id, exitCode);
  }

  private close(handle: number, exitCode: number | null): void {
    this.store.endProcess(handle, this.now().toISOString(), exitCode);
    this.ownedStops.delete(handle);
  }

  open(taskId?: string): ProcessRow[] {
    return this.store.listOpenProcesses(taskId);
  }

  private hasCompletion(row: ProcessRow): boolean {
    if (row.completion_id === null) return false;
    return readCheckCompletion(path.dirname(this.store.dbPath), row.completion_id, row.task_id, row.pid) !== null;
  }

  /** A supervised process stays open until its launcher proves the Job was drained. */
  reapExited(taskId?: string): ProcessRow[] {
    const survivors: ProcessRow[] = [];
    for (const row of this.open(taskId)) {
      const confirmed = row.completion_id !== null ? this.hasCompletion(row) : !this.control.isAlive(row.pid);
      if (confirmed) this.close(row.id, null);
      else survivors.push(row);
    }
    return survivors;
  }

  async killOpen(taskId?: string): Promise<{ attempted: number; unconfirmed: number[] }> {
    const open = this.open(taskId);
    for (const row of open) {
      const stop = this.ownedStops.get(row.id);
      if (stop) {
        // A live stop channel exists: ask the launcher to wind down and write
        // its own bound closed receipt instead of killing the tree outright.
        stop();
      } else if (this.control.isAlive(row.pid)) {
        await this.control.killTree(row.pid);
      }
    }
    return { attempted: open.length, unconfirmed: this.reapExited(taskId).map(({ pid }) => pid) };
  }
}
