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
import type {
  HubEventKindOrRaw,
  HubEventRow,
  HubEventStore,
  HubSessionRow,
} from '../src/hub/index.js';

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
    workspace_mode: 'worktree',
    workspace_repo_path: '/repo',
    workspace_branch: 'starhelm/session-' + id,
    workspace_base_sha: '0'.repeat(40),
    profile_id: null,
    provider_id: null,
    status: 'starting',
    created_at: '2026-12-11T00:00:00.000Z',
    updated_at: '2026-12-11T00:00:00.000Z',
  };
}

/** A store that refuses the writes it is told to refuse. */
class RefusingStore implements HubEventStore {
  written: Array<{
    sessionId: string;
    seq: number;
    kind: string;
    payload: unknown;
    createdAt: string;
  }> = [];
  /** Every write is refused while this is on. */
  fail = true;
  /** Only the writes of this sequence number are refused. */
  failSeq: number | null = null;
  private readonly reserved = new Map<string, number>();

  reserveEventSeq(sessionId: string): number {
    const reserved = this.reserved.get(sessionId) ?? 0;
    const next = reserved + 1;
    this.reserved.set(sessionId, next);
    return next;
  }

  appendEventAt(
    sessionId: string,
    seq: number,
    kind: string,
    payload: unknown,
    createdAt: string,
  ): void {
    if (this.fail || this.failSeq === seq) {
      throw new Error('the database refused the write');
    }
    this.written.push({ sessionId, seq, kind, payload, createdAt });
  }

  replayEvents(sessionId: string): HubEventRow[] {
    return this.written
      .filter((row) => row.sessionId === sessionId)
      .sort((left, right) => left.seq - right.seq)
      .map((row) => ({
        seq: row.seq,
        session_id: row.sessionId,
        kind: row.kind as HubEventKindOrRaw,
        payload: JSON.stringify(row.payload),
        created_at: row.createdAt,
        expires_at: null,
      }));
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
      'quota.update',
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

test('a source name that is raw keeps its own name', () => {
  const normalized = normalizeEvent({ kind: 'raw', payload: { text: 'hello' } });

  assert.equal(normalized.kind, RAW_EVENT_KIND);
  assert.deepEqual(
    normalized.payload,
    { rawKind: 'raw', data: { text: 'hello' } },
    'the name of the source is kept inside the raw bucket',
  );
});

test('the events of a session are replayed completely, in order', (t) => {
  const { store } = tempStore(t);
  store.createSession(sessionRow('s1'));

  const bus = new EventBus(store);
  bus.append('s1', 'session.created', { title: 'one' }, '2026-12-11T00:00:01.000Z');
  bus.append('s1', 'session.update', { text: 'two' }, '2026-12-11T00:00:02.000Z');
  bus.append('s1', 'permission.requested', { tool: 'write' }, '2026-12-11T00:00:03.000Z');
  bus.append('s1', 'turn.finished', { stop: 'end_turn' }, '2026-12-11T00:00:04.000Z');
  bus.append('s1', 'quota.update', { pools: [] }, '2026-12-11T00:00:05.000Z');
  bus.append('s1', 'session.exited', { code: 0 }, '2026-12-11T00:00:06.000Z');
  bus.append('s1', 'error', { message: 'boom' }, '2026-12-11T00:00:07.000Z');

  const events = store.replayEvents('s1');
  assert.equal(events.length, 7, 'every event is in the stream');
  assert.deepEqual(
    events.map((row) => row.seq),
    [1, 2, 3, 4, 5, 6, 7],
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

test('the store hands out every sequence number only once', (t) => {
  const { store } = tempStore(t);
  store.createSession(sessionRow('s1'));

  const bus = new EventBus(store);
  bus.append('s1', 'session.created', {}, '2026-12-11T00:00:01.000Z');
  const second = store.appendEvent('s1', 'session.update', {}, '2026-12-11T00:00:02.000Z');

  assert.equal(second, 2, 'the direct write did not pick a number that was taken');
  assert.deepEqual(
    store.replayEvents('s1').map((row) => row.seq),
    [1, 2],
  );
});

test('a sequence number that is taken is not overwritten', (t) => {
  const { store } = tempStore(t);
  store.createSession(sessionRow('s1'));

  store.appendEventAt('s1', 1, 'session.created', { n: 1 }, '2026-12-11T00:00:01.000Z');
  assert.throws(
    () => store.appendEventAt('s1', 1, 'session.update', { n: 2 }, '2026-12-11T00:00:02.000Z'),
    /序号/,
    'the collision is refused',
  );

  const rows = store.replayEvents('s1');
  assert.equal(rows.length, 1, 'nothing was added');
  assert.equal(rows[0]?.kind, 'session.created', 'the event that was there is untouched');
});

test('writing the same event twice does not fail', (t) => {
  const { store } = tempStore(t);
  store.createSession(sessionRow('s1'));

  store.appendEventAt('s1', 1, 'session.created', { n: 1 }, '2026-12-11T00:00:01.000Z');
  store.appendEventAt('s1', 1, 'session.created', { n: 1 }, '2026-12-11T00:00:01.000Z');

  assert.equal(store.replayEvents('s1').length, 1, 'the retried write is a no-op');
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

test('a source name that is raw is stored without a second wrapping', (t) => {
  const { store } = tempStore(t);
  store.createSession(sessionRow('s1'));

  const bus = new EventBus(store);
  bus.append('s1', 'raw', { text: 'hello' }, '2026-12-11T00:00:01.000Z');

  const events = store.replayEvents('s1');
  assert.equal(events[0]?.kind, RAW_EVENT_KIND);
  assert.deepEqual(JSON.parse(events[0]?.payload ?? '{}'), {
    rawKind: 'raw',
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
    reserveEventSeq: (sessionId) => store.reserveEventSeq(sessionId),
    appendEventAt: (sessionId, seq, kind, payload, createdAt) => {
      attempts += 1;
      store.appendEventAt(sessionId, seq, kind, payload, createdAt);
    },
    replayEvents: (sessionId) => store.replayEvents(sessionId),
  };

  const bus = new EventBus(counting, { maxAttempts: 3 });
  bus.append('s1', 'session.update', {}, '2026-12-11T00:00:01.000Z');

  assert.equal(attempts, 3, 'the write is tried three times');
});

test('a refused event is part of the replay while it waits', () => {
  const store = new RefusingStore();
  const bus = new EventBus(store, { maxAttempts: 1 });

  bus.append('s1', 'session.created', { title: 'one' }, '2026-12-11T00:00:01.000Z');

  const replayed = bus.replay('s1');
  assert.equal(replayed.length, 1, 'the client sees the event that was refused');
  assert.equal(replayed[0]?.seq, 1, 'the number it was given is kept');
  assert.equal(replayed[0]?.kind, 'session.created');
  assert.deepEqual(JSON.parse(replayed[0]?.payload ?? '{}'), { title: 'one' });
});

test('a refused event is replayed after the next write succeeds', () => {
  const store = new RefusingStore();
  const bus = new EventBus(store, { maxAttempts: 1 });

  // The first write is refused for good, the second one goes through: the
  // database is left with a hole, and the reader must not see it.
  store.fail = false;
  store.failSeq = 1;

  const first = bus.append('s1', 'session.created', { title: 'one' }, '2026-12-11T00:00:01.000Z');
  assert.equal(first.degraded, true);
  const second = bus.append('s1', 'session.update', { text: 'two' }, '2026-12-11T00:00:02.000Z');
  assert.equal(second.degraded, undefined, 'the second event reached the database');

  assert.deepEqual(
    store.replayEvents('s1').map((row) => row.seq),
    [2],
    'the database alone has the hole',
  );

  const replayed = bus.replay('s1');
  assert.deepEqual(
    replayed.map((row) => row.seq),
    [1, 2],
    'the reader gets both events, in order and without a gap',
  );
  assert.deepEqual(
    replayed.map((row) => row.kind),
    ['session.created', 'session.update'],
  );
  assert.deepEqual(
    replayed.map((row) => JSON.parse(row.payload ?? '{}')),
    [{ title: 'one' }, { text: 'two' }],
    'the refused event keeps its body',
  );
});

test('the replay honours the cursor when an event waits', () => {
  const store = new RefusingStore();
  const bus = new EventBus(store, { maxAttempts: 1 });

  store.fail = false;
  store.failSeq = 1;
  bus.append('s1', 'session.created', { title: 'one' }, '2026-12-11T00:00:01.000Z');
  bus.append('s1', 'session.update', { text: 'two' }, '2026-12-11T00:00:02.000Z');

  assert.deepEqual(
    bus.replay('s1', 1).map((row) => row.seq),
    [2],
    'the client that already has the first event is not sent it again',
  );
});
