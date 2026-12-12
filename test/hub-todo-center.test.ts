import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  EventBus,
  HubAuth,
  HubStore,
  SessionRuntime,
  createHubServer,
} from '../src/hub/index.js';
import { createGitRepository } from './helpers.js';
import { FakeHubAdapter } from './support/fake-hub-adapter.js';

/**
 * The todo centre of the hub (#97).
 *
 * The centre is the one place where the things that wait are shown: a
 * session that waits for the next instruction, a permission request nobody
 * answered yet, and a session that failed or an exit that was never
 * confirmed. These cases check what the card asks for: the three kinds of
 * waiting are in one list, every entry leads to the right page, the list
 * holds every waiting thing once when three harnesses run at the same
 * time, and an entry never carries the text of an event.
 */

interface Hub {
  readonly url: string;
  readonly token: string;
  readonly store: HubStore;
  readonly adapter: FakeHubAdapter;
  readonly runtime: SessionRuntime;
}

async function startHub(t: { after(fn: () => void | Promise<void>): void }): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-todo-'));
  const auth = new HubAuth({ home });
  const store = new HubStore(path.join(home, 'hub.db'));
  const bus = new EventBus(store);
  const adapter = new FakeHubAdapter();
  const runtime = new SessionRuntime({
    store,
    bus,
    adapters: { [adapter.id]: adapter },
  });
  const repo = createGitRepository(t);
  const handle = await createHubServer({
    store,
    auth,
    port: 0,
    bus,
    runtime,
    workspaces: { root: path.join(home, 'workspaces'), repoPath: repo.repoPath },
  });
  t.after(async () => {
    await handle.close();
    store.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort: a lingering handle must not fail the case.
    }
  });
  return { url: handle.url, token: auth.ensureToken(), store, adapter, runtime };
}

function headers(token: string): Record<string, string> {
  return { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
}

async function createSession(hub: Hub, title: string, harness = 'fake-harness'): Promise<string> {
  const created = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ title, harness }),
  });
  assert.equal(created.status, 201);
  const body = (await created.json()) as { session: { id: string } };
  return body.session.id;
}

interface TodoView {
  readonly key: string;
  readonly category: string;
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly harness: string | null;
  readonly reason: string;
  readonly title: string;
  readonly body: string;
  readonly target: string;
  readonly targetKind: string;
  readonly waiting: boolean;
  readonly request: {
    readonly toolTitle: string;
    readonly detail: string;
    readonly decision: { readonly outcome: string };
  } | null;
}

interface TodoBody {
  readonly enabled: boolean;
  readonly todos: ReadonlyArray<TodoView>;
  readonly sessions: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly raised: ReadonlyArray<{ readonly key: string }>;
}

async function readTodos(hub: Hub): Promise<TodoBody> {
  const listed = await fetch(hub.url + '/api/todos', { headers: headers(hub.token) });
  assert.equal(listed.status, 200);
  return (await listed.json()) as TodoBody;
}

/** The entries of one kind of waiting. */
function ofCategory(body: TodoBody, category: string): TodoView[] {
  return body.todos.filter((entry) => entry.category === category);
}

test('the three kinds of waiting are in one list', async (t) => {
  const hub = await startHub(t);
  const input = await createSession(hub, 'the finished session');
  const approval = await createSession(hub, 'the asking session');
  const failed = await createSession(hub, 'the broken session');
  const gate = await createSession(hub, 'the stuck session');

  hub.store.appendEvent(
    input,
    'turn.finished',
    { sessionId: input, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );
  hub.store.appendEvent(
    approval,
    'permission.requested',
    {
      sessionId: approval,
      toolCall: { toolCallId: 'call-1', title: 'write the file', kind: 'execute' },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
    },
    '2026-12-12T10:00:01.000Z',
  );
  hub.store.appendEvent(
    failed,
    'error',
    { sessionId: failed, code: 'TRANSPORT_FAILED', message: 'the bridge went away' },
    '2026-12-12T10:00:02.000Z',
  );
  hub.store.recordExitEvidence({
    session_id: gate,
    initiator: 'host',
    reason: 'CRASHED',
    mode: 'crashed',
    duration_ms: 0,
    process_tree_confirmed: 0,
    confirmed_scope: 'harness-process',
    exit_code: null,
    signal: null,
    recorded_at: '2026-12-12T10:00:03.000Z',
    acknowledged: 0,
  });

  const body = await readTodos(hub);
  assert.equal(body.todos.length, 4, 'the four things that wait are in one list');

  const waitingForInput = ofCategory(body, 'input');
  assert.equal(waitingForInput.length, 1, 'the session that finished waits for the next step');
  assert.equal(waitingForInput[0]?.sessionId, input);
  assert.equal(waitingForInput[0]?.reason, 'WAITING_INPUT');

  const waitingForApproval = ofCategory(body, 'approval');
  assert.equal(waitingForApproval.length, 1, 'the request nobody answered waits');
  assert.equal(waitingForApproval[0]?.sessionId, approval);
  assert.equal(waitingForApproval[0]?.waiting, true);
  assert.equal(waitingForApproval[0]?.reason, 'WAITING_APPROVAL');
  assert.equal(waitingForApproval[0]?.request?.toolTitle, 'write the file');
  assert.equal(waitingForApproval[0]?.request?.decision.outcome, '', 'nobody answered it yet');

  const failures = ofCategory(body, 'failure');
  assert.equal(failures.length, 2, 'the failure and the gate wait as well');
  assert.deepEqual(
    failures.map((entry) => entry.sessionId).sort(),
    [failed, gate].sort(),
  );
});

test('every entry leads to the page of its session or to the wall', async (t) => {
  const hub = await startHub(t);
  const input = await createSession(hub, 'the finished session');
  const approval = await createSession(hub, 'the asking session');
  const failed = await createSession(hub, 'the broken session');
  const gate = await createSession(hub, 'the stuck session');

  hub.store.appendEvent(
    input,
    'turn.finished',
    { sessionId: input, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );
  hub.store.appendEvent(
    approval,
    'permission.requested',
    {
      sessionId: approval,
      toolCall: { toolCallId: 'call-1', title: 'write the file', kind: 'execute' },
    },
    '2026-12-12T10:00:01.000Z',
  );
  hub.store.appendEvent(
    failed,
    'error',
    { sessionId: failed, code: 'TRANSPORT_FAILED', message: 'the bridge went away' },
    '2026-12-12T10:00:02.000Z',
  );
  hub.store.recordExitEvidence({
    session_id: gate,
    initiator: 'host',
    reason: 'CRASHED',
    mode: 'crashed',
    duration_ms: 0,
    process_tree_confirmed: 0,
    confirmed_scope: 'harness-process',
    exit_code: null,
    signal: null,
    recorded_at: '2026-12-12T10:00:03.000Z',
    acknowledged: 0,
  });

  const body = await readTodos(hub);
  const targetOf = (sessionId: string): string | undefined =>
    body.todos.find((entry) => entry.sessionId === sessionId)?.target;
  assert.equal(targetOf(input), '/sessions/' + input, 'a session leads to its own page');
  assert.equal(targetOf(approval), '/sessions/' + approval);
  assert.equal(targetOf(failed), '/sessions/' + failed);
  assert.equal(targetOf(gate), '/', 'a gate leads to the wall of the hub');
  assert.equal(
    body.todos.find((entry) => entry.sessionId === gate)?.targetKind,
    'wall',
  );
});

test('three harnesses at the same time hold every waiting thing in this one list', async (t) => {
  const hub = await startHub(t);
  const harnesses = ['claude-code', 'codex', 'deepseek'];
  const sessions: string[] = [];
  for (const [index, harness] of harnesses.entries()) {
    const id = await createSession(hub, 'the ' + harness + ' session', harness);
    sessions.push(id);
    hub.store.appendEvent(
      id,
      'turn.finished',
      { sessionId: id, stopReason: 'end_turn' },
      '2026-12-12T10:00:0' + String(index) + '.000Z',
    );
    hub.store.appendEvent(
      id,
      'permission.requested',
      {
        sessionId: id,
        toolCall: { toolCallId: 'call-' + harness, title: 'write the file', kind: 'execute' },
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
        decision: { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once' },
      },
      '2026-12-12T10:00:1' + String(index) + '.000Z',
    );
  }

  const body = await readTodos(hub);
  const keys = new Set(body.todos.map((entry) => entry.key));
  assert.equal(keys.size, body.todos.length, 'no thing waits twice');
  assert.equal(body.todos.length, 6, 'three sessions and three requests wait');
  assert.equal(ofCategory(body, 'input').length, 3, 'the three sessions wait for the next step');
  assert.equal(ofCategory(body, 'approval').length, 3, 'the three requests are in the same list');

  for (const id of sessions) {
    const waiting = body.todos.filter((entry) => entry.sessionId === id);
    assert.equal(
      waiting.filter((entry) => entry.category === 'input').length,
      1,
      'the session waits once',
    );
    assert.equal(
      waiting.filter((entry) => entry.category === 'approval').length,
      1,
      'the request of the session is in the list once',
    );
  }
  assert.deepEqual(
    [...new Set(body.todos.map((entry) => entry.harness))].sort(),
    [...harnesses].sort(),
    'the harnesses that run at the same time are all in the list',
  );
  const answered = ofCategory(body, 'approval').filter((entry) => entry.request !== null);
  assert.equal(
    answered.filter((entry) => entry.request?.decision.outcome === 'selected').length,
    3,
    'the requests the hub answered are still shown, and they are marked as answered',
  );
  assert.equal(
    ofCategory(body, 'approval').filter((entry) => entry.waiting).length,
    0,
    'a request the hub answered does not wait any more',
  );
});

test('an entry carries no text of the event and no secret', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the session with the key');
  hub.store.appendEvent(
    id,
    'error',
    {
      sessionId: id,
      code: 'TRANSPORT_FAILED',
      message: 'the bridge died with GITHUB_TOKEN=ghp_secretvalue1234567890 in it',
    },
    '2026-12-12T10:00:00.000Z',
  );

  const body = await readTodos(hub);
  const entry = body.todos[0];
  assert.ok(entry, 'the failure waits');
  assert.doesNotMatch(entry.body, /ghp_secretvalue/, 'the text of the event stays in the stream');
  assert.doesNotMatch(entry.body, /GITHUB_TOKEN/, 'the name of the secret stays out');
  assert.match(entry.body, /连接中断/, 'the hub names the reason in its own words');
});

test('the title of a session is masked before it goes into an entry', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'fix the login GITHUB_TOKEN=ghp_secretvalue1234567890');
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );

  const body = await readTodos(hub);
  const entry = body.todos[0];
  assert.ok(entry);
  assert.doesNotMatch(entry.body, /ghp_secretvalue/, 'the key in the title stays inside');
});

test('a reason the hub does not know is named as unknown', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the session');
  hub.store.appendEvent(
    id,
    'error',
    { sessionId: id, code: 'SOME_CODE_FROM_A_HARNESS', message: 'a message of a harness' },
    '2026-12-12T10:00:00.000Z',
  );

  const body = await readTodos(hub);
  const entry = body.todos[0];
  assert.ok(entry);
  assert.equal(entry.reason, 'UNKNOWN', 'the code of the harness does not come along');
  assert.doesNotMatch(entry.body, /SOME_CODE_FROM_A_HARNESS/);
});

test('looking at the list changes nothing in the session', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the first session');
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );

  const before = hub.store.replayEvents(id).length;
  await readTodos(hub);
  await readTodos(hub);
  assert.equal(hub.store.replayEvents(id).length, before, 'the stream of the session is untouched');
});

test('the reminders can be turned off while the things that wait stay', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the first session');
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );

  const before = await readTodos(hub);
  assert.equal(before.todos.length, 1, 'the run waits while the reminders are on');
  assert.equal(before.enabled, true);

  const answered = await fetch(hub.url + '/api/reminders/switch', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(answered.status, 200);

  const off = await readTodos(hub);
  assert.equal(off.enabled, false, 'the switch is off');
  assert.equal(off.todos.length, 1, 'the session still waits for the next step');

  const reminders = await fetch(hub.url + '/api/reminders', { headers: headers(hub.token) });
  const reminderBody = (await reminders.json()) as { pending: unknown[] };
  assert.equal(reminderBody.pending.length, 0, 'nothing is raised any more');
});

test('the hub answers a request that was refused the token', async (t) => {
  const hub = await startHub(t);
  const refused = await fetch(hub.url + '/api/todos', {
    headers: { authorization: 'Bearer not-the-token' },
  });
  assert.equal(refused.status, 401);
});

test('the list of the permissions and the list of the reminders still answer', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the first session');
  hub.store.appendEvent(
    id,
    'permission.requested',
    {
      sessionId: id,
      toolCall: { toolCallId: 'call-1', title: 'write the file', kind: 'execute' },
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
      decision: { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once' },
    },
    '2026-12-12T10:00:00.000Z',
  );

  const permissions = await fetch(hub.url + '/api/permissions', { headers: headers(hub.token) });
  assert.equal(permissions.status, 200);
  const permissionBody = (await permissions.json()) as { requests: unknown[] };
  assert.equal(permissionBody.requests.length, 1, 'the centre of the permissions still answers');

  const reminders = await fetch(hub.url + '/api/reminders', { headers: headers(hub.token) });
  assert.equal(reminders.status, 200);
});
