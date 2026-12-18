import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../src/db.js';
import { HUB_SCHEMA_VERSION, HubStore } from '../src/hub/index.js';
import type { HubSessionRow } from '../src/hub/index.js';
import { runCleanup } from './helpers.js';

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'starhelm-hub-store-'));
}

function sessionRow(id: string): HubSessionRow {
  return {
    id,
    title: 'session ' + id,
    harness: 'claude-code',
    workspace_path: '/wt/' + id,
    workspace_mode: 'worktree',
    workspace_repo_path: '/repo',
    workspace_branch: 'starhelm/session-' + id,
    workspace_base_sha: '0'.repeat(40),
    profile_id: null,
    provider_id: null,
    status: 'starting',
    created_at: '2026-12-06T00:00:00.000Z',
    updated_at: '2026-12-06T00:00:00.000Z',
  };
}

test('opening the hub store migrates the database', (t) => {
  const dir = tempDir();
  const store = new HubStore(path.join(dir, 'hub.db'));
  t.after(() =>
    runCleanup([
      () => store.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );
  assert.equal(store.schemaVersion(), HUB_SCHEMA_VERSION);
});

test('sessions are stored, read back and updated', (t) => {
  const dir = tempDir();
  const store = new HubStore(path.join(dir, 'hub.db'));
  t.after(() =>
    runCleanup([
      () => store.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );

  store.createSession(sessionRow('s1'));
  const found = store.getSession('s1');
  assert.ok(found);
  assert.equal(found.title, 'session s1');
  assert.equal(found.status, 'starting');
  assert.equal(store.getSession('missing'), null);

  store.updateSession('s1', { status: 'running', updated_at: '2026-12-06T01:00:00.000Z' });
  assert.equal(store.getSession('s1')?.status, 'running');

  store.createSession(sessionRow('s2'));
  assert.equal(store.listSessions().length, 2);
});

test('session events keep their order and carry a retention placeholder', (t) => {
  const dir = tempDir();
  const store = new HubStore(path.join(dir, 'hub.db'));
  t.after(() =>
    runCleanup([
      () => store.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );

  store.createSession(sessionRow('s1'));
  const first = store.appendEvent('s1', 'session.created', { harness: 'claude-code' }, '2026-12-06T00:00:01.000Z');
  const second = store.appendEvent('s1', 'session.update', { text: 'hello' }, '2026-12-06T00:00:02.000Z');
  assert.ok(second > first, 'the sequence number grows');

  const events = store.listEvents('s1');
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, 'session.created');
  assert.deepEqual(JSON.parse(events[0].payload ?? '{}'), { harness: 'claude-code' });
  assert.equal(events[0].expires_at, null);
  assert.equal(store.listEvents('other-session').length, 0);
});

test('profiles and provider snapshots are kept in their own tables', (t) => {
  const dir = tempDir();
  const store = new HubStore(path.join(dir, 'hub.db'));
  t.after(() =>
    runCleanup([
      () => store.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );

  store.upsertProfile({
    id: 'p1',
    name: 'reviewer',
    dir: '/profiles/p1',
    created_at: '2026-12-06T00:00:00.000Z',
    updated_at: '2026-12-06T00:00:00.000Z',
  });
  store.upsertProfile({
    id: 'p1',
    name: 'reviewer v2',
    dir: '/profiles/p1',
    created_at: '2026-12-06T00:00:00.000Z',
    updated_at: '2026-12-06T00:00:01.000Z',
  });
  assert.equal(store.listProfiles().length, 1);
  assert.equal(store.getProfile('p1')?.name, 'reviewer v2');

  store.recordProviderSnapshot({
    id: 'snap-1',
    provider_id: 'provider-a',
    account_label: 'work',
    captured_at: '2026-12-06T00:00:00.000Z',
    payload: null,
  });
  assert.equal(store.listProviderSnapshots().length, 1);
});

test('the hub store and the v0.1 task store share one database file', (t) => {
  const dir = tempDir();
  const dbPath = path.join(dir, 'instance.db');

  const legacy = new Store(dbPath);
  legacy.insertTask({
    id: 'task-1',
    repo_path: '/repo',
    base_sha: 'abc',
    branch: 'starhelm/task-1',
    worktree_path: '/wt',
    artifacts_dir: '/artifacts',
    status: 'verifying',
    goal: 'legacy task',
    plan_hash: null,
    plan_json: null,
    approval_json: null,
    rejection_json: null,
    executor_json: null,
    acceptance_json: null,
    failure_code: null,
    failure_reason: null,
    outcome: null,
    attempt: 1,
    created_at: '2026-12-06T00:00:00.000Z',
    updated_at: '2026-12-06T00:00:00.000Z',
    started_at: null,
    finished_at: null,
    cleanup_json: null,
  });
  legacy.close();

  const hub = new HubStore(dbPath);
  hub.createSession(sessionRow('s1'));
  assert.equal(hub.listSessions().length, 1);

  const reopened = new Store(dbPath);
  t.after(() =>
    runCleanup([
      () => reopened.close(),
      () => hub.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );
  assert.equal(reopened.listTasks().length, 1, 'the v0.1 task record is still there');
  assert.equal(reopened.getTask('task-1')?.goal, 'legacy task');
});
