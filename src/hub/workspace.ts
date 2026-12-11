import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { ErrorCode, fail } from '../errors.js';
import {
  assertRepository,
  canonicalPath,
  createTaskWorktree,
  removeTaskWorktree,
  resolveCommit,
  statusEntries,
  type StatusEntry,
} from '../git.js';

/**
 * The workspace of a session (M1-4).
 *
 * A session works in exactly one directory. That directory is either a work
 * tree StarHelm cut for this session, or a plain directory the user pointed
 * at. The difference is ownership, not isolation: StarHelm may remove a work
 * tree it created, and it never removes a plain directory - not on delete,
 * not on a switch.
 *
 * The work trees are made with the worktree management that the v0.1 core
 * already owns (src/git.ts, which drives git worktree): this card wires that
 * management to the session model, it does not write a second one.
 */

/** How a session gets its workspace. */
export type SessionWorkspaceMode = 'worktree' | 'directory';

/** What happens to the work tree of a session when the session goes away. */
export type WorkspaceRecyclePolicy = 'keep' | 'remove';

/** What the hub knows about the workspace of a session. */
export interface SessionWorkspace {
  /** How the workspace came to be. */
  readonly mode: SessionWorkspaceMode;
  /** The directory the session works in. */
  readonly path: string;
  /** The repository the work tree was cut from; null for a plain directory. */
  readonly repoPath: string | null;
  /** The branch checked out in the work tree; null for a plain directory. */
  readonly branch: string | null;
  /** The commit the work tree was cut from; null for a plain directory. */
  readonly baseSha: string | null;
}

/** How a recycle ended. */
export type WorkspaceRecycleOutcome =
  /** The work tree was kept on purpose. */
  | 'kept'
  /** The work tree was removed. */
  | 'removed'
  /** The work tree was gone before the recycle. */
  | 'already-gone'
  /** The workspace is a plain directory and was left alone. */
  | 'not-owned';

/** The outcome of a recycle. */
export interface WorkspaceRecycleResult {
  /** The policy that was applied. */
  readonly policy: WorkspaceRecyclePolicy;
  /** How the recycle ended. */
  readonly outcome: WorkspaceRecycleOutcome;
  /** True when the work tree is gone after the recycle. */
  readonly removed: boolean;
}

/** The workspace of a session as the api and the ui hand it out. */
export interface WorkspaceView {
  readonly mode: SessionWorkspaceMode | null;
  readonly path: string | null;
  readonly repoPath: string | null;
  readonly branch: string | null;
  readonly baseSha: string | null;
  /** The files that are changed but not committed, for a work tree. */
  readonly changes: Array<{ status: string; path: string }>;
}

export interface CreateSessionWorkspaceOptions {
  /** How the workspace is created. */
  mode: SessionWorkspaceMode;
  /** The session the workspace belongs to; it names the branch and the path. */
  sessionId: string;
  /** The root under which the work trees are created. */
  workspacesRoot: string;
  /** The repository the work tree is cut from. */
  repoPath?: string | undefined;
  /** The commit or ref the work tree starts from; HEAD when it is not given. */
  baseRef?: string | undefined;
  /** The plain directory the session works in. */
  directoryPath?: string | undefined;
}

/**
 * The branch a session work tree is checked out on.
 *
 * The token keeps the name unique: a session that is pointed at another
 * workspace gets a second work tree, and the first one keeps its branch.
 */
export function sessionBranchName(sessionId: string, token: string): string {
  return 'starhelm/session-' + sessionId + '-' + token;
}

/** The directory a session work tree lives in. */
export function sessionWorktreePath(workspacesRoot: string, sessionId: string, token: string): string {
  return path.join(path.resolve(workspacesRoot), 'session-' + sessionId + '-' + token);
}

/**
 * Creates the workspace of a session.
 *
 * A work tree is cut from a real repository at a real commit: the repository
 * is checked first, the base commit is resolved before anything is written,
 * and the work tree is only created when both are known. A plain directory
 * must exist - a session is never pointed at a directory StarHelm would have
 * to create, because a path that does not exist yet is a typo far more often
 * than an intention.
 */
export async function createSessionWorkspace(
  options: CreateSessionWorkspaceOptions,
): Promise<SessionWorkspace> {
  if (options.mode === 'directory') {
    return createDirectoryWorkspace(options.directoryPath);
  }
  if (!options.repoPath || options.repoPath.trim() === '') {
    fail(
      ErrorCode.InvalidInput,
      'a session worktree needs a repository; pass repoPath or configure repoPath in the hub config',
      { sessionId: options.sessionId },
    );
  }
  const facts = await assertRepository(options.repoPath);
  const baseSha = options.baseRef
    ? await resolveCommit(facts.root, options.baseRef)
    : facts.headSha;
  // The token is part of the name, not a counter: a work tree that was
  // removed must not hand its name to the next one, because the branch that
  // belongs to the name may still be there.
  const token = randomBytes(4).toString('hex');
  const worktreePath = sessionWorktreePath(options.workspacesRoot, options.sessionId, token);
  const branch = sessionBranchName(options.sessionId, token);
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  await createTaskWorktree({
    repoPath: facts.root,
    worktreePath,
    branch,
    baseSha,
  });
  return {
    mode: 'worktree',
    // The real path is recorded: on Windows the same directory can be
    // reached through a junction or a short name, and two spellings of one
    // directory must not become two workspaces.
    path: canonicalPath(worktreePath),
    repoPath: facts.root,
    branch,
    baseSha,
  };
}

/** The plain directory a session works in. */
function createDirectoryWorkspace(directoryPath: string | undefined): SessionWorkspace {
  if (!directoryPath || directoryPath.trim() === '') {
    fail(ErrorCode.InvalidInput, 'a plain directory session needs a directory path', {});
  }
  const resolved = path.resolve(directoryPath);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    fail(ErrorCode.InvalidInput, 'the session directory does not exist: ' + resolved, {
      directoryPath: resolved,
    });
  }
  return {
    mode: 'directory',
    path: canonicalPath(resolved),
    repoPath: null,
    branch: null,
    baseSha: null,
  };
}

/** The workspace of a session as the api hands it out. */
export function describeSessionWorkspace(workspace: SessionWorkspace): WorkspaceView {
  return {
    mode: workspace.mode,
    path: workspace.path,
    repoPath: workspace.repoPath,
    branch: workspace.branch,
    baseSha: workspace.baseSha,
    changes: [],
  };
}

/**
 * The files of a work tree that are changed but not committed.
 *
 * A plain directory is not inspected: it belongs to the user, and StarHelm
 * neither watches it nor judges it.
 */
export async function workspaceChanges(workspace: SessionWorkspace): Promise<StatusEntry[]> {
  if (workspace.mode !== 'worktree') return [];
  if (!existsSync(workspace.path)) {
    fail(ErrorCode.WorktreeMissing, 'the worktree of the session is gone: ' + workspace.path, {
      worktreePath: workspace.path,
    });
  }
  return statusEntries(workspace.path);
}

/**
 * Opens a directory in the file manager of the machine.
 *
 * The path is the workspace of a session, so the person in front of the
 * screen is the one who asked for it. A directory that is gone is refused
 * with a readable error instead of opening something else.
 *
 * The opener is a convenience, never a requirement: a machine without a
 * file manager still answers with the path that was asked for.
 */
export async function openWorkspaceDirectory(directoryPath: string): Promise<boolean> {
  const resolved = path.resolve(directoryPath);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    fail(ErrorCode.WorktreeMissing, 'the workspace directory is gone: ' + resolved, {
      path: resolved,
    });
  }
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', resolved] : [resolved];
  try {
    const child = spawn(command, args, {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    await new Promise<void>((resolve) => {
      child.once('error', () => resolve());
      child.once('spawn', () => resolve());
    });
    child.unref();
    return true;
  } catch {
    // A machine without a file manager still shows the path.
    return false;
  }
}

/**
 * Applies the recycle policy to the workspace of a session.
 *
 * The policy is explicit: 'keep' leaves the work tree where it is and
 * 'remove' takes it away - but only when the work tree holds nothing that
 * was not committed. A work tree with uncommitted work is refused with the
 * list of the changed files, so the person in front of the screen decides
 * what happens to that work. A plain directory is never removed: StarHelm
 * did not create it, so StarHelm does not take it away.
 */
export async function recycleSessionWorkspace(
  workspace: SessionWorkspace,
  options: { policy: WorkspaceRecyclePolicy },
): Promise<WorkspaceRecycleResult> {
  if (options.policy === 'keep') {
    return { policy: 'keep', outcome: 'kept', removed: false };
  }
  if (workspace.mode !== 'worktree') {
    return { policy: 'remove', outcome: 'not-owned', removed: false };
  }
  if (!existsSync(workspace.path)) {
    return { policy: 'remove', outcome: 'already-gone', removed: true };
  }
  const changes = await statusEntries(workspace.path);
  if (changes.length > 0) {
    fail(
      ErrorCode.WorktreeDirty,
      'refusing to remove a session worktree with uncommitted changes',
      {
        worktreePath: workspace.path,
        entries: changes.slice(0, 50),
        count: changes.length,
      },
    );
  }
  await removeTaskWorktree({
    repoPath: workspace.repoPath ?? path.dirname(workspace.path),
    worktreePath: workspace.path,
  });
  return { policy: 'remove', outcome: 'removed', removed: true };
}
