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
import { createGitRepository, waitUntil } from './helpers.js';
import { FakeHubAdapter } from './support/fake-hub-adapter.js';

/**
 * The reminders of the hub (#97).
 *
 * The reminders say what is waiting for the person in front of the screen:
 * a run that finished, a session that failed, and a gate that is up. These
 * cases check the things the card asks for: every kind of waiting raises
 * one reminder that leads to the right page, the same fact never raises
 * twice, the switch turns the reminders off, and a notification never
 * carries the text of an event.
 */

interface Hub {
  readonly url: string;
  readonly token: string;
  readonly store: HubStore;
  readonly adapter: FakeHubAdapter;
  readonly runtime: SessionRuntime;
}

async function startHub(t: { after(fn: () => void | Promise<void>): void }): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-reminder-'));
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

async function createSession(hub: Hub, title: string): Promise<string> {
  const created = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ title, harness: 'fake-harness' }),
  });
  assert.equal(created.status, 201);
  const body = (await created.json()) as { session: { id: string } };
  return body.session.id;
}

interface ReminderBody {
  readonly enabled: boolean;
  readonly pending: ReadonlyArray<{
    readonly key: string;
    readonly kind: string;
    readonly sessionId: string;
    readonly sessionTitle: string;
    readonly reason: string;
    readonly title: string;
    readonly body: string;
    readonly target: string;
    readonly targetKind: string;
  }>;
  readonly raised: ReadonlyArray<{
    readonly key: string;
    readonly kind: string;
    readonly notifiedAt: string | null;
  }>;
}

async function readReminders(hub: Hub): Promise<ReminderBody> {
  const listed = await fetch(hub.url + '/api/reminders', { headers: headers(hub.token) });
  assert.equal(listed.status, 200);
  return (await listed.json()) as ReminderBody;
}

async function raise(hub: Hub, keys: readonly string[]): Promise<number> {
  const answered = await fetch(hub.url + '/api/reminders/raised', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ keys }),
  });
  assert.equal(answered.status, 200);
  const body = (await answered.json()) as { raised: number };
  return body.raised;
}

async function setSwitch(hub: Hub, enabled: boolean): Promise<void> {
  const answered = await fetch(hub.url + '/api/reminders/switch', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ enabled }),
  });
  assert.equal(answered.status, 200);
}

test('a run that finished waits for the person and leads to the session', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the first session');
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );

  const body = await readReminders(hub);
  assert.equal(body.pending.length, 1, 'the run that finished waits');
  const reminder = body.pending[0];
  assert.ok(reminder);
  assert.equal(reminder.kind, 'finished');
  assert.equal(reminder.sessionId, id);
  assert.equal(reminder.sessionTitle, 'the first session');
  assert.equal(reminder.target, '/sessions/' + id);
  assert.equal(reminder.targetKind, 'session');
  assert.match(reminder.title, /跑完/);
});

test('a session that failed waits for the person and leads to the session', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the broken session');
  hub.store.appendEvent(
    id,
    'error',
    { sessionId: id, code: 'TRANSPORT_FAILED', message: 'the bridge went away' },
    '2026-12-12T10:00:00.000Z',
  );

  const body = await readReminders(hub);
  assert.equal(body.pending.length, 1, 'the failure waits');
  const reminder = body.pending[0];
  assert.ok(reminder);
  assert.equal(reminder.kind, 'failed');
  assert.equal(reminder.target, '/sessions/' + id);
  assert.equal(reminder.targetKind, 'session');
});

test('an exit that was not confirmed raises a gate that leads to the wall', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the stuck session');
  hub.store.recordExitEvidence({
    session_id: id,
    initiator: 'host',
    reason: 'CRASHED',
    mode: 'crashed',
    duration_ms: 0,
    process_tree_confirmed: 0,
    confirmed_scope: 'harness-process',
    exit_code: null,
    signal: null,
    recorded_at: '2026-12-12T10:00:00.000Z',
    acknowledged: 0,
  });

  const body = await readReminders(hub);
  assert.equal(body.pending.length, 1, 'the gate waits');
  const reminder = body.pending[0];
  assert.ok(reminder);
  assert.equal(reminder.kind, 'gate');
  assert.equal(reminder.target, '/', 'a gate leads to the wall of the hub');
  assert.equal(reminder.targetKind, 'wall');
  assert.match(reminder.body, /闸门/);
});

test('a fact raises one reminder and never a second one', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the first session');
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );

  const first = await readReminders(hub);
  assert.equal(first.pending.length, 1);
  const key = first.pending[0]?.key;
  assert.ok(key);

  assert.equal(await raise(hub, [key]), 1, 'the reminder is raised');
  const second = await readReminders(hub);
  assert.equal(second.pending.length, 0, 'the fact does not wait a second time');
  assert.equal(second.raised.length, 1, 'the record of it is kept');
  assert.equal(second.raised[0]?.key, key);
  assert.ok(second.raised[0]?.notifiedAt, 'the record says when it was raised');

  assert.equal(await raise(hub, [key]), 0, 'the same key raises nothing a second time');
});

test('the reminders are off when the switch is off and stay off when it comes back', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the first session');
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );

  const before = await readReminders(hub);
  assert.equal(before.pending.length, 1, 'the run waits while the reminders are on');
  assert.equal(before.enabled, true);

  await setSwitch(hub, false);
  const off = await readReminders(hub);
  assert.equal(off.enabled, false);
  assert.equal(off.pending.length, 0, 'nothing waits while the reminders are off');

  // A fact that happens while the reminders are off is not released as a
  // backlog when the switch comes back on.
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T11:00:00.000Z',
  );
  await setSwitch(hub, true);
  const on = await readReminders(hub);
  assert.equal(on.enabled, true);
  assert.equal(on.pending.length, 0, 'the facts of the time the reminders were off stay out');
});

test('a notification carries no text of the event and no secret', async (t) => {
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

  const body = await readReminders(hub);
  const reminder = body.pending[0];
  assert.ok(reminder, 'the failure waits');
  assert.doesNotMatch(reminder.body, /ghp_secretvalue/, 'the text of the event stays in the stream');
  assert.doesNotMatch(reminder.body, /GITHUB_TOKEN/, 'the name of the secret stays out');
  assert.match(reminder.body, /连接中断/, 'the hub names the reason in its own words');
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

  const body = await readReminders(hub);
  const reminder = body.pending[0];
  assert.ok(reminder);
  assert.equal(reminder.reason, 'UNKNOWN', 'the code of the harness does not come along');
  assert.doesNotMatch(reminder.body, /SOME_CODE_FROM_A_HARNESS/);
});

test('the title of a session is masked before it goes into a notification', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'fix the login GITHUB_TOKEN=ghp_secretvalue1234567890');
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );

  const body = await readReminders(hub);
  const reminder = body.pending[0];
  assert.ok(reminder);
  assert.doesNotMatch(reminder.body, /ghp_secretvalue/, 'the key in the title stays inside');
});

test('a key the hub did not offer raises nothing', async (t) => {
  const hub = await startHub(t);
  await createSession(hub, 'the first session');
  assert.equal(await raise(hub, ['finished:made-up#1']), 0, 'a made up key raises nothing');
  const body = await readReminders(hub);
  assert.equal(body.raised.length, 0, 'nothing is written into the record of the hub');
});

test('the keys of the reminders have to be strings', async (t) => {
  const hub = await startHub(t);
  for (const keys of [[' '], [42], 'not-an-array']) {
    const refused = await fetch(hub.url + '/api/reminders/raised', {
      method: 'POST',
      headers: headers(hub.token),
      body: JSON.stringify({ keys }),
    });
    assert.equal(refused.status, 400, 'the request is refused: ' + JSON.stringify(keys));
  }
  // A request without keys is a request that raises nothing: it is not a
  // mistake, it is a poll that had nothing to raise.
  const empty = await fetch(hub.url + '/api/reminders/raised', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ keys: [] }),
  });
  assert.equal(empty.status, 200);
  assert.equal(((await empty.json()) as { raised: number }).raised, 0);
});

test('the hub answers a request that was refused the token', async (t) => {
  const hub = await startHub(t);
  const refused = await fetch(hub.url + '/api/reminders', {
    headers: { authorization: 'Bearer not-the-token' },
  });
  assert.equal(refused.status, 401);
});

test('looking at the reminders changes nothing in the session', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the first session');
  hub.store.appendEvent(
    id,
    'turn.finished',
    { sessionId: id, stopReason: 'end_turn' },
    '2026-12-12T10:00:00.000Z',
  );

  const before = hub.store.replayEvents(id).length;
  await readReminders(hub);
  await readReminders(hub);
  assert.equal(hub.store.replayEvents(id).length, before, 'the stream of the session is untouched');
});

test('a session that runs over http waits for the person when its turn ends', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'the running session');

  const started = await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(started.status, 200);

  const prompted = await fetch(hub.url + '/api/sessions/' + id + '/prompt', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ text: '把文件改一下' }),
  });
  assert.equal(prompted.status, 202);
  await waitUntil(() => hub.adapter.promptCalls.length > 0);
  await waitUntil(() =>
    hub.store.replayEvents(id).some((row) => row.kind === 'turn.finished'),
  );

  // The harness runs the way it did before the reminders existed, and the
  // reminder is built out of the event it wrote into the stream.
  assert.deepEqual(hub.adapter.promptCalls, ['把文件改一下']);
  const body = await readReminders(hub);
  assert.equal(body.pending.length, 1, 'the run that finished waits');
  const reminder = body.pending[0];
  assert.ok(reminder);
  assert.equal(reminder.kind, 'finished');
  assert.equal(reminder.sessionId, id);
  assert.equal(reminder.target, '/sessions/' + id);
});
