import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store, type TaskRow } from '../src/db.js';
import { EventBus, HubAuth, HubStore, createHubServer } from '../src/hub/index.js';
import { TaskConfirmations } from '../src/hub/confirmations.js';

/**
 * 人工确认与拒绝：中枢这一侧的窄屏入口（#106）。
 *
 * These cases check what the card asks for: the plans that wait for a person
 * are listed with their hash, the confirmation carries the identity of the
 * person and the hash of the plan, a hash that does not match is refused,
 * a rejection needs a reason, and a hub without a task library says so
 * instead of showing an empty list.
 */

const PLAN_HASH = 'a'.repeat(64);

interface Hub {
  readonly url: string;
  readonly token: string;
  readonly tasks: Store;
}

/**
 * Starts a hub with a task library that holds one plan that waits.
 *
 * The library is the file starhelm.db of the core; the hub reads it the way
 * the core writes it.
 */
async function startHub(
  t: { after(fn: () => void | Promise<void>): void },
  options: { withLibrary?: boolean } = {},
): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-confirm-'));
  const auth = new HubAuth({ home });
  const store = new HubStore(path.join(home, 'hub.db'));
  const bus = new EventBus(store);
  const dbPath = path.join(home, 'starhelm.db');
  const tasks = new Store(dbPath);
  tasks.insertTask(planRow('task-1'));
  const confirmations = new TaskConfirmations({
    dbPath: options.withLibrary === false ? path.join(home, 'missing.db') : dbPath,
  });
  const handle = await createHubServer({
    store,
    auth,
    port: 0,
    bus,
    confirmations,
  });
  t.after(async () => {
    await handle.close();
    confirmations.close();
    tasks.close();
    store.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort: a lingering handle must not fail the case.
    }
  });
  return { url: handle.url, token: auth.ensureToken(), tasks };
}

/** One task that waits for a person to confirm its plan. */
function planRow(id: string): TaskRow {
  const at = '2026-12-13T00:00:00.000Z';
  return {
    id,
    repo_path: 'C:/repo',
    base_sha: 'b'.repeat(40),
    branch: 'starhelm/task-1',
    worktree_path: 'C:/repo/.worktrees/task-1',
    artifacts_dir: 'C:/repo/.artifacts/task-1',
    status: 'awaiting_approval',
    goal: '把待办中心改成窄屏也能用',
    plan_hash: PLAN_HASH,
    plan_json: JSON.stringify({
      objective: '让待办中心在 375px 下可读可操作',
      scope: { allowedPaths: ['web/src'], deniedPaths: ['web/dist'] },
      acceptanceCriteria: [{ id: 'ac-1', description: '375px 下待办可见' }],
      branch: 'starhelm/task-1',
      repoPath: 'C:/repo',
      checks: [{ id: 'unit', title: 'unit tests', required: true }],
      planHash: PLAN_HASH,
    }),
    approval_json: null,
    rejection_json: null,
    executor_json: null,
    acceptance_json: null,
    failure_code: null,
    failure_reason: null,
    outcome: null,
    attempt: 0,
    created_at: at,
    updated_at: at,
    started_at: null,
    finished_at: null,
    cleanup_json: null,
  };
}

function headers(token: string): Record<string, string> {
  return { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
}

interface ConfirmationBody {
  readonly state: string;
  readonly reason: string;
  readonly confirmations: ReadonlyArray<{
    readonly taskId: string;
    readonly objective: string;
    readonly planHash: string;
    readonly allowedPaths: readonly string[];
    readonly acceptanceCriteria: ReadonlyArray<{ readonly id: string; readonly description: string }>;
  }>;
}

async function readConfirmations(hub: Hub): Promise<ConfirmationBody> {
  const listed = await fetch(hub.url + '/api/confirmations', { headers: headers(hub.token) });
  assert.equal(listed.status, 200);
  return (await listed.json()) as ConfirmationBody;
}

test('the plans that wait are listed with their hash', async (t) => {
  const hub = await startHub(t);
  const body = await readConfirmations(hub);
  assert.equal(body.state, 'ok');
  assert.equal(body.confirmations.length, 1);
  const plan = body.confirmations[0];
  assert.equal(plan.taskId, 'task-1');
  assert.equal(plan.objective, '让待办中心在 375px 下可读可操作');
  // The hash of the plan is what the confirmation is bound to; it has to be
  // the whole one, not a part of it.
  assert.equal(plan.planHash, PLAN_HASH);
  assert.deepEqual([...plan.allowedPaths], ['web/src']);
  assert.equal(plan.acceptanceCriteria.length, 1);
});

test('a confirmation carries the identity of the person and the hash of the plan', async (t) => {
  const hub = await startHub(t);
  const approved = await fetch(hub.url + '/api/confirmations/task-1/approve', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ approvedBy: 'human:phone', planHash: PLAN_HASH }),
  });
  assert.equal(approved.status, 200);
  const row = hub.tasks.getTask('task-1');
  assert.ok(row);
  assert.equal(row.status, 'approved');
  const approval = JSON.parse(row.approval_json ?? '{}') as {
    readonly approvedBy: string;
    readonly planHash: string;
  };
  assert.equal(approval.approvedBy, 'human:phone');
  assert.equal(approval.planHash, PLAN_HASH);
});

test('a confirmation without an identity is refused', async (t) => {
  const hub = await startHub(t);
  const refused = await fetch(hub.url + '/api/confirmations/task-1/approve', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ approvedBy: '  ', planHash: PLAN_HASH }),
  });
  assert.equal(refused.status, 400);
  const row = hub.tasks.getTask('task-1');
  assert.equal(row?.status, 'awaiting_approval');
});

test('a confirmation of another plan is refused and the task keeps waiting', async (t) => {
  const hub = await startHub(t);
  const refused = await fetch(hub.url + '/api/confirmations/task-1/approve', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ approvedBy: 'human:phone', planHash: 'c'.repeat(64) }),
  });
  assert.equal(refused.status, 409);
  const body = (await refused.json()) as { readonly code: string };
  assert.equal(body.code, 'APPROVAL_MISMATCH');
  const row = hub.tasks.getTask('task-1');
  assert.equal(row?.status, 'awaiting_approval');
  assert.equal(row?.approval_json, null);
});

test('a rejection needs a reason and is written down', async (t) => {
  const hub = await startHub(t);
  const withoutReason = await fetch(hub.url + '/api/confirmations/task-1/reject', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ rejectedBy: 'human:phone', reason: '   ' }),
  });
  assert.equal(withoutReason.status, 400);

  const rejected = await fetch(hub.url + '/api/confirmations/task-1/reject', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ rejectedBy: 'human:phone', reason: '范围不对，先说清楚' }),
  });
  assert.equal(rejected.status, 200);
  const row = hub.tasks.getTask('task-1');
  assert.equal(row?.status, 'rejected');
  const rejection = JSON.parse(row?.rejection_json ?? '{}') as {
    readonly rejectedBy: string;
    readonly reason: string;
  };
  assert.equal(rejection.rejectedBy, 'human:phone');
  assert.equal(rejection.reason, '范围不对，先说清楚');
});

test('a hub without a task library says so instead of showing nothing', async (t) => {
  const hub = await startHub(t, { withLibrary: false });
  const body = await readConfirmations(hub);
  assert.equal(body.state, 'unavailable');
  assert.notEqual(body.reason, '');
  assert.equal(body.confirmations.length, 0);
});
