import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';

export type CheckCompletion = {
  version: 1;
  activeProcesses: 0;
  disposition: 'Exited' | 'TimedOut' | 'Cancelled';
  exitCode: number | null;
};

export function isCompletionId(id: string): boolean {
  return id.length === 32 && /^[a-f0-9]{32}$/.test(id);
}

/** This directory is launcher-owned and must never be writable by a check or agent. */
export function readCheckCompletion(dataDir: string, id: string, taskId: string, pid: number): CheckCompletion | null {
  if (!isCompletionId(id)) return null;
  try {
    const directory = path.join(dataDir, 'check-completions');
    if (!lstatSync(directory).isDirectory()) return null;
    const file = path.join(directory, `${id}.json`);
    if (!lstatSync(file).isFile()) return null;
    const fd = openSync(file, 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > 2048) return null;
      const buffer = Buffer.alloc(stat.size + 1);
      if (readSync(fd, buffer, 0, buffer.length, 0) !== stat.size) return null;
      const record = JSON.parse(buffer.subarray(0, stat.size).toString('utf8')) as
        (Partial<CheckCompletion> & { id?: string; taskId?: string; launcherPid?: number }) | null;
      if (!record || record.version !== 1 || record.id !== id || record.taskId !== taskId ||
          record.launcherPid !== pid || record.activeProcesses !== 0) return null;
      if (record.disposition === 'Exited') {
        if (typeof record.exitCode !== 'number' || !Number.isInteger(record.exitCode) ||
            record.exitCode < 0 || record.exitCode > 0xffffffff) return null;
      } else if ((record.disposition !== 'TimedOut' && record.disposition !== 'Cancelled') || record.exitCode !== null) {
        return null;
      }
      return record as CheckCompletion;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
