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

function makeFixture(
  t: { after(fn: () => void | Promise<void>): void },
  options: { cancelTimeoutMs?: number } = {},
): Fixture {
  const home = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-runtime-'));
  const store = new HubStore(path.join(home, 'hub.db'));
  const bus = new EventBus(store);
  const adapter = new FakeHubAdapter();
  const runtime = new SessionRuntime({
    store,
    bus,
    adapters: { [adapter.id]: adapter },
    ...(options.cancelTimeoutMs !== undefined ? { cancelTimeoutMs: options.cancelTimeoutMs } : {}),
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

  const evidence = await runtime.stop('s1');

  assert.equal(evidence.reason, SessionReason.Stopped);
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

test('a stop that the harness hears is a normal stop with a confirmed exit', async (t) => {
  const { store, adapter, runtime } = makeFixture(t);
  adapter.holdTurn = true;
  addSession(store, 's1');
  await runtime.start('s1');
  void runtime.submitPrompt('s1', '做点事').catch(() => {});
  await waitUntil(() => adapter.promptCalls.length > 0);

  const evidence = await runtime.stop('s1');

  assert.equal(adapter.cancelCalls, 1, 'the harness is asked to end the turn first');
  assert.equal(evidence.mode, 'graceful');
  assert.equal(evidence.reason, 'STOPPED');
  assert.equal(evidence.processTreeConfirmed, true);
  assert.equal(evidence.confirmedScope, 'harness-process-tree');
  assert.equal(evidence.initiator, 'user');
  assert.ok(evidence.durationMs >= 0);

  const row = store.getExitEvidence('s1');
  assert.ok(row, 'the evidence is kept in the database');
  assert.equal(row?.mode, 'graceful');
  assert.equal(row?.process_tree_confirmed, 1);
  assert.equal(row?.initiator, 'user');
});

test('a harness that does not end the turn is terminated after the timeout', async (t) => {
  const { store, adapter, runtime } = makeFixture(t, { cancelTimeoutMs: 50 });
  adapter.holdTurn = true;
  adapter.endsOnCancel = false;
  addSession(store, 's1');
  await runtime.start('s1');
  void runtime.submitPrompt('s1', '做点事').catch(() => {});
  await waitUntil(() => adapter.promptCalls.length > 0);

  const evidence = await runtime.stop('s1');

  assert.equal(evidence.mode, 'terminated', 'the stop had to be enforced');
  assert.equal(evidence.reason, 'TERMINATED');
  assert.equal(evidence.processTreeConfirmed, true);
  assert.equal(store.getExitEvidence('s1')?.mode, 'terminated');
});

test('an exit that was never confirmed is kept as a barrier', async (t) => {
  const { store, adapter, runtime } = makeFixture(t);
  adapter.stopResult = { exited: false, scope: 'none', exitCode: null, signal: null };
  addSession(store, 's1');
  await runtime.start('s1');

  const evidence = await runtime.stop('s1');

  assert.equal(evidence.processTreeConfirmed, false);
  assert.equal(evidence.confirmedScope, 'none');
  const blockers = store.listUnconfirmedExits();
  assert.equal(blockers.length, 1, 'the unconfirmed exit blocks the new sessions');
  assert.equal(blockers[0]?.session_id, 's1');

  store.acknowledgeExit('s1');
  assert.equal(store.listUnconfirmedExits().length, 0, 'the person handled it');
});

test('the host is the initiator of the stops it makes itself', async (t) => {
  const { store, runtime } = makeFixture(t);
  addSession(store, 's1');
  await runtime.start('s1');

  await runtime.stopAll();

  assert.equal(store.getExitEvidence('s1')?.initiator, 'host');
});

test('a stop during the startup takes the harness down as soon as it is up', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  adapter.startDelayMs = 40;
  addSession(store, 's1');

  // The harness is still starting when the stop arrives.
  const starting = runtime.start('s1');
  const evidence = await runtime.stop('s1');
  await starting;

  assert.equal(adapter.startCalls, 1);
  assert.equal(adapter.stopCalls, 1, 'the harness is stopped once, even though it was still starting');
  assert.equal(store.getSession('s1')?.status, 'stopped', 'the session does not come back to life');
  assert.equal(runtime.state('s1'), 'idle');
  assert.equal(evidence.processTreeConfirmed, true);
  const exited = bus.replay('s1').filter((row) => row.kind === 'session.exited');
  assert.equal(exited.length, 1, 'the exit is written down once');
});

test('a session that is stopped while it starts can be deleted afterwards', async (t) => {
  const { store, adapter, runtime } = makeFixture(t);
  adapter.startDelayMs = 40;
  addSession(store, 's1');
  const starting = runtime.start('s1');
  await runtime.stop('s1');
  await starting;

  assert.equal(store.getSession('s1')?.status, 'stopped');
  assert.equal(runtime.isRunning('s1'), false, 'the runtime does not hold the session any more');
});

test('a late exit event of the harness does not write a second exit down', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  addSession(store, 's1');
  await runtime.start('s1');

  await runtime.stop('s1');
  // The harness says goodbye after the stop: the message arrives when the
  // hub has written the exit down already.
  await delay(30);

  const exited = bus.replay('s1').filter((row) => row.kind === 'session.exited');
  assert.equal(exited.length, 1, 'the exit is written down once');
  assert.equal(store.getSession('s1')?.status, 'stopped', 'the state of the session is not overwritten');
});


test('a turn that is refused while the session is stopped does not take the hub down', async (t) => {
  const { store, adapter, runtime } = makeFixture(t, { cancelTimeoutMs: 50 });
  adapter.holdTurn = true;
  adapter.endsOnCancel = false;
  addSession(store, 's1');
  await runtime.start('s1');
  void runtime.submitPrompt('s1', '做点事');
  await waitUntil(() => adapter.promptCalls.length > 0);

  // The stop refuses the turn that was on its way: a rejected promise
  // that nobody waits for would take the hub down with it, and the exit
  // evidence would never be written down.
  const evidence = await runtime.stop('s1');

  assert.equal(evidence.mode, 'terminated', 'the turn that did not end was taken down');
  assert.ok(store.getExitEvidence('s1'), 'the evidence of the exit is written down');
  assert.equal(store.getSession('s1')?.status, 'stopped');
});

test('the state of a session is not set back to running while it is stopping', async (t) => {
  const { store, adapter, runtime } = makeFixture(t, { cancelTimeoutMs: 1000 });
  adapter.holdTurn = true;
  adapter.endsOnCancel = false;
  addSession(store, 's1');
  await runtime.start('s1');
  void runtime.submitPrompt('s1', '做点事');
  await waitUntil(() => adapter.promptCalls.length > 0);

  const stopping = runtime.stop('s1');
  await waitUntil(() => adapter.cancelCalls > 0);
  // The turn ends while the session is stopping: the state must not go
  // back to running.
  adapter.endTurn();
  await stopping;

  assert.equal(store.getSession('s1')?.status, 'stopped');
});

test('a start that fails while the harness is up leaves the evidence down', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  adapter.failLeavesHarnessAlive = true;
  adapter.failWith = new StarHelmError(ErrorCode.AdapterAuthRequired, 'Claude Code 未登录', {});
  addSession(store, 's1');

  await assert.rejects(() => runtime.start('s1'));

  const evidence = store.getExitEvidence('s1');
  assert.ok(evidence, 'the evidence of the exit is written down');
  assert.equal(evidence.reason, SessionReason.AuthRequired);
  assert.equal(evidence.mode, 'failed');
  assert.equal(evidence.process_tree_confirmed, 0, 'the tree of the harness is not confirmed');
  assert.equal(store.listUnconfirmedExits().length, 1, 'the new sessions are blocked');
  const exited = bus.replay('s1').filter((row) => row.kind === 'session.exited');
  assert.equal(exited.length, 1, 'the exit is written down once');
});

test('a start that fails with a confirmed exit leaves no barrier behind', async (t) => {
  const { store, adapter, runtime } = makeFixture(t);
  adapter.failWith = new StarHelmError(ErrorCode.AdapterAuthRequired, 'Claude Code 未登录', {});
  addSession(store, 's1');

  await assert.rejects(() => runtime.start('s1'));

  assert.equal(store.getExitEvidence('s1'), null, 'nothing is left behind');
  assert.equal(store.listUnconfirmedExits().length, 0, 'the new sessions are not blocked');
});

test('two sessions that run at the same time do not see the events of each other', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  // A broken adapter sends the events of every session to every session.
  adapter.broadcast = true;
  adapter.onStart = (emit) => {
    emit({
      kind: 'permission.requested',
      payload: {
        toolCall: { toolCallId: 'call-1', title: '写文件' },
        options: [{ optionId: 'allow-once', name: '允许一次', kind: 'allow_once' }],
      },
    });
  };
  addSession(store, 's1');
  addSession(store, 's2');
  await runtime.start('s1');
  await runtime.start('s2');

  // The second session runs a turn: the events of the turn belong to it.
  await runtime.prompt('s2', '第二个会话做事');

  const first = bus.replay('s1');
  const second = bus.replay('s2');
  const requests = (rows: HubEventRow[]) =>
    rows.filter((row) => row.kind === 'permission.requested');
  assert.equal(requests(first).length, 1, 'the first session hears its own request only');
  assert.equal(requests(second).length, 1);
  assert.equal(payloadOf(requests(first)[0]!).sessionId, 'agent-session-1');
  assert.equal(payloadOf(requests(second)[0]!).sessionId, 'agent-session-2');
  assert.equal(
    store.getSession('s1')?.status,
    'waiting_approval',
    'the state of the first session is its own',
  );
  assert.equal(store.getSession('s2')?.status, 'running');
});
/** Waits until the predicate is true. */
/** Waits for the given number of milliseconds. */
async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for the condition');
}

test('a harness that falls over writes the evidence down and blocks the new sessions', async (t) => {
  const { store, bus, adapter, runtime } = makeFixture(t);
  addSession(store, 's1');
  await runtime.start('s1');

  // The bridge of the harness dies on its own.
  adapter.crash(1, null);

  const evidence = store.getExitEvidence('s1');
  assert.ok(evidence, 'the evidence of the crash is written down');
  assert.equal(evidence.reason, SessionReason.Crashed);
  assert.equal(evidence.mode, 'crashed');
  assert.equal(evidence.process_tree_confirmed, 0, 'the tree of the harness is not confirmed');
  assert.equal(evidence.initiator, 'host');
  const blockers = store.listUnconfirmedExits();
  assert.equal(blockers.length, 1, 'the crash blocks the new sessions');
  assert.equal(blockers[0]?.session_id, 's1');
  assert.equal(store.getSession('s1')?.status, 'failed');
  const exited = bus.replay('s1').filter((row) => row.kind === 'session.exited');
  assert.equal(exited.length, 1, 'the exit is written down once');
  assert.equal(payloadOf(exited[0]!).code, SessionReason.Crashed);
});
