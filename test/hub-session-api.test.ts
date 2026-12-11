import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ErrorCode, StarHelmError } from '../src/errors.js';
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
 * The api of the session detail page (M1-5).
 *
 * The page of a session needs four things from the hub: a way to start the
 * session, a way to send it a message, a way to stop it and a way to open
 * the work tree of the session. These cases check them over real http.
 */

interface Hub {
  readonly url: string;
  readonly token: string;
  readonly adapter: FakeHubAdapter;
  readonly opened: string[];
}

async function startHub(t: { after(fn: () => void | Promise<void>): void }): Promise<Hub> {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-session-api-'));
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
  // The opener of the work tree is handed in, so the case does not open a
  // window on the machine of the person who runs the tests.
  const opened: string[] = [];
  const handle = await createHubServer({
    store,
    auth,
    port: 0,
    bus,
    runtime,
    openDirectory: async (directoryPath: string) => {
      opened.push(directoryPath);
      return true;
    },
    workspaces: { root: path.join(home, 'workspaces'), repoPath: repo.repoPath },
  });
  t.after(async () => {
    await handle.close();
    store.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort on Windows: a lingering handle must not fail the case.
    }
  });
  return { url: handle.url, token: auth.ensureToken(), adapter, opened };
}

function headers(token: string): Record<string, string> {
  return { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
}

async function createSession(hub: Hub): Promise<string> {
  const created = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ title: 'detail session', harness: 'fake-harness' }),
  });
  assert.equal(created.status, 201);
  const body = (await created.json()) as { session: { id: string } };
  return body.session.id;
}

test('a session is started, prompted and stopped over http', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);

  const started = await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(started.status, 200);
  assert.equal(hub.adapter.startCalls, 1);
  const startedBody = (await started.json()) as { session: { status: string } };
  assert.equal(startedBody.session.status, 'running');

  const prompted = await fetch(hub.url + '/api/sessions/' + id + '/prompt', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ text: '把文件改一下' }),
  });
  assert.equal(prompted.status, 202);
  await waitUntil(() => hub.adapter.promptCalls.length > 0);
  assert.deepEqual(hub.adapter.promptCalls, ['把文件改一下']);

  const stopped = await fetch(hub.url + '/api/sessions/' + id + '/stop', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(stopped.status, 200);
  const stoppedBody = (await stopped.json()) as { code: string; session: { status: string } };
  assert.equal(stoppedBody.code, 'STOPPED');
  assert.equal(stoppedBody.session.status, 'stopped');
  assert.equal(hub.adapter.stopCalls, 1);
});

test('a second stop is refused and does not reach the harness again', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);
  await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });

  const first = await fetch(hub.url + '/api/sessions/' + id + '/stop', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(first.status, 200);

  const second = await fetch(hub.url + '/api/sessions/' + id + '/stop', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(second.status, 409, 'a stop that already happened is refused');
  const body = (await second.json()) as { code: string };
  assert.equal(body.code, 'TASK_WRONG_STATE');
  assert.equal(hub.adapter.stopCalls, 1, 'the harness is stopped once');
});

test('a start that fails because the harness is not there is refused with a 4xx', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);
  hub.adapter.failWith = new StarHelmError(
    ErrorCode.AdapterLaunchFailed,
    'the bridge of the harness is not there',
    {},
  );

  const started = await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(started.status, 400, 'a harness that cannot be started is not a crash of the hub');
  const body = (await started.json()) as { code: string };
  assert.equal(body.code, 'ADAPTER_LAUNCH_FAILED');
});

test('a harness without an identity is refused with a 4xx', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);
  hub.adapter.failWith = new StarHelmError(ErrorCode.AdapterAuthRequired, 'the harness is not logged in', {});

  const started = await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(started.status, 403, 'a harness without an identity is refused, not a crash');
  const body = (await started.json()) as { code: string };
  assert.equal(body.code, 'ADAPTER_AUTH_REQUIRED');
});

test('a session that is still starting is not deleted', async (t) => {
  const hub = await startHub(t);
  hub.adapter.startDelayMs = 200;
  const id = await createSession(hub);

  // The start is on its way: the row of the session does not say that it
  // runs yet, but the harness is already coming up.
  const starting = fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });
  await waitUntil(() => hub.adapter.startCalls > 0);

  const removed = await fetch(hub.url + '/api/sessions/' + id + '?confirm=true', {
    method: 'DELETE',
    headers: headers(hub.token),
  });
  assert.equal(removed.status, 409, 'a session that is starting is not deleted');
  const body = (await removed.json()) as { code: string };
  assert.equal(body.code, 'TASK_WRONG_STATE');
  await starting;
});

test('a running session is not deleted', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);
  await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });

  const removed = await fetch(hub.url + '/api/sessions/' + id + '?confirm=true', {
    method: 'DELETE',
    headers: headers(hub.token),
  });
  assert.equal(removed.status, 409, 'a session that runs is not deleted');
  const body = (await removed.json()) as { code: string };
  assert.equal(body.code, 'TASK_WRONG_STATE');

  await fetch(hub.url + '/api/sessions/' + id + '/stop', {
    method: 'POST',
    headers: headers(hub.token),
  });
  const afterStop = await fetch(hub.url + '/api/sessions/' + id + '?confirm=true', {
    method: 'DELETE',
    headers: headers(hub.token),
  });
  assert.equal(afterStop.status, 200, 'a stopped session is deleted');
});

test('the work tree of a session can be opened', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);

  const opened = await fetch(hub.url + '/api/sessions/' + id + '/workspace/open', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(opened.status, 200);
  const body = (await opened.json()) as { path: string; opened: boolean };
  assert.equal(body.opened, true);
  assert.equal(hub.opened.length, 1);
  assert.equal(body.path, hub.opened[0]);
});

test('the event replay hands the body of an event as a value', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);
  await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });

  const replayed = await fetch(hub.url + '/api/sessions/' + id + '/events', {
    headers: headers(hub.token),
  });
  assert.equal(replayed.status, 200);
  const body = (await replayed.json()) as { events: Array<{ seq: number; payload: unknown }> };
  assert.ok(body.events.length >= 2);
  for (const event of body.events) {
    assert.equal(typeof event.payload, 'object', 'the body of an event is a value');
    assert.notEqual(typeof event.payload, 'string');
  }
  const created = body.events.find((event) => event.seq === 1);
  assert.ok(created, 'the creation of the session is the first event');
  assert.equal(typeof (created!.payload as { title?: unknown }).title, 'string');
});

test('a prompt for a session that does not run is refused', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);

  const prompted = await fetch(hub.url + '/api/sessions/' + id + '/prompt', {
    method: 'POST',
    headers: headers(hub.token),
    body: JSON.stringify({ text: '你好' }),
  });
  assert.equal(prompted.status, 409);
  const body = (await prompted.json()) as { code: string };
  assert.equal(body.code, 'TASK_WRONG_STATE');
});

test('an exit that was never confirmed blocks the new sessions', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);
  await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });
  // The harness does not report its exit: nobody saw it go.
  hub.adapter.stopResult = { exited: false, scope: 'none', exitCode: null, signal: null };
  const stopped = await fetch(hub.url + '/api/sessions/' + id + '/stop', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(stopped.status, 200);
  const stoppedBody = (await stopped.json()) as { exit: { processTreeConfirmed: boolean } };
  assert.equal(stoppedBody.exit.processTreeConfirmed, false);

  const refused = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: headers(hub.token),
    body: '{}',
  });
  assert.equal(refused.status, 409, 'a session that is not gone blocks the new ones');
  const refusedBody = (await refused.json()) as { code: string; details: { blockers: unknown[] } };
  assert.equal(refusedBody.code, 'PROCESS_UNCONFIRMED');
  assert.equal(refusedBody.details.blockers.length, 1);

  const listed = await fetch(hub.url + '/api/sessions', { headers: headers(hub.token) });
  const listedBody = (await listed.json()) as { blockers: unknown[] };
  assert.equal(listedBody.blockers.length, 1, 'the wall is told about the blocker');

  const handled = await fetch(hub.url + '/api/sessions/' + id + '/exit/acknowledge', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(handled.status, 200);
  const handledBody = (await handled.json()) as { exit: { acknowledged: boolean } };
  assert.equal(handledBody.exit.acknowledged, true);

  const allowed = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: headers(hub.token),
    body: '{}',
  });
  assert.equal(allowed.status, 201, 'the barrier is lifted');
});

test('the evidence of an exit is reported with the session', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);
  await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });
  await fetch(hub.url + '/api/sessions/' + id + '/stop', {
    method: 'POST',
    headers: headers(hub.token),
  });

  const single = await fetch(hub.url + '/api/sessions/' + id, { headers: headers(hub.token) });
  assert.equal(single.status, 200);
  const body = (await single.json()) as {
    exit: {
      mode: string;
      reason: string;
      initiator: string;
      durationMs: number;
      processTreeConfirmed: boolean;
    } | null;
  };
  assert.ok(body.exit, 'the evidence is kept with the session');
  assert.equal(body.exit?.mode, 'graceful');
  assert.equal(body.exit?.reason, 'STOPPED');
  assert.equal(body.exit?.initiator, 'user');
  assert.equal(body.exit?.processTreeConfirmed, true);
  assert.equal(typeof body.exit?.durationMs, 'number');
});

/** Waits until the predicate is true. */
async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for the condition');
}

test('deleting a session does not lift the gate of an unconfirmed exit', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);
  await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });
  // The harness does not report its exit: nobody saw it go.
  hub.adapter.stopResult = { exited: false, scope: 'none', exitCode: null, signal: null };
  await fetch(hub.url + '/api/sessions/' + id + '/stop', {
    method: 'POST',
    headers: headers(hub.token),
  });

  const listed = await fetch(hub.url + '/api/sessions', { headers: headers(hub.token) });
  const listedBody = (await listed.json()) as { blockers: unknown[] };
  assert.equal(listedBody.blockers.length, 1, 'the unconfirmed exit blocks the new sessions');

  const removed = await fetch(hub.url + '/api/sessions/' + id + '?confirm=true', {
    method: 'DELETE',
    headers: headers(hub.token),
  });
  assert.equal(removed.status, 200, 'a session that is over can be deleted');

  const stillBlocked = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: headers(hub.token),
    body: '{}',
  });
  assert.equal(
    stillBlocked.status,
    409,
    'the gate is still there: deleting a session does not lift it',
  );
  const blockedBody = (await stillBlocked.json()) as { code: string; details: { blockers: unknown[] } };
  assert.equal(blockedBody.code, 'PROCESS_UNCONFIRMED');
  assert.equal(blockedBody.details.blockers.length, 1);

  // The person says that the exit is handled. The session is gone, the
  // evidence is not: the acknowledge answers on the evidence.
  const handled = await fetch(hub.url + '/api/sessions/' + id + '/exit/acknowledge', {
    method: 'POST',
    headers: headers(hub.token),
  });
  assert.equal(handled.status, 200, 'the exit of a session that is gone can be handled');
  const handledBody = (await handled.json()) as { exit: { acknowledged: boolean } };
  assert.equal(handledBody.exit.acknowledged, true);

  const allowed = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: headers(hub.token),
    body: '{}',
  });
  assert.equal(allowed.status, 201, 'the barrier is lifted by the person, not by the delete');
});

test('a confirmed exit leaves no residue when the session is deleted', async (t) => {
  const hub = await startHub(t);
  const id = await createSession(hub);
  await fetch(hub.url + '/api/sessions/' + id + '/start', {
    method: 'POST',
    headers: headers(hub.token),
  });
  // The harness reports its exit: the exit is confirmed.
  await fetch(hub.url + '/api/sessions/' + id + '/stop', {
    method: 'POST',
    headers: headers(hub.token),
  });

  const removed = await fetch(hub.url + '/api/sessions/' + id + '?confirm=true', {
    method: 'DELETE',
    headers: headers(hub.token),
  });
  assert.equal(removed.status, 200);

  const listed = await fetch(hub.url + '/api/sessions', { headers: headers(hub.token) });
  const listedBody = (await listed.json()) as { blockers: unknown[] };
  assert.equal(listedBody.blockers.length, 0, 'a confirmed exit does not block anything');
  const allowed = await fetch(hub.url + '/api/sessions', {
    method: 'POST',
    headers: headers(hub.token),
    body: '{}',
  });
  assert.equal(allowed.status, 201);
});
