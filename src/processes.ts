import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProcessRow, Store } from './db.js';
import { defaultIsAlive } from './lock.js';

const execFileAsync = promisify(execFile);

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

  track(taskId: string, pid: number, role: string, command: unknown, stop?: () => void): number {
    const id = this.store.addProcess(taskId, pid, role, command, this.now().toISOString());
    if (stop) this.ownedStops.set(id, stop);
    return id;
  }

  end(handle: number, exitCode: number | null): void {
    this.store.endProcess(handle, this.now().toISOString(), exitCode);
    this.ownedStops.delete(handle);
  }

  open(taskId?: string): ProcessRow[] {
    return this.store.listOpenProcesses(taskId);
  }

  /** Live processes among the still-open registrations for a task. */
  alive(taskId?: string): ProcessRow[] {
    return this.open(taskId).filter((row) => this.control.isAlive(row.pid));
  }

  /** Close only rows whose registered PID is no longer alive; keep survivors for recovery. */
  reapExited(taskId?: string): ProcessRow[] {
    const survivors: ProcessRow[] = [];
    for (const row of this.open(taskId)) {
      if (this.control.isAlive(row.pid)) survivors.push(row);
      else this.end(row.id, null);
    }
    return survivors;
  }

  async killOpen(taskId?: string): Promise<{ attempted: number; stillAlive: number[] }> {
    const open = this.open(taskId);
    for (const row of open) {
      if (!this.control.isAlive(row.pid)) continue;
      const stop = this.ownedStops.get(row.id);
      if (stop) stop();
      else await this.control.killTree(row.pid);
    }
    return { attempted: open.length, stillAlive: this.reapExited(taskId).map(({ pid }) => pid) };
  }
}
