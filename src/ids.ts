import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/** Stable, sortable, filesystem-safe task id: sh-<utc timestamp>-<random>. */
export function newTaskId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
    .toLowerCase();
  return `sh-${stamp}-${randomBytes(3).toString('hex')}`;
}

export function newInstanceId(): string {
  return randomBytes(8).toString('hex');
}

/** Deterministic JSON: object keys sorted recursively, undefined members dropped. */
export function canonicalJson(value: unknown): string {
  const seen = new Set<unknown>();
  const walk = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object') return input;
    if (seen.has(input)) throw new Error('canonicalJson: circular value');
    seen.add(input);
    if (Array.isArray(input)) {
      const arr = input.map(walk);
      seen.delete(input);
      return arr;
    }
    const obj = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const v = obj[key];
      if (v === undefined) continue;
      out[key] = walk(v);
    }
    seen.delete(input);
    return out;
  };
  return JSON.stringify(walk(value));
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hashJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export async function sha256File(path: string): Promise<string> {
  return sha256Hex(await readFile(path));
}

/** Hash of an on-disk artifact, or null when it does not exist. */
export async function sha256FileOrNull(path: string | null): Promise<string | null> {
  if (!path) return null;
  try {
    return await sha256File(path);
  } catch {
    return null;
  }
}
