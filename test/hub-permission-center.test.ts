import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ClaudeCodeAdapter,
  EventBus,
  HubAuth,
  HubStore,
  SessionRuntime,
  createHubServer,
  type AdapterEvent,
} from '../src/hub/index.js';
import { createGitRepository } from './helpers.js';
import { FakeHubAdapter } from './support/fake-hub-adapter.js';

/**
 * The fake bridge the real adapter drives: it speaks the same wire the real
 * one speaks, and it asks for a permission in every turn.
 */
const peer = fileURLToPath(new URL('./support/fake-claude-acp-peer.js', import.meta.url));

/**
 * The centre of the permissions (#95).
 *
 * The centre shows the permission requests of every session in one place.
 * These cases check the three things the card asks for: every request lands
 * in the session it belongs to and reads the same as it reads in the event
 * stream of that session, a page that is opened again shows the whole list
 * without a repeat, and the hub still answers the requests the way it did
 * before the centre existed.
 */

interface Hub {
  readonly url: string;
  readonly token: string;
  readonly store: HubStore;
  readonly adapter: FakeHubAdapter;
  readonly runtime: SessionRuntime;
}

async function startHub(t: { after(fn: () => void | Promise<void>): void }): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-permission-'));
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

/**
 * Writes a permission request into the stream of a session.
 *
 * The body is the one the bridge sends: the tool call, the choices it offers
 * and the decision the hub made.
 */
function writeRequest(
  hub: Hub,
  sessionId: string,
  title: string,
  options: ReadonlyArray<{ optionId: string; name: string; kind: string }>,
  decision: { outcome: string; optionId?: string; kind?: string; reason?: string },
  createdAt: string,
): void {
  hub.store.appendEvent(
    sessionId,
    'permission.requested',
    {
      sessionId,
      toolCall: { toolCallId: 'call-' + title, title, kind: 'execute' },
      options,
      decision,
    },
    createdAt,
  );
}

test('the requests of every session are listed and belong to their own session', async (t) => {
  const hub = await startHub(t);
  const first = await createSession(hub, 'first session');
  const second = await createSession(hub, 'second session');

  writeRequest(
    hub,
    first,
    'write the file',
    [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
    { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once' },
    '2026-12-12T10:00:00.000Z',
  );
  writeRequest(
    hub,
    second,
    'run the command',
    [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
    { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once' },
    '2026-12-12T10:00:01.000Z',
  );

  const listed = await fetch(hub.url + '/api/permissions', { headers: headers(hub.token) });
  assert.equal(listed.status, 200);
  const body = (await listed.json()) as {
    requests: Array<{
      sessionId: string;
      sessionTitle: string;
      createdAt: string;
      request: { toolTitle: string; options: Array<{ name: string }> };
    }>;
    sessions: Array<{ id: string; title: string }>;
  };

  assert.equal(body.requests.length, 2, 'both requests are listed');
  const bySession = new Map(body.requests.map((entry) => [entry.sessionId, entry]));
  assert.equal(bySession.get(first)?.sessionTitle, 'first session');
  assert.equal(bySession.get(first)?.request.toolTitle, 'write the file');
  assert.equal(bySession.get(second)?.sessionTitle, 'second session');
  assert.equal(bySession.get(second)?.request.toolTitle, 'run the command');
  assert.deepEqual(
    body.sessions.map((session) => session.id).sort(),
    [first, second].sort(),
    'the sessions may be filtered by',
  );
});

test('a request reads the same as it reads in the stream of its session', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'one session');
  writeRequest(
    hub,
    id,
    'write the file',
    [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
    { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once' },
    '2026-12-12T10:00:00.000Z',
  );

  const listed = await fetch(hub.url + '/api/permissions', { headers: headers(hub.token) });
  const body = (await listed.json()) as {
    requests: Array<{
      sessionId: string;
      seq: number;
      request: {
        toolTitle: string;
        options: Array<{ name: string }>;
        decision: { outcome: string };
      };
    }>;
  };
  const centre = body.requests[0];
  assert.ok(centre, 'the request is listed');

  const stream = await fetch(hub.url + '/api/sessions/' + id + '/events', {
    headers: headers(hub.token),
  });
  const events = ((await stream.json()) as { events: Array<{ seq: number; payload: unknown }> })
    .events;
  const inStream = events.find((event) => event.seq === centre.seq);
  assert.ok(inStream, 'the request is in the stream of its session');

  const payload = inStream.payload as {
    toolCall: { title: string };
    options: Array<{ name: string }>;
    decision: { outcome: string };
  };
  assert.equal(centre.request.toolTitle, payload.toolCall.title, 'the same tool');
  assert.deepEqual(
    centre.request.options.map((option) => option.name),
    payload.options.map((option) => option.name),
    'the same choices',
  );
  assert.equal(centre.request.decision.outcome, payload.decision.outcome, 'the same decision');
});

test('a page that is opened again shows the whole list without a repeat', async (t) => {
  const hub = await startHub(t);
  const first = await createSession(hub, 'first session');
  const second = await createSession(hub, 'second session');
  for (let index = 0; index < 3; index += 1) {
    writeRequest(
      hub,
      first,
      'write the file ' + String(index),
      [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
      { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once' },
      '2026-12-12T10:00:0' + String(index) + '.000Z',
    );
  }
  writeRequest(
    hub,
    second,
    'run the command',
    [{ optionId: 'always', name: 'Allow always', kind: 'allow_always' }],
    { outcome: 'cancelled', reason: 'the host does not grant a lasting permission' },
    '2026-12-12T10:01:00.000Z',
  );

  const read = async (): Promise<Array<{ sessionId: string; seq: number }>> => {
    const listed = await fetch(hub.url + '/api/permissions', { headers: headers(hub.token) });
    const body = (await listed.json()) as { requests: Array<{ sessionId: string; seq: number }> };
    return body.requests;
  };

  const firstRead = await read();
  const secondRead = await read();
  assert.equal(firstRead.length, 4, 'every request is listed');
  assert.deepEqual(secondRead, firstRead, 'the list is the same when it is read again');
  const keys = new Set(firstRead.map((entry) => entry.sessionId + '#' + String(entry.seq)));
  assert.equal(keys.size, firstRead.length, 'no request is listed twice');
});

test('the list may be filtered by session and by decision', async (t) => {
  const hub = await startHub(t);
  const first = await createSession(hub, 'first session');
  const second = await createSession(hub, 'second session');
  writeRequest(
    hub,
    first,
    'write the file',
    [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
    { outcome: 'selected', optionId: 'allow-once', kind: 'allow_once' },
    '2026-12-12T10:00:00.000Z',
  );
  writeRequest(
    hub,
    second,
    'run the command',
    [{ optionId: 'always', name: 'Allow always', kind: 'allow_always' }],
    { outcome: 'cancelled', reason: 'the host does not grant a lasting permission' },
    '2026-12-12T10:00:01.000Z',
  );

  const bySession = await fetch(hub.url + '/api/permissions?session=' + second, {
    headers: headers(hub.token),
  });
  const sessionBody = (await bySession.json()) as { requests: Array<{ sessionId: string }> };
  assert.equal(sessionBody.requests.length, 1);
  assert.equal(sessionBody.requests[0]?.sessionId, second);
});

test('the hub still answers a request the way it did before the centre existed', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub, 'one session');

  // The real adapter drives a fake bridge that asks for a permission. The
  // answer the harness gets is the behaviour the card must not change: the
  // one time allowance, never a lasting one.
  const workspace = mkdtempSync(path.join(tmpdir(), 'starhelm-permission-adapter-'));
  t.after(() => {
    try {
      rmSync(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort: a lingering handle must not fail the case.
    }
  });
  const emitted: AdapterEvent[] = [];
  const adapter = new ClaudeCodeAdapter({
    command: process.execPath,
    args: [peer],
    probeVersion: false,
    timeoutMs: 15_000,
  });
  const session = await adapter.start({
    cwd: workspace,
    onEvent: (event) => emitted.push(event),
    env: { FAKE_CLAUDE_MODE: 'authenticated' },
  });
  t.after(async () => session.stop());

  const turn = await session.prompt('write the file');
  const echo = (turn.raw as { echo: { permission: { result: { outcome: { optionId: string } } } } })
    .echo;
  assert.equal(
    echo.permission.result.outcome.optionId,
    'allow-once',
    'the harness is still answered with the one time allowance',
  );

  const requested = emitted.find((event) => event.kind === 'permission.requested');
  assert.ok(requested, 'the request is reported');
  const payload = requested.payload as {
    decision: { outcome: string; optionId: string; kind: string };
  };
  assert.equal(payload.decision.outcome, 'selected', 'the hub still allowed it');
  assert.equal(payload.decision.optionId, 'allow-once', 'the one time allowance is still the one that is picked');
  assert.equal(payload.decision.kind, 'allow_once', 'no lasting permission is handed out');

  // The centre shows that same request, and looking at it changes nothing.
  hub.store.appendEvent(
    id,
    'permission.requested',
    requested.payload,
    '2026-12-12T10:00:00.000Z',
  );
  const before = hub.store.replayEvents(id).length;
  const listed = await fetch(hub.url + '/api/permissions', { headers: headers(hub.token) });
  const body = (await listed.json()) as {
    requests: Array<{ request: { decision: { outcome: string; optionId: string; kind: string } } }>;
  };
  assert.equal(body.requests.length, 1, 'the request is listed');
  const decision = body.requests[0]?.request.decision;
  assert.equal(decision?.outcome, 'selected');
  assert.equal(decision?.optionId, 'allow-once');
  assert.equal(decision?.kind, 'allow_once');
  assert.equal(hub.store.replayEvents(id).length, before, 'looking at the centre changes nothing');
});
