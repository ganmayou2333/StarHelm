import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canonicalPath } from '../src/git.js';
import { HubAuth, HubStore, createHubServer } from '../src/hub/index.js';
import { createGitRepository } from './helpers.js';

/**
 * The M1-4 workspace: every session works in its own work tree, a plain
 * directory is a second mode that is marked as such, and a work tree with
 * uncommitted work is never taken away.
 */

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Two paths are the same path when they say the same thing. */
function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string => value.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  return normalize(left) === normalize(right);
}

/** The worktrees the repository knows about. */
function listedWorktrees(repoPath: string): string[] {
  return git(repoPath, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
}

interface Hub {
  url: string;
  token: string;
  store: HubStore;
}

async function startHub(
  t: { after(fn: () => void | Promise<void>): void },
  options: { repoPath?: string } = {},
): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-ws-'));
  const auth = new HubAuth({ home });
  const store = new HubStore(path.join(home, 'hub.db'));
  const handle = await createHubServer({
    store,
    auth,
    port: 0,
    workspaces: {
      root: path.join(home, 'workspaces'),
      ...(options.repoPath ? { repoPath: options.repoPath } : {}),
    },
  });
  t.after(async () => {
    await handle.close();
    store.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort on Windows.
    }
  });
  return { url: handle.url, token: auth.ensureToken(), store };
}

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: 'Bearer ' + token, ...extra };
}

async function createSession(
  hub: Hub,
  body: Record<string, unknown>,
): Promise<{ status: number; session: any }> {
  const response = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: authHeaders(hub.token, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const parsed = (await response.json()) as any;
  return { status: response.status, session: parsed.session ?? parsed };
}

async function deleteSession(
  hub: Hub,
  id: string,
  query: string,
): Promise<{ status: number; body: any }> {
  const response = await fetch(hub.url + '/api/sessions/' + id + query, {
    method: 'DELETE',
    headers: authHeaders(hub.token),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text) };
}

test('a new session gets its own worktree, cut from the repository', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });

  const created = await createSession(hub, { title: 'first session' });
  assert.equal(created.status, 201);
  const session = created.session;
  assert.equal(session.workspace_mode, 'worktree');
  assert.ok(session.workspace_path, 'the session has a workspace path');
  assert.ok(existsSync(session.workspace_path), 'the worktree is on disk');
  assert.equal(session.workspace_base_sha, repo.head, 'the worktree starts at the head of the repository');
  assert.ok(
    session.workspace_branch.startsWith('starhelm/session-' + session.id),
    'the worktree has its own branch: ' + session.workspace_branch,
  );

  const toplevel = git(session.workspace_path, ['rev-parse', '--show-toplevel']).trim();
  assert.ok(samePath(toplevel, session.workspace_path), 'the workspace is the worktree itself');
  assert.equal(
    git(session.workspace_path, ['rev-parse', 'HEAD']).trim(),
    repo.head,
    'the worktree is at the commit of the repository',
  );
  assert.ok(
    listedWorktrees(repo.repoPath).some((entry) => samePath(entry, session.workspace_path)),
    'the repository knows the worktree',
  );
});

test('two sessions of the same repository do not affect each other', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });

  const first = await createSession(hub, { title: 'first' });
  const second = await createSession(hub, { title: 'second' });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);

  const left = first.session;
  const right = second.session;
  assert.notEqual(left.workspace_path, right.workspace_path, 'the worktrees are two directories');
  assert.notEqual(left.workspace_branch, right.workspace_branch, 'the branches are two branches');

  writeFileSync(path.join(left.workspace_path, 'only-in-first.txt'), 'first\n');
  assert.ok(existsSync(path.join(left.workspace_path, 'only-in-first.txt')));
  assert.ok(
    !existsSync(path.join(right.workspace_path, 'only-in-first.txt')),
    'the second worktree does not see the change of the first one',
  );
  assert.ok(
    !existsSync(path.join(repo.repoPath, 'only-in-first.txt')),
    'the repository itself is untouched',
  );
  assert.equal(
    git(repo.repoPath, ['status', '--porcelain']).trim(),
    '',
    'the repository has no changes at all',
  );
});

test('a plain directory session is marked as such and the directory is kept', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });
  const plain = path.join(repo.root, 'plain');
  mkdirSync(plain, { recursive: true });
  writeFileSync(path.join(plain, 'keep.txt'), 'mine\n');

  const created = await createSession(hub, {
    title: 'plain',
    workspaceMode: 'directory',
    directoryPath: plain,
  });
  assert.equal(created.status, 201);
  assert.equal(created.session.workspace_mode, 'directory');
  assert.ok(
    samePath(created.session.workspace_path, canonicalPath(plain)),
    'the session works in the directory that was named',
  );
  assert.equal(created.session.workspace_branch, null, 'a plain directory has no branch');

  const detail = await fetch(hub.url + '/api/sessions/' + created.session.id, {
    headers: authHeaders(hub.token),
  });
  const body = (await detail.json()) as any;
  assert.equal(body.workspace.mode, 'directory', 'the mode is handed out to the ui');
  assert.deepEqual(body.workspace.changes, [], 'a plain directory is not inspected');

  const removed = await deleteSession(hub, created.session.id, '?confirm=true&worktree=remove');
  assert.equal(removed.status, 200);
  assert.equal(removed.body.workspace.outcome, 'not-owned', 'a plain directory is never removed');
  assert.ok(existsSync(path.join(plain, 'keep.txt')), 'the directory of the user is still there');
});

test('deleting a session keeps its worktree unless the caller asks for it', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });
  const created = await createSession(hub, { title: 'kept' });
  const session = created.session;

  const removed = await deleteSession(hub, session.id, '?confirm=true');
  assert.equal(removed.status, 200);
  assert.equal(removed.body.workspace.outcome, 'kept', 'the worktree is kept by default');
  assert.ok(existsSync(session.workspace_path), 'the worktree is still on disk');
  assert.ok(
    listedWorktrees(repo.repoPath).some((entry) => samePath(entry, session.workspace_path)),
    'the worktree is still registered',
  );

  const gone = await fetch(hub.url + '/api/sessions/' + session.id, { headers: authHeaders(hub.token) });
  assert.equal(gone.status, 404, 'the session itself is gone');
});

test('a clean worktree is removed when the caller asks for it', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });
  const created = await createSession(hub, { title: 'removed' });
  const session = created.session;

  const removed = await deleteSession(hub, session.id, '?confirm=true&worktree=remove');
  assert.equal(removed.status, 200);
  assert.equal(removed.body.workspace.outcome, 'removed');
  assert.equal(removed.body.workspace.removed, true);
  assert.ok(!existsSync(session.workspace_path), 'the worktree directory is gone');
  assert.ok(
    !listedWorktrees(repo.repoPath).some((entry) => samePath(entry, session.workspace_path)),
    'the repository does not know the worktree anymore',
  );
});

test('a worktree with uncommitted changes is never removed', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });
  const created = await createSession(hub, { title: 'dirty' });
  const session = created.session;
  writeFileSync(path.join(session.workspace_path, 'uncommitted.txt'), 'work in progress\n');

  const removed = await deleteSession(hub, session.id, '?confirm=true&worktree=remove');
  assert.equal(removed.status, 409, 'the delete is refused');
  assert.equal(removed.body.code, 'WORKTREE_DIRTY');
  assert.ok(existsSync(path.join(session.workspace_path, 'uncommitted.txt')), 'the work is still there');
  assert.ok(existsSync(session.workspace_path), 'the worktree is still there');

  const still = await fetch(hub.url + '/api/sessions/' + session.id, { headers: authHeaders(hub.token) });
  assert.equal(still.status, 200, 'the session survives a refused delete');
});

test('a session worktree needs a repository', async (t) => {
  const hub = await startHub(t);
  const created = await createSession(hub, { title: 'no repository' });
  assert.equal(created.status, 400);
  assert.equal(created.session.code, 'INVALID_INPUT');
  assert.match(created.session.message, /repository/i);

  const listed = await fetch(hub.url + '/api/sessions', { headers: authHeaders(hub.token) });
  const body = (await listed.json()) as any;
  assert.equal(body.sessions.length, 0, 'no session was written down');
});

test('a plain directory that does not exist is refused', async (t) => {
  const hub = await startHub(t);
  const created = await createSession(hub, {
    title: 'missing',
    workspaceMode: 'directory',
    directoryPath: path.join(tmpdir(), 'starhelm-does-not-exist-' + Date.now()),
  });
  assert.equal(created.status, 400);
  assert.equal(created.session.code, 'INVALID_INPUT');
});

test('deleting a session needs a confirmation', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });
  const created = await createSession(hub, { title: 'confirmed' });

  const refused = await deleteSession(hub, created.session.id, '');
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, 'INVALID_INPUT');

  const still = await fetch(hub.url + '/api/sessions/' + created.session.id, {
    headers: authHeaders(hub.token),
  });
  assert.equal(still.status, 200, 'the session is still there');
  assert.ok(existsSync(created.session.workspace_path), 'the worktree is still there');
});

test('the session detail reports the workspace and the changes in it', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });
  const created = await createSession(hub, { title: 'detail' });

  const detail = await fetch(hub.url + '/api/sessions/' + created.session.id, {
    headers: authHeaders(hub.token),
  });
  const body = (await detail.json()) as any;
  assert.equal(body.workspace.mode, 'worktree');
  assert.equal(body.workspace.path, created.session.workspace_path);
  assert.equal(body.workspace.branch, created.session.workspace_branch);
  assert.deepEqual(body.workspace.changes, [], 'a fresh worktree has no changes');

  writeFileSync(path.join(created.session.workspace_path, 'changed.txt'), 'x\n');
  const after = await fetch(hub.url + '/api/sessions/' + created.session.id, {
    headers: authHeaders(hub.token),
  });
  const afterBody = (await after.json()) as any;
  assert.equal(afterBody.workspace.changes.length, 1, 'the changed file is reported');
  assert.equal(afterBody.workspace.changes[0].path, 'changed.txt');
});

test('a session can be pointed at another workspace', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });
  const plain = path.join(repo.root, 'plain');
  mkdirSync(plain, { recursive: true });

  const created = await createSession(hub, { title: 'switch' });
  const first = created.session;

  const switched = await fetch(hub.url + '/api/sessions/' + first.id + '/workspace', {
    method: 'POST',
    headers: authHeaders(hub.token, { 'content-type': 'application/json' }),
    body: JSON.stringify({ workspaceMode: 'directory', directoryPath: plain }),
  });
  assert.equal(switched.status, 200);
  const body = (await switched.json()) as any;
  assert.equal(body.session.workspace_mode, 'directory');
  assert.ok(samePath(body.session.workspace_path, canonicalPath(plain)));
  assert.equal(body.previous.outcome, 'kept', 'the old worktree is kept when nobody says otherwise');
  assert.ok(existsSync(first.workspace_path), 'the old worktree is still on disk');

  const back = await fetch(hub.url + '/api/sessions/' + first.id + '/workspace', {
    method: 'POST',
    headers: authHeaders(hub.token, { 'content-type': 'application/json' }),
    body: JSON.stringify({ workspaceMode: 'worktree' }),
  });
  assert.equal(back.status, 200);
  const backBody = (await back.json()) as any;
  assert.equal(backBody.session.workspace_mode, 'worktree');
  assert.notEqual(backBody.session.workspace_path, body.session.workspace_path);
  assert.ok(existsSync(backBody.session.workspace_path), 'the new worktree is on disk');
});

test('a busy session refuses the workspace switch', async (t) => {
  const repo = createGitRepository(t);
  const hub = await startHub(t, { repoPath: repo.repoPath });
  const created = await createSession(hub, { title: 'busy' });
  hub.store.updateSession(created.session.id, { status: 'running' });

  const switched = await fetch(hub.url + '/api/sessions/' + created.session.id + '/workspace', {
    method: 'POST',
    headers: authHeaders(hub.token, { 'content-type': 'application/json' }),
    body: JSON.stringify({ workspaceMode: 'directory', directoryPath: repo.root }),
  });
  assert.equal(switched.status, 409);
  const body = (await switched.json()) as any;
  assert.equal(body.code, 'TASK_WRONG_STATE');
});

test('the base commit of a worktree can be chosen', async (t) => {
  const repo = createGitRepository(t, { commits: 2 });
  const hub = await startHub(t, { repoPath: repo.repoPath });

  const created = await createSession(hub, { title: 'base', baseRef: repo.commits[0] });
  assert.equal(created.status, 201);
  assert.equal(created.session.workspace_base_sha, repo.commits[0]);
  assert.equal(
    git(created.session.workspace_path, ['rev-parse', 'HEAD']).trim(),
    repo.commits[0],
    'the worktree starts at the commit that was named',
  );
});
