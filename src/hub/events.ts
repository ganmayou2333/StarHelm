import { normalizeEvent, type HubEventKindOrRaw } from './event-model.js';

/**
 * One session event as the hub hands it to a subscriber.
 *
 * The kind is one of the unified kinds, or the raw bucket for an event the
 * hub does not know. A degraded event is one the database refused: it stays
 * in the in-memory stream and is retried later, so the live view of a
 * session never loses an event because of a write error.
 */
export interface HubEvent {
  seq: number;
  sessionId: string;
  kind: HubEventKindOrRaw;
  payload: unknown;
  createdAt: string;
  /** True when the event could not be written to the database. */
  degraded?: boolean;
}

export type EventListener = (event: HubEvent) => void;

/**
 * The part of the store the bus needs.
 *
 * The bus only asks for two things: the number the next event of a session
 * gets, and the write of an event under a number it already handed out. A
 * store that refuses the write is what the degraded path is about, so the
 * dependency is kept narrow on purpose.
 */
export interface HubEventStore {
  /** The highest sequence number a session has, or 0 when it has none. */
  maxEventSeq(sessionId: string): number;
  /** Writes an event under a sequence number the caller already handed out. */
  appendEventAt(
    sessionId: string,
    seq: number,
    kind: string,
    payload: unknown,
    createdAt: string,
    expiresAt?: string | null,
  ): void;
}

/** How the bus writes to the database. */
export interface EventBusOptions {
  /** Writes one line about a degraded write. */
  logger?: (line: string) => void;
  /** The clock, for the default created_at. */
  now?: () => Date;
  /** How often one write is attempted before the event degrades. */
  maxAttempts?: number;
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
 * The store stays the authority: the sequence number of an event is the one
 * the database assigned, so a subscriber that reconnects with a cursor can
 * always be brought up to date without a gap and without a repeat.
 *
 * The sequence numbers are counted per session, so one session can be
 * replayed from the first event to the last without a hole in between.
 *
 * A write that fails does not take the event down with it. The bus retries,
 * and when the database keeps refusing the event degrades: it stays in the
 * in-memory stream, it is written down as degraded, and it is retried with
 * the next write. The live view of a session therefore never loses an event
 * because of a database error.
 */
export class EventBus {
  private readonly store: HubEventStore;
  private readonly listeners = new Set<{ sessionId: string | null; listener: EventListener }>();
  private readonly pending: PendingEvent[] = [];
  private readonly reserved = new Map<string, number>();
  private readonly logger: (line: string) => void;
  private readonly now: () => Date;
  private readonly maxAttempts: number;

  constructor(store: HubEventStore, options: EventBusOptions = {}) {
    this.store = store;
    this.logger = options.logger ?? (() => {});
    this.now = options.now ?? (() => new Date());
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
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

    const seq = this.nextSeq(sessionId);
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
    return written;
  }

  /** How many events are waiting for the database. */
  get pendingCount(): number {
    return this.pending.length;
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
      } catch {
        // The database refused the write; try again.
      }
    }
    return false;
  }

  /**
   * The next sequence number of a session.
   *
   * The database has the last word, but the number that was handed out to a
   * degraded event is remembered too, so a degraded event and the event that
   * follows it never share a number.
   */
  private nextSeq(sessionId: string): number {
    let stored = 0;
    try {
      stored = this.store.maxEventSeq(sessionId);
    } catch {
      // The database is not readable; the reserved numbers carry the stream.
    }
    const reserved = this.reserved.get(sessionId) ?? 0;
    const seq = Math.max(stored, reserved) + 1;
    this.reserved.set(sessionId, seq);
    return seq;
  }
}
