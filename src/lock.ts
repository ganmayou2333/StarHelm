import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { ErrorCode, fail } from './errors.js';

export interface LockHolder {
  instanceId: string;
  pid: number;
  taskId: string;
  acquiredAt: string;
  host: string;
}

export interface InstanceLockOptions {
  instanceId: string;
  pid?: number;
  now?: () => Date;
  isAlive?: (pid: number) => boolean;
}

/** An open lock is only considered stale when its owning OS process is gone. */
export function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // EPERM means the process exists but belongs to someone else.
    return code === 'EPERM';
  }
}

/**
 * Cross-process mutex for one StarHelm instance data directory.
 *
 * It is a file, not an in-memory flag, so a second OS process is refused while
 * another process owns the instance. Saying "busy" requires proof that the
 * owning process is alive; an unreadable or empty lock file is treated as
 * "cannot confirm" and blocks rather than guessing.
 */
export class InstanceLock {
  readonly lockPath: string;
  private readonly instanceId: string;
  private readonly pid: number;
  private readonly now: () => Date;
  private readonly isAlive: (pid: number) => boolean;
  private held = false;

  constructor(lockPath: string, options: InstanceLockOptions) {
    this.lockPath = path.resolve(lockPath);
    this.instanceId = options.instanceId;
    this.pid = options.pid ?? process.pid;
    this.now = options.now ?? (() => new Date());
    this.isAlive = options.isAlive ?? defaultIsAlive;
  }

  /** Returns the current holder, or null when the file is absent. */
  readHolder(): LockHolder | null {
    let text: string;
    try {
      text = readFileSync(this.lockPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      fail(ErrorCode.LockUncertain, `cannot read lock file ${this.lockPath}`, {
        lockPath: this.lockPath,
        cause: String(error),
      });
    }
    if (text.trim() === '') {
      fail(ErrorCode.LockUncertain, `lock file ${this.lockPath} is empty; cannot confirm whether an old process is still running`, {
        lockPath: this.lockPath,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      fail(ErrorCode.LockUncertain, `lock file ${this.lockPath} is unreadable; cannot confirm whether an old process is still running`, {
        lockPath: this.lockPath,
      });
    }
    const holder = parsed as Partial<LockHolder>;
    if (
      typeof holder.pid !== 'number' ||
      typeof holder.instanceId !== 'string' ||
      typeof holder.taskId !== 'string'
    ) {
      fail(ErrorCode.LockUncertain, `lock file ${this.lockPath} is malformed; cannot confirm whether an old process is still running`, {
        lockPath: this.lockPath,
      });
    }
    return {
      instanceId: holder.instanceId,
      pid: holder.pid,
      taskId: holder.taskId,
      acquiredAt: typeof holder.acquiredAt === 'string' ? holder.acquiredAt : '',
      host: typeof holder.host === 'string' ? holder.host : '',
    };
  }

  /** Non-throwing convenience for "is another live process holding the lock?". */
  holderIfBusy(): LockHolder | null {
    let holder: LockHolder | null;
    try {
      holder = this.readHolder();
    } catch {
      const probe: LockHolder = {
        instanceId: 'unknown',
        pid: -1,
        taskId: 'unknown',
        acquiredAt: '',
        host: '',
      };
      return probe;
    }
    if (!holder) return null;
    if (holder.instanceId === this.instanceId) return null;
    return this.isAlive(holder.pid) ? holder : null;
  }

  acquire(taskId: string): void {
    if (this.held) return;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const holder = this.tryCreate(taskId);
      if (holder === 'created') {
        this.held = true;
        return;
      }
      // Lock file already exists: decide busy vs stale.
      const current = this.readHolder();
      if (current && this.isAlive(current.pid) && current.instanceId !== this.instanceId) {
        fail(ErrorCode.TaskBusy, `StarHelm instance is busy with task ${current.taskId}`, {
          lockPath: this.lockPath,
          holder: current,
        });
      }
      if (current && current.instanceId === this.instanceId) {
        // Re-entrant call from this instance; keep ownership.
        this.held = true;
        return;
      }
      // Stale: process is gone. Remove and retry. Never steal from a live owner.
      try {
        unlinkSync(this.lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          fail(ErrorCode.LockUncertain, `cannot clear stale lock file ${this.lockPath}`, {
            lockPath: this.lockPath,
            cause: String(error),
          });
        }
      }
    }
    fail(ErrorCode.TaskBusy, 'could not acquire the StarHelm instance lock', { lockPath: this.lockPath });
  }

  private tryCreate(taskId: string): 'created' | 'exists' {
    let fd: number;
    try {
      fd = openSync(this.lockPath, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
      fail(ErrorCode.LockUncertain, `cannot create lock file ${this.lockPath}`, {
        lockPath: this.lockPath,
        cause: String(error),
      });
    }
    const holder: LockHolder = {
      instanceId: this.instanceId,
      pid: this.pid,
      taskId,
      acquiredAt: this.now().toISOString(),
      host: process.env.COMPUTERNAME ?? 'local',
    };
    try {
      writeSync(fd, JSON.stringify(holder));
    } finally {
      closeSync(fd);
    }
    return 'created';
  }

  /** Releases only when this instance owns the file. */
  release(): void {
    if (!this.held) return;
    this.held = false;
    try {
      const holder = this.readHolder();
      if (holder && holder.instanceId === this.instanceId) unlinkSync(this.lockPath);
    } catch {
      // A corrupt lock is left in place on purpose; recovery reports it instead
      // of silently deleting evidence of an uncertain old process.
    }
  }

  get isHeld(): boolean {
    return this.held;
  }

  /** Test/diagnostic helper: does the lock file exist at all? */
  exists(): boolean {
    try {
      statSync(this.lockPath);
      return true;
    } catch {
      return false;
    }
  }
}
