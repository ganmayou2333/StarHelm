import { normalizeEvent, type HubEventKindOrRaw } from './event-model.js';
import { HubEventSeqConflictError, type HubEventRow } from './store.js';

/**
 * One session event as the hub hands it to a subscriber.
 *
 * The kind is one of the unified kinds, or the raw bucket for an event the
 * hub does not know. A degraded event is one the database refused: it stays
 * in the in-memory stream and is written to the database later, so the live
 * view of a session never loses an event because of a write error.
 */
export interface HubEvent {
  seq: number;
  sessionId: string;
  kind: HubEventKindOrRaw;
  payload: unknown;
  createdAt: string;
  /** True when the event is not in the database yet. */
  degraded?: boolean;
}

export type EventListener = (event: HubEvent) => void;

/**
 * The part of the store the bus needs.
 *
 * The bus asks for three things: the number the next event of a session
 * gets, the write of an event under a number it already holds, and the
 * events that are already in the database. A store that refuses the write is
 * what the degraded path is about, so the dependency is kept narrow on
 * purpose.
 */
export interface HubEventStore {
  /** Reserves the next sequence number of a session. */
  reserveEventSeq(sessionId: string): number;
  /** Writes an event under a sequence number the caller already holds. */
  appendEventAt(
    sessionId: string,
    seq: number,
    kind: string,
    payload: unknown,
    createdAt: string,
    expiresAt?: string | null,
  ): void;
  /** The events of a session that are in the database, in sequence order. */
  replayEvents(sessionId: string, batch?: number): HubEventRow[];
}

/** How the bus writes to the database. */
export interface EventBusOptions {
  /** Writes one line about a degraded write. */
  logger?: (line: string) => void;
  /** The clock, for the default created_at. */
  now?: () => Date;
  /** How often one write is attempted before the event degrades. */
  maxAttempts?: number;
  /** How long the bus waits before it tries a degraded event again. */
  retryDelayMs?: number;
}

/** One event that is waiting for the database to take it. */
interface PendingEvent {
  sessionId: string;
  seq: number;
  kind: HubEventKindOrRaw;
  payload: unknown;
  createdAt: string;
}

/**
 * The in-process event bus.
 *
 * The bus owns the event stream of a session. The database holds the events
 * that were written; the events the database refused stay in the bus until
 * it takes them. Both are handed out by `replay`, so a client that
 * reconnects with a cursor sees every event of the session, in order and
 * without a repeat, even when the database was refusing writes.
 *
 * The sequence numbers are counted per session, so one session can be
 * replayed from the first event to the last without a hole in between.
 *
 * A write that fails does not take the event down with it. The bus retries,
 * and when the database keeps refusing the event degrades: it stays in the
 * stream, it is written down as degraded, and it is written to the database
 * again a moment later. The live view of a session therefore never loses an
 * event because of a database error.
 */
export class EventBus {
  private readonly store: HubEventStore;
  private readonly listeners = new Set<{ sessionId: string | null; listener: EventListener }>();
  private readonly pending: PendingEvent[] = [];
  private readonly logger: (line: string) => void;
  private readonly now: () => Date;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(store: HubEventStore, options: EventBusOptions = {}) {
    this.store = store;
    this.logger = options.logger ?? (() => {});
    this.now = options.now ?? (() => new Date());
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 1000);
  }

  /** Appends the event to the store and hands it to the live subscribers. */
  append(
    sessionId: string,
    kind: string,
    payload: unknown,
    createdAt: string = this.now().toISOString(),
  ): HubEvent {
    const normalized = normalizeEvent({ kind, payload });

    // The events that degraded earlier go first: the sequence numbers keep
    // their order when they finally land in the database.
    this.flush();

    const seq = this.store.reserveEventSeq(sessionId);
    const event: HubEvent = {
      seq,
      sessionId,
      kind: normalized.kind,
      payload: normalized.payload,
      createdAt,
    };

    if (this.write(event)) {
      this.publish(event);
      return event;
    }

    this.pending.push({
      sessionId,
      seq,
      kind: normalized.kind,
      payload: normalized.payload,
      createdAt,
    });
    this.logger(
      '事件落库失败，已降级为内存事件（会话 ' +
        sessionId +
        '，类型 ' +
        normalized.kind +
        '，序号 ' +
        seq +
        '）。',
    );
    this.scheduleRetry();
    const degraded: HubEvent = { ...event, degraded: true };
    this.publish(degraded);
    return degraded;
  }

  /**
   * Writes the degraded events that are waiting, in order.
   *
   * The first event that is refused stops the run: the events behind it keep
   * their order, so a hole never appears in the middle of the stream.
   */
  flush(): number {
    let written = 0;
    while (this.pending.length > 0) {
      const event = this.pending[0]!;
      if (!this.write(event)) break;
      this.pending.shift();
      written += 1;
      this.logger(
        '降级事件已补写入库（会话 ' +
          event.sessionId +
          '，类型 ' +
          event.kind +
          '，序号 ' +
          event.seq +
          '）。',
      );
    }
    if (this.pending.length === 0) this.cancelRetry();
    else this.scheduleRetry();
    return written;
  }

  /**
   * The events of a session, in sequence order.
   *
   * The events the database refused are part of the answer: a client that
   * reconnects must not miss them, and must not see them twice either. The
   * events of the database win over the ones that wait, so an event that was
   * written down in the meantime is not handed out twice.
   */
  replay(sessionId: string, cursor?: number): HubEventRow[] {
    const bySeq = new Map<number, HubEventRow>();
    for (const row of this.store.replayEvents(sessionId)) {
      bySeq.set(row.seq, row);
    }
    for (const event of this.pending) {
      if (event.sessionId !== sessionId) continue;
      if (bySeq.has(event.seq)) continue;
      bySeq.set(event.seq, {
        seq: event.seq,
        session_id: event.sessionId,
        kind: event.kind,
        payload: event.payload === undefined ? null : JSON.stringify(event.payload),
        created_at: event.createdAt,
        expires_at: null,
      });
    }
    const rows = [...bySeq.values()].sort((left, right) => left.seq - right.seq);
    return cursor === undefined ? rows : rows.filter((row) => row.seq > cursor);
  }

  /** How many events are waiting for the database. */
  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * The events of one kind that are waiting for the database, of every
   * session.
   *
   * A degraded event is not in the database yet, but it is in the stream of
   * its session: the detail page shows it. A view that collects the events
   * of many sessions has to see the same ones, or the two views would
   * disagree about what happened.
   */
  pendingOfKind(kind: string): HubEventRow[] {
    return this.pending
      .filter((event) => event.kind === kind)
      .map((event) => ({
        seq: event.seq,
        session_id: event.sessionId,
        kind: event.kind,
        payload: event.payload === undefined ? null : JSON.stringify(event.payload),
        created_at: event.createdAt,
        expires_at: null,
      }));
  }

  publish(event: HubEvent): void {
    for (const entry of this.listeners) {
      if (entry.sessionId === null || entry.sessionId === event.sessionId) {
        entry.listener(event);
      }
    }
  }

  /** Subscribes to one session, or to every session when the id is null. */
  subscribe(sessionId: string | null, listener: EventListener): () => void {
    const entry = { sessionId, listener };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /**
   * Writes one event, with the attempts the bus is allowed to make.
   *
   * The sequence number is fixed before the write, so a retry never lands
   * under a different number than the one the subscribers already saw.
   */
  private write(event: HubEvent): boolean {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        this.store.appendEventAt(
          event.sessionId,
          event.seq,
          event.kind,
          event.payload,
          event.createdAt,
        );
        return true;
      } catch (error) {
        if (error instanceof HubEventSeqConflictError) {
          // The number is taken by another event. Retrying would not help:
          // the event keeps its number and waits for the reader to see it.
          this.logger(
            '事件序号冲突，未写入（会话 ' +
              event.sessionId +
              '，类型 ' +
              event.kind +
              '，序号 ' +
              event.seq +
              '）。',
          );
          return false;
        }
        // The database refused the write; try again.
      }
    }
    return false;
  }

  /**
   * Tries the degraded events again after a moment.
   *
   * The timer does not keep the process alive: a hub that is shutting down
   * does not wait for a retry.
   */
  private scheduleRetry(): void {
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.flush();
    }, this.retryDelayMs);
    this.retryTimer.unref?.();
  }

  private cancelRetry(): void {
    if (this.retryTimer === null) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}
