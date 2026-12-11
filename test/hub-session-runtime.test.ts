import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ErrorCode, StarHelmError } from '../src/errors.js';
import {
  EventBus,
  HubStore,
  SessionReason,
  SessionRuntime,
  type HubEventRow,
} from '../src/hub/index.js';
import { FakeHubAdapter } from './support/fake-hub-adapter.js';

/**
 * The session runtime of the hub (M1-5).
 *
 * The runtime is the bridge between a session of the database and the
 * harness that works in it. These cases check the three things the card
 * asks for: the events of the harness land in the stream of the session, a
 * stop reaches the harness once and only once, and a failure says why with
 * a code.
 */

interface Fixture {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly adapter: FakeHubAdapter;
  readonly runtime: SessionRuntime;
}

function makeFixture(t: { after(fn: () => void | Promise<void>): void }): Fixture {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-runtime-'));
  const store = new HubStore(path.join(home, 'hub.db'));
  const bus = new EventBus(store);
  const adapter = new FakeHubAdapter();
  const runtime = new SessionRuntime({
    store,
    bus,
    adapters: { [adapter.id]: adapter },
  });
  t.after(() => {
    // The database is closed before the directory is taken away: a file
    // that is still open cannot be removed on every platform.
    store.close();
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Best effort: a lingering handle must not fail the case.
    }
  });
  return { store, bus, adapter, runtime };
}

/** A session that has a workspace to work in. */
function addSession(store: HubStore, id: string): void {
  const now = new Date().toISOString();
  store.createSession({
    id,
    title: 'runtime session',
    harness: 'fake-harness',
    workspace_path: path.resolve('.'),
    workspace_mode: 'directory',
    workspace_repo_path: null,
    workspace_branch: null,
    workspace_base_sha: null,
    profile_id: null,
    provider_id: null,
    status: 'starting',
    created_at: now,
    updated_at: now,
  });
}

/** The body of an event, read out of the row the bus keeps. */
function payloadOf(row: HubEventRow): Record<string, unknown> {
  return JSON.parse(row.payload ?? '{}') as Record<string, unknown>;
}

test('starting a session runs the harness and writes the state into the stream', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  addSession(store, 's1');

  await runtime.start('s1');

  assert.equal(adapter.startCalls, 1);
  assert.equal(runtime.state('s1'), 'running');
  assert.equal(store.getSession('s1')?.status, 'running');
  const rows = bus.replay('s1');
  const update = rows.filter((row) => row.kind === 'session.update');
  assert.ok(update.length >= 1, 'the state of the session is written down');
  assert.equal(payloadOf(update[update.length - 1]!).status, 'running');
});

test('the events of the harness land in the stream of the session', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  addSession(store, 's1');
  adapter.onStart = (emit) => {
    emit({
      kind: 'session.update',
      payload: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '你好' },
        },
      },
    });
    emit({
      kind: 'session.update',
      payload: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: '写文件',
          status: 'pending',
        },
      },
    });
    emit({
      kind: 'permission.requested',
      payload: {
        toolCall: { toolCallId: 'call-1', title: '写文件' },
        options: [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }],
      },
    });
  };

  await runtime.start('s1');

  const rows = bus.replay('s1');
  assert.ok(rows.some((row) => row.kind === 'permission.requested'));
  const updates = rows.filter((row) => row.kind === 'session.update');
  assert.ok(
    updates.some((row) => payloadOf(row).update !== undefined),
    'the update of the harness is kept as it is',
  );
  // A permission request is a state of its own: the person in front of the
  // screen has to answer it.
  assert.equal(store.getSession('s1')?.status, 'waiting_approval');
  assert.equal(runtime.state('s1'), 'waiting_approval');
});

test('a stop reaches the harness once and a second stop is refused', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  addSession(store, 's1');
  await runtime.start('s1');

  const reason = await runtime.stop('s1');

  assert.equal(reason, SessionReason.Stopped);
  assert.equal(adapter.stopCalls, 1, 'the harness is stopped once');
  assert.equal(store.getSession('s1')?.status, 'stopped');
  assert.equal(runtime.state('s1'), 'idle');

  await assert.rejects(
    () => runtime.stop('s1'),
    (error: unknown) =>
      error instanceof StarHelmError && error.code === ErrorCode.TaskWrongState,
    'a second stop is refused',
  );
  assert.equal(adapter.stopCalls, 1, 'the harness is not stopped a second time');

  const exited = bus.replay('s1').filter((row) => row.kind === 'session.exited');
  assert.equal(exited.length, 1, 'the exit is written down once');
  assert.equal(payloadOf(exited[0]!).code, SessionReason.Stopped);
});

test('a harness that does not come up fails the session with a reason code', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  addSession(store, 's1');
  adapter.failWith = new StarHelmError(ErrorCode.AdapterAuthRequired, 'Claude Code 未登录', {});

  await assert.rejects(() => runtime.start('s1'));

  assert.equal(store.getSession('s1')?.status, 'failed');
  const rows = bus.replay('s1');
  const failure = rows.filter((row) => row.kind === 'error');
  assert.equal(failure.length, 1);
  assert.equal(payloadOf(failure[0]!).code, SessionReason.AuthRequired);
  const exited = rows.filter((row) => row.kind === 'session.exited');
  assert.equal(exited.length, 1);
  assert.equal(payloadOf(exited[0]!).code, SessionReason.AuthRequired);
});

test('the prompt is written into the stream before the turn runs', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  addSession(store, 's1');
  await runtime.start('s1');

  await runtime.prompt('s1', '  改一下这个文件  ');

  assert.deepEqual(adapter.promptCalls, ['改一下这个文件']);
  const rows = bus.replay('s1');
  const update = rows.filter((row) => row.kind === 'session.update');
  const message = update.map((row) => payloadOf(row).message).find((entry) => entry !== undefined);
  assert.ok(message, 'the prompt is written down');
  assert.deepEqual(message, { role: 'user', text: '改一下这个文件' });
  assert.ok(rows.some((row) => row.kind === 'turn.finished'));
});

test('a prompt for a session that is not running is refused', async (t) => {
  const { store, runtime } = makeFixture(t);
  addSession(store, 's1');

  await assert.rejects(
    () => runtime.prompt('s1', '你好'),
    (error: unknown) =>
      error instanceof StarHelmError && error.code === ErrorCode.TaskWrongState,
  );
});

test('stopping the host stops every session that is still running', async (t) => {
  const { store, adapter, runtime } = makeFixture(t);
  addSession(store, 's1');
  addSession(store, 's2');
  await runtime.start('s1');
  await runtime.start('s2');

  await runtime.stopAll();

  assert.equal(adapter.stopCalls, 2);
  assert.equal(store.getSession('s1')?.status, 'stopped');
  assert.equal(store.getSession('s2')?.status, 'stopped');
});
