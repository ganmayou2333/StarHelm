import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  FakeCheckExecutor,
  FakeExecutor,
  FakeHelm,
  StarHelm,
  isStarHelmError,
  writeWorktreeFile,
  type CheckConfig,
  type CheckExecutor,
  type ExecutionAgent,
  type HelmAgent,
  type IsolationEnforcement,
  type StarHelmConfig,
  type StarHelmError,
  type TaskSnapshot,
} from '../src/index.js';

/**
 * Runs cleanup steps in the given order, always attempting every step and
 * keeping the original error(s). The first failure must not leave later
 * resources (a server, a SQLite handle, a child process) open.
 */
export async function runCleanup(steps: ReadonlyArray<() => void | Promise<void>>): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 0) return;
  if (errors.length === 1) throw errors[0];
  const messages = errors.map((error) => (error instanceof Error ? error.message : String(error)));
  throw new AggregateError(errors, 'cleanup failed: ' + messages.join('; '));
}

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export interface Workspace {
  root: string;
  repoPath: string;
  dataDir: string;
  head: string;
  checks: CheckConfig[];
  cleanup(): void;
  git(args: string[]): string;
  readReportJson(task: TaskSnapshot): Record<string, unknown>;
  readReportMarkdown(task: TaskSnapshot): string;
}

export const DEFAULT_CHECKS: CheckConfig[] = [
  {
    id: 'unit',
    title: 'unit tests',
    command: 'node',
    args: ['-e', '0'],
    cwd: '.',
    required: true,
    timeoutMs: 15_000,
  },
];

export function createWorkspace(options: { checks?: CheckConfig[]; files?: Record<string, string>; tempRoot?: string } = {}): Workspace {
  const root = mkdtempSync(path.join(options.tempRoot ?? tmpdir(), 'starhelm-test-'));
  const repoPath = path.join(root, 'repo');
  const dataDir = path.join(root, 'instance');
  mkdirSync(repoPath, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  git(repoPath, ['init', '-q', '-b', 'main']);
  git(repoPath, ['config', 'user.email', 'starhelm@example.invalid']);
  git(repoPath, ['config', 'user.name', 'StarHelm Test']);
  git(repoPath, ['config', 'commit.gpgsign', 'false']);

  const files = options.files ?? {
    'README.md': '# demo repository\n',
    'src/app.ts': 'export const value = 1;\n',
  };
  for (const [relative, content] of Object.entries(files)) {
    writeWorktreeFile(repoPath, relative, content);
  }
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '-q', '-m', 'initial commit']);
  const head = git(repoPath, ['rev-parse', 'HEAD']).trim();

  return {
    root,
    repoPath,
    dataDir,
    head,
    checks: options.checks ? options.checks.map((check) => ({ ...check, args: [...check.args] })) : structuredClone(DEFAULT_CHECKS),
    cleanup(): void {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch {
        // Best effort on Windows: a lingering git process can hold a handle.
      }
    },
    git(args: string[]): string {
      return git(repoPath, args);
    },
    readReportJson(task: TaskSnapshot): Record<string, unknown> {
      return JSON.parse(readFileSync(path.join(task.artifactsDir, 'report.json'), 'utf8')) as Record<string, unknown>;
    },
    readReportMarkdown(task: TaskSnapshot): string {
      return readFileSync(path.join(task.artifactsDir, 'report.md'), 'utf8');
    },
  };
}

export interface GitRepository {
  root: string;
  repoPath: string;
  head: string;
  commits: string[];
}

/**
 * A small git repository with commits.
 *
 * The hub cuts the work trees of the sessions from a real repository, so the
 * tests need one that is a real repository and not a copy of one.
 */
export function createGitRepository(
  t: { after(fn: () => void): void },
  options: { commits?: number } = {},
): GitRepository {
  const root = mkdtempSync(path.join(tmpdir(), 'starhelm-test-repo-'));
  const repoPath = path.join(root, 'repo');
  mkdirSync(repoPath, { recursive: true });
  git(repoPath, ['init', '-q', '-b', 'main']);
  git(repoPath, ['config', 'user.email', 'starhelm@example.invalid']);
  git(repoPath, ['config', 'user.name', 'StarHelm Test']);
  git(repoPath, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(path.join(repoPath, 'README.md'), '# demo repository\n');
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '-q', '-m', 'initial commit']);
  const commits = [git(repoPath, ['rev-parse', 'HEAD']).trim()];
  for (let index = 1; index < (options.commits ?? 1); index += 1) {
    writeFileSync(path.join(repoPath, 'file-' + index + '.txt'), 'file ' + index + '\n');
    git(repoPath, ['add', '-A']);
    git(repoPath, ['commit', '-q', '-m', 'commit ' + index]);
    commits.push(git(repoPath, ['rev-parse', 'HEAD']).trim());
  }
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort on Windows: a lingering git process can hold a handle.
    }
  });
  return { root, repoPath, head: commits[commits.length - 1]!, commits };
}

export function baseConfig(workspace: Workspace, overrides: Partial<StarHelmConfig> = {}): Record<string, unknown> {
  return {
    repoPath: workspace.repoPath,
    dataDir: workspace.dataDir,
    checks: workspace.checks,
    ...overrides,
  };
}

export async function openInstance(
  workspace: Workspace,
  options: {
    helm?: HelmAgent;
    executor?: ExecutionAgent;
    checkExecutor?: CheckExecutor;
    config?: unknown;
    isPidAlive?: (pid: number) => boolean;
    instanceId?: string;
    onEvent?: (event: unknown) => void;
    launchReceiptDirs?: string[];
    isolationEnforcement?: IsolationEnforcement;
  } = {},
): Promise<StarHelm> {
  return StarHelm.open({
    config: options.config ?? baseConfig(workspace),
    helm: options.helm ?? new FakeHelm(),
    executor: options.executor ?? new FakeExecutor(),
    checkExecutor: options.checkExecutor ?? new FakeCheckExecutor(),
    ...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
    ...(options.instanceId ? { instanceId: options.instanceId } : {}),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    ...(options.launchReceiptDirs ? { launchReceiptDirs: options.launchReceiptDirs } : {}),
    ...(options.isolationEnforcement ? { isolationEnforcement: options.isolationEnforcement } : {}),
  });
}

/** Writes a normal execution result: one modified file and one brand-new file. */
export function defaultWrite(worktreePath: string): void {
  writeWorktreeFile(worktreePath, 'src/app.ts', 'export const value = 2;\n');
  writeWorktreeFile(worktreePath, 'src/new-file.ts', 'export const added = true;\n');
}

export function executorWriting(files: Record<string, string> = {}): FakeExecutor {
  return new FakeExecutor({
    write: ({ worktreePath }) => {
      if (Object.keys(files).length === 0) defaultWrite(worktreePath);
      for (const [relative, content] of Object.entries(files)) {
        writeWorktreeFile(worktreePath, relative, content);
      }
    },
    claimedChecks: ['claimed: tests passed (not evidence)'],
  });
}

export async function createApprovedTask(
  instance: StarHelm,
  goal = 'implement the requested change',
): Promise<TaskSnapshot> {
  const task = await instance.createTask({ goal });
  if (!task.planHash) throw new Error('task has no plan hash');
  const approved = await instance.approveTask(task.id, {
    approvedBy: 'human:tester',
    planHash: task.planHash,
  });
  return approved;
}

export async function rejectsWith(promise: Promise<unknown>, code: string): Promise<StarHelmError> {
  try {
    await promise;
  } catch (error) {
    if (isStarHelmError(error) && error.code === code) return error;
    const actual = isStarHelmError(error) ? error.code : String(error);
    throw new Error(`expected rejection with ${code}, got ${actual}`);
  }
  throw new Error(`expected rejection with ${code}, but the call resolved`);
}

export function readJsonFile<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

export function writeJsonFile(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

export function fileExists(filePath: string): boolean {
  return existsSync(filePath);
}

export async function waitForFile(filePath: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

/** Polls until the predicate is true, for OS-level process exit checks. */
export async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for condition');
}
