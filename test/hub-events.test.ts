import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  EventBus,
  HUB_EVENT_KINDS,
  HubStore,
  RAW_EVENT_KIND,
  normalizeEvent,
} from '../src/hub/index.js';
import type { HubEventStore, HubSessionRow } from '../src/hub/index.js';

/**
 * The M1-2 event normalisation and persistence.
 *
 * The store is a real SQLite file in a temporary directory: no real account
 * and no real agent are touched.
 */

/**
 * A temporary directory and the store in it.
 *
 * The database is closed before the directory is removed: on Windows an open
 * file cannot be deleted, so the order of the two cleanups matters.
 */
function tempStore(t: { after(fn: () => void): void }): { dir: string; store: HubStore } {
  const dir = mkdtempSync(path.join(tmpdir(), 'starhelm-hub-events-'));
  const store = new HubStore(path.join(dir, 'hub.db'));
  t.after(() => store.close());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, store };
}

function sessionRow(id: string): HubSessionRow {
  return {
    id,
    title: 'session ' + id,
    harness: 'claude-code',
    workspace_path: '/wt/' + id,
    profile_id: null,
    provider_id: null,
    status: 'starting',
    created_at: '2026-12-11T00:00:00.000Z',
    updated_at: '2026-12-11T00:00:00.000Z',
  };
}

/** A store that refuses every write, so the degraded path can be seen. */
class RefusingStore implements HubEventStore {
  written: Array<{ sessionId: string; seq: number; kind: string; payload: unknown }> = [];
  fail = true;

  maxEventSeq(sessionId: string): number {
    return this.written
      .filter((row) => row.sessionId === sessionId)
      .reduce((highest, row) => Math.max(highest, row.seq), 0);
  }

  appendEventAt(sessionId: string, seq: number, kind: string, payload: unknown): void {
    if (this.fail) throw new Error('the database refused the write');
    this.written.push({ sessionId, seq, kind, payload });
  }
}

test('the unified kinds are the ones the hub knows', () => {
  assert.deepEqual(
    [...HUB_EVENT_KINDS],
    [
      'session.created',
      'session.update',
      'permission.requested',
      'turn.finished',
      'session.exited',
      'error',
    ],
  );
});

test('a known kind is kept and its payload is untouched', () => {
  for (const kind of HUB_EVENT_KINDS) {
    const normalized = normalizeEvent({ kind, payload: { n: 1 } });
    assert.equal(normalized.kind, kind);
    assert.deepEqual(normalized.payload, { n: 1 });
  }
});

test('a source name that maps onto a unified kind is mapped', () => {
  assert.equal(normalizeEvent({ kind: 'session/update', payload: 1 }).kind, 'session.update');
  assert.equal(
    normalizeEvent({ kind: 'session/request_permission', payload: 1 }).kind,
    'permission.requested',
  );
});

test('an unknown kind goes into the raw bucket and is not dropped', () => {
  const normalized = normalizeEvent({
    kind: 'agent.something_new',
    payload: { text: 'hello' },
  });

  assert.equal(normalized.kind, RAW_EVENT_KIND);
  assert.deepEqual(normalized.payload, {
    rawKind: 'agent.something_new',
    data: { text: 'hello' },
  });
});

test('the events of a session are replayed completely, in order', (t) => {
  const { store } = tempStore(t);
  store.createSession(sessionRow('s1'));

  const bus = new EventBus(store);
  bus.append('s1', 'session.created', { title: 'one' }, '2026-12-11T00:00:01.000Z');
  bus.append('s1', 'session.update', { text: 'two' }, '2026-12-11T00:00:02.000Z');
  bus.append('s1', 'permission.requested', { tool: 'write' }, '2026-12-11T00:00:03.000Z');
  bus.append('s1', 'turn.finished', { stop: 'end_turn' }, '2026-12-11T00:00:04.000Z');
  bus.append('s1', 'session.exited', { code: 0 }, '2026-12-11T00:00:05.000Z');
  bus.append('s1', 'error', { message: 'boom' }, '2026-12-11T00:00:06.000Z');

  const events = store.replayEvents('s1');
  assert.equal(events.length, 6, 'every event is in the stream');
  assert.deepEqual(
    events.map((row) => row.seq),
    [1, 2, 3, 4, 5, 6],
    'the sequence numbers of a session are continuous',
  );
  assert.deepEqual(
    events.map((row) => row.kind),
    [...HUB_EVENT_KINDS],
    'the kinds are the unified ones',
  );
});

test('the sequence numbers of one session do not disturb another', (t) => {
  const { store } = tempStore(t);
  store.createSession(sessionRow('s1'));
  store.createSession(sessionRow('s2'));

  const bus = new EventBus(store);
  bus.append('s1', 'session.created', {}, '2026-12-11T00:00:01.000Z');
  bus.append('s2', 'session.created', {}, '2026-12-11T00:00:02.000Z');
  bus.append('s1', 'session.update', {}, '2026-12-11T00:00:03.000Z');
  bus.append('s2', 'session.update', {}, '2026-12-11T00:00:04.000Z');

  assert.deepEqual(
    store.replayEvents('s1').map((row) => row.seq),
    [1, 2],
  );
  assert.deepEqual(
    store.replayEvents('s2').map((row) => row.seq),
    [1, 2],
  );
});

test('an unknown kind is stored as raw and is still replayed', (t) => {
  const { store } = tempStore(t);
  store.createSession(sessionRow('s1'));

  const bus = new EventBus(store);
  bus.append('s1', 'agent.something_new', { text: 'hello' }, '2026-12-11T00:00:01.000Z');

  const events = store.replayEvents('s1');
  assert.equal(events.length, 1, 'the event is not dropped');
  assert.equal(events[0]?.kind, RAW_EVENT_KIND);
  assert.deepEqual(JSON.parse(events[0]?.payload ?? '{}'), {
    rawKind: 'agent.something_new',
    data: { text: 'hello' },
  });
});

test('a refused write degrades instead of losing the event', () => {
  const store = new RefusingStore();
  const logs: string[] = [];
  const bus = new EventBus(store, { logger: (line) => logs.push(line), maxAttempts: 2 });

  const seen: unknown[] = [];
  bus.subscribe('s1', (event) => seen.push(event));

  const event = bus.append('s1', 'session.update', { text: 'hi' }, '2026-12-11T00:00:01.000Z');

  assert.equal(seen.length, 1, 'the subscribers still see the event');
  assert.equal(event.degraded, true, 'the event says it did not reach the database');
  assert.equal(bus.pendingCount, 1, 'the event waits for the database');
  assert.equal(logs.length, 1, 'the degradation is written down');
  assert.match(logs[0] ?? '', /降级/);
});

test('a degraded event is written later, under the number it had', () => {
  const store = new RefusingStore();
  const bus = new EventBus(store, { maxAttempts: 1 });

  const first = bus.append('s1', 'session.created', {}, '2026-12-11T00:00:01.000Z');
  assert.equal(first.degraded, true);

  store.fail = false;
  const second = bus.append('s1', 'session.update', {}, '2026-12-11T00:00:02.000Z');

  assert.equal(second.degraded, undefined, 'the second event reached the database');
  assert.deepEqual(
    store.written.map((row) => row.seq),
    [1, 2],
    'the numbers keep their order',
  );
  assert.equal(bus.pendingCount, 0, 'nothing waits any more');
  assert.equal(store.written[0]?.kind, 'session.created');
  assert.equal(store.written[1]?.kind, 'session.update');
});

test('a refused write is retried before the event degrades', () => {
  const store = new RefusingStore();
  let attempts = 0;
  const counting: HubEventStore = {
    maxEventSeq: (sessionId) => store.maxEventSeq(sessionId),
    appendEventAt: (sessionId, seq, kind, payload) => {
      attempts += 1;
      store.appendEventAt(sessionId, seq, kind, payload);
    },
  };

  const bus = new EventBus(counting, { maxAttempts: 3 });
  bus.append('s1', 'session.update', {}, '2026-12-11T00:00:01.000Z');

  assert.equal(attempts, 3, 'the write is tried three times');
});
