import type { HubStore } from './store.js';

/** One session event as the hub hands it to a subscriber. */
export interface HubEvent {
  seq: number;
  sessionId: string;
  kind: string;
  payload: unknown;
  createdAt: string;
}

export type EventListener = (event: HubEvent) => void;

/**
 * The in-process event bus.
 *
 * The store stays the authority: the sequence number of an event is the one
 * the database assigned, so a subscriber that reconnects with a cursor can
 * always be brought up to date without a gap and without a repeat.
 */
export class EventBus {
  private readonly store: HubStore;
  private readonly listeners = new Set<{ sessionId: string | null; listener: EventListener }>();

  constructor(store: HubStore) {
    this.store = store;
  }

  /** Appends the event to the store and hands it to the live subscribers. */
  append(sessionId: string, kind: string, payload: unknown, createdAt: string): HubEvent {
    const seq = this.store.appendEvent(sessionId, kind, payload, createdAt);
    const event: HubEvent = { seq, sessionId, kind, payload, createdAt };
    this.publish(event);
    return event;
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
}
