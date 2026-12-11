import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { ErrorCode, fail, messageOf } from './errors.js';
import { sha256Hex } from './ids.js';

/** Fingerprints the complete change set, including new files. */
export function computeDiffSha(patch: string, files: StatusEntry[]): string {
  const list = files.map((file) => `${file.status}\t${file.path}`).join('\n');
  return sha256Hex(`${list}\u0000${patch}`);
}

const GIT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_CAPTURE_BYTES = 128 * 1024 * 1024;

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface StatusEntry {
  /** Normalised single-letter status: M, A, D, R, T, U, or ?? for untracked. */
  status: string;
  path: string;
}

export interface ChangeSet {
  files: StatusEntry[];
  patch: string;
  shortStat: string;
  headSha: string;
}

function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

function runGit(args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: options.cwd,
      env: gitEnv(options.env),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`git ${args.join(' ')} timed out after ${GIT_TIMEOUT_MS}ms`));
    }, GIT_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_CAPTURE_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill();
          reject(new Error(`git ${args.join(' ')} produced more than ${MAX_CAPTURE_BYTES} bytes`));
        }
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

async function gitOrThrow(
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
  what: string,
): Promise<GitResult> {
  let result: GitResult;
  try {
    result = await runGit(args, options);
  } catch (error) {
    fail(ErrorCode.Internal, `git failed while ${what}: ${messageOf(error)}`, {
      args,
      cause: messageOf(error),
    });
  }
  if (result.code !== 0) {
    fail(ErrorCode.Internal, `git failed while ${what}`, {
      args,
      exitCode: result.code,
      stderr: result.stderr.trim(),
    });
  }
  return result;
}

/** Parses `git status --porcelain -z` into normalised entries. */
export function parseStatusZ(raw: string): StatusEntry[] {
  const parts = raw.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const chunk = parts[i];
    if (!chunk) continue;
    if (chunk.length < 4) continue;
    const code = chunk.slice(0, 2);
    const filePath = chunk.slice(3);
    if (code[0] === 'R' || code[0] === 'C') {
      // The original path follows as its own NUL-terminated field.
      i += 1;
    }
    let status: string;
    if (code === '??') status = '??';
    else if (code[0] !== ' ') status = code[0];
    else status = code[1];
    entries.push({ status, path: filePath });
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export interface RepoFacts {
  root: string;
  headSha: string;
}

/** Resolves 8.3 short names and symlinks so path comparisons are meaningful. */
export function canonicalPath(value: string): string {
  try {
    return realpathSync.native(path.resolve(value));
  } catch {
    return path.resolve(value);
  }
}

export async function assertRepository(repoPath: string): Promise<RepoFacts> {
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    fail(ErrorCode.RepoNotFound, `target repository does not exist: ${repoPath}`, { repoPath });
  }
  let toplevel: GitResult;
  try {
    toplevel = await runGit(['rev-parse', '--show-toplevel'], { cwd: repoPath });
  } catch (error) {
    fail(ErrorCode.RepoNotGit, `cannot inspect target repository: ${messageOf(error)}`, { repoPath });
  }
  if (toplevel.code !== 0 || !toplevel.stdout.trim()) {
    fail(ErrorCode.RepoNotGit, `target path is not a git work tree: ${repoPath}`, {
      repoPath,
      stderr: toplevel.stderr.trim(),
    });
  }
  const root = canonicalPath(toplevel.stdout.trim());
  const expected = canonicalPath(repoPath);
  const same = process.platform === 'win32' ? root.toLowerCase() === expected.toLowerCase() : root === expected;
  if (!same) {
    fail(ErrorCode.RepoNotGit, `target path must be the repository root, not a subdirectory`, {
      repoPath: expected,
      toplevel: root,
    });
  }

  const bare = await runGit(['rev-parse', '--is-bare-repository'], { cwd: repoPath });
  if (bare.stdout.trim() === 'true') {
    fail(ErrorCode.RepoBare, 'bare repositories cannot host a task worktree', { repoPath });
  }

  const head = await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: repoPath });
  if (head.code !== 0) {
    fail(ErrorCode.RepoNoCommit, 'target repository has no committed HEAD to lock onto', { repoPath });
  }
  return { root, headSha: head.stdout.trim() };
}

export async function statusEntries(worktreePath: string): Promise<StatusEntry[]> {
  const result = await runGit(['status', '--porcelain', '-z', '--untracked-files=all'], {
    cwd: worktreePath,
  });
  if (result.code !== 0) {
    fail(ErrorCode.Internal, 'git status failed inside the task worktree', {
      worktreePath,
      stderr: result.stderr.trim(),
    });
  }
  return parseStatusZ(result.stdout);
}

/** The entry workspace must be clean so the locked HEAD describes what exists. */
export async function assertEntryWorkspaceClean(repoPath: string): Promise<void> {
  const entries = await statusEntries(repoPath);
  if (entries.length > 0) {
    fail(
      ErrorCode.RepoDirty,
      'the entry workspace has uncommitted changes; commit or stash them before starting a task',
      { repoPath, entries: entries.slice(0, 50), count: entries.length },
    );
  }
}

export async function headShaOf(worktreePath: string): Promise<string> {
  const result = await gitOrThrow(['rev-parse', 'HEAD'], { cwd: worktreePath }, 'reading HEAD');
  return result.stdout.trim();
}

/**
 * Resolves a ref to the commit it names.
 *
 * The ref may be HEAD, a branch, a tag or a commit id. A ref that does not
 * name a commit is refused instead of being guessed: a worktree cut from the
 * wrong base is worse than no worktree at all.
 */
export async function resolveCommit(repoPath: string, ref = 'HEAD'): Promise<string> {
  const result = await runGit(['rev-parse', '--verify', ref + '^{commit}'], { cwd: repoPath });
  if (result.code !== 0 || result.stdout.trim() === '') {
    fail(ErrorCode.RepoNoCommit, 'cannot resolve the commit ' + ref, {
      repoPath,
      ref,
      stderr: result.stderr.trim(),
    });
  }
  return result.stdout.trim();
}

export async function createTaskWorktree(options: {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseSha: string;
}): Promise<void> {
  if (existsSync(options.worktreePath)) {
    fail(ErrorCode.WorktreeCreateFailed, 'worktree path already exists', {
      worktreePath: options.worktreePath,
    });
  }
  mkdirSync(path.dirname(options.worktreePath), { recursive: true });
  let result: GitResult;
  try {
    result = await runGit(
      ['worktree', 'add', '--no-track', '-b', options.branch, options.worktreePath, options.baseSha],
      { cwd: options.repoPath },
    );
  } catch (error) {
    fail(ErrorCode.WorktreeCreateFailed, `git worktree add failed: ${messageOf(error)}`, {
      repoPath: options.repoPath,
      worktreePath: options.worktreePath,
      branch: options.branch,
    });
  }
  if (result.code !== 0) {
    fail(ErrorCode.WorktreeCreateFailed, 'git worktree add failed', {
      repoPath: options.repoPath,
      worktreePath: options.worktreePath,
      branch: options.branch,
      stderr: result.stderr.trim(),
    });
  }
}

/** Full change set against the locked baseline, including untracked files.
 *
 * Uses a private temporary index (GIT_INDEX_FILE) so `git add -A` stages into a
 * throwaway index. The task worktree's real index and HEAD are never touched,
 * and the StarHelm delivery still performs no commit.
 */
export async function collectChangeSet(options: {
  worktreePath: string;
  baseSha: string;
  tempIndexPath: string;
}): Promise<ChangeSet> {
  const env = { GIT_INDEX_FILE: options.tempIndexPath };
  try {
    await gitOrThrow(['read-tree', options.baseSha], { cwd: options.worktreePath, env }, 'preparing the evidence index');
    await gitOrThrow(['add', '-A'], { cwd: options.worktreePath, env }, 'staging changes in the evidence index');

    const patch = await gitOrThrow(
      [
        'diff',
        '--cached',
        '--binary',
        '--no-color',
        '--no-ext-diff',
        '--no-renames',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        options.baseSha,
      ],
      { cwd: options.worktreePath, env },
      'collecting the task diff',
    );
    const names = await gitOrThrow(
      ['diff', '--cached', '--name-status', '-z', '--no-renames', options.baseSha],
      { cwd: options.worktreePath, env },
      'listing changed files',
    );
    const stat = await gitOrThrow(
      ['diff', '--cached', '--shortstat', '--no-renames', options.baseSha],
      { cwd: options.worktreePath, env },
      'collecting diff statistics',
    );

    const fields = names.stdout.split('\0').filter((value) => value !== '');
    const files: StatusEntry[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      files.push({ status: fields[i].slice(0, 1), path: fields[i + 1] });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));

    return {
      files,
      patch: patch.stdout,
      shortStat: stat.stdout.trim(),
      headSha: await headShaOf(options.worktreePath),
    };
  } finally {
    for (const suffix of ['', '.lock']) {
      try {
        rmSync(options.tempIndexPath + suffix, { force: true });
      } catch {
        // Best effort; the file lives in StarHelm's own artifacts directory.
      }
    }
  }
}

/**
 * Number of commits on `branch` that are not on the baseline. Returns null when
 * it cannot be determined, so callers never delete a branch on a guess.
 */
export async function branchAheadCount(
  repoPath: string,
  baseSha: string,
  branch: string,
): Promise<number | null> {
  const result = await runGit(['rev-list', '--count', `${baseSha}..${branch}`], { cwd: repoPath });
  if (result.code !== 0) return null;
  const value = Number(result.stdout.trim());
  return Number.isFinite(value) ? value : null;
}

export async function deleteBranch(repoPath: string, branch: string): Promise<void> {
  await runGit(['branch', '-D', branch], { cwd: repoPath });
}

/**
 * Windows can keep a handle on a directory for a moment after the process behind
 * it is gone (kernel teardown, antivirus, search indexers). That is a transient
 * condition, so removal is retried briefly; anything else - a dirty worktree, a
 * missing repository - fails immediately and is never retried.
 */
const WORKTREE_BUSY = /permission denied|cannot access the file|being used by another process|failed to delete|EBUSY|EPERM/iu;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); if (typeof timer.unref === 'function') timer.unref(); });
}

/** Removes a worktree only after the caller has proven it has no unsaved work. */
export async function removeTaskWorktree(options: { repoPath: string; worktreePath: string; attempts?: number }): Promise<void> {
  if (!existsSync(options.worktreePath)) return;
  const attempts = Math.max(1, options.attempts ?? 5);
  let result = await runGit(['worktree', 'remove', options.worktreePath], { cwd: options.repoPath });
  for (let attempt = 1; attempt < attempts && result.code !== 0 && WORKTREE_BUSY.test(result.stderr); attempt += 1) {
    await delay(200 * attempt);
    result = await runGit(['worktree', 'remove', options.worktreePath], { cwd: options.repoPath });
  }
  if (result.code !== 0) {
    fail(ErrorCode.WorktreeRemoveFailed, 'git worktree remove failed', {
      worktreePath: options.worktreePath,
      stderr: result.stderr.trim(),
    });
  }
  await runGit(['worktree', 'prune'], { cwd: options.repoPath });
}

export async function listWorktrees(repoPath: string): Promise<string[]> {
  const result = await runGit(['worktree', 'list', '--porcelain'], { cwd: repoPath });
  if (result.code !== 0) return [];
  return result.stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.resolve(line.slice('worktree '.length).trim()));
}
