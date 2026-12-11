import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeEvent, type HubEventKindOrRaw } from './event-model.js';
import { hubSchemaVersion, migrateHub } from './migrations.js';

/** The session states the hub knows about. */
export type HubSessionStatus =
  | 'starting'
  | 'running'
  | 'waiting_approval'
  | 'stopped'
  | 'failed'
  | 'exited';

export interface HubSessionRow {
  id: string;
  title: string;
  harness: string | null;
  workspace_path: string | null;
  profile_id: string | null;
  provider_id: string | null;
  status: HubSessionStatus;
  created_at: string;
  updated_at: string;
}

export interface HubEventRow {
  seq: number;
  session_id: string;
  kind: HubEventKindOrRaw;
  payload: string | null;
  created_at: string;
  expires_at: string | null;
}

export interface HubProfileRow {
  id: string;
  name: string;
  dir: string;
  created_at: string;
  updated_at: string;
}

export interface HubProviderSnapshotRow {
  id: string;
  provider_id: string | null;
  account_label: string | null;
  captured_at: string;
  payload: string | null;
}

/**
 * The hub side of the database.
 *
 * It shares the database file with the v0.1 task store and never touches a
 * v0.1 table: the hub only adds the session, event, profile and provider
 * tables and keeps its own records there.
 */
export class HubStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;\nPRAGMA busy_timeout = 5000;');
    migrateHub(this.db);
  }

  close(): void {
    this.db.close();
  }

  /** The applied schema version of the hub tables. */
  schemaVersion(): number {
    return hubSchemaVersion(this.db);
  }

  // ---- sessions ---------------------------------------------------------

  createSession(row: HubSessionRow): void {
    this.db
      .prepare(
        'INSERT INTO sessions (id, title, harness, workspace_path, profile_id, provider_id, status, created_at, updated_at)'
          + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        row.id,
        row.title,
        row.harness,
        row.workspace_path,
        row.profile_id,
        row.provider_id,
        row.status,
        row.created_at,
        row.updated_at,
      );
  }

  getSession(id: string): HubSessionRow | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapSession(row) : null;
  }

  listSessions(limit = 100): HubSessionRow[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map(mapSession);
  }

  updateSession(
    id: string,
    patch: Partial<Pick<HubSessionRow, 'title' | 'harness' | 'workspace_path' | 'profile_id' | 'provider_id' | 'status' | 'updated_at'>>,
  ): void {
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (keys.length === 0) return;
    const assignments = keys.map((key) => key + ' = ?').join(', ');
    const values = keys.map((key) => patch[key] ?? null);
    this.db.prepare('UPDATE sessions SET ' + assignments + ' WHERE id = ?').run(...values, id);
  }

  /**
   * Removes a session and the events that belong to it. Returns false when
   * there was no such session.
   */
  deleteSession(id: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM session_events WHERE session_id = ?').run(id);
      const result = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      this.db.exec('COMMIT');
      return Number(result.changes) > 0;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** The highest event sequence number of a session, or 0 when it has none. */
  maxEventSeq(sessionId: string): number {
    const row = this.db
      .prepare('SELECT MAX(seq) AS seq FROM session_events WHERE session_id = ?')
      .get(sessionId) as { seq: number | null } | undefined;
    return row?.seq ?? 0;
  }

  // ---- session events ---------------------------------------------------

  /**
   * The sequence number the next event of a session gets.
   *
   * The number belongs to the session and counts from one, so the events of a
   * session are a continuous run: a number that is missing is an event that
   * is missing.
   */
  nextEventSeq(sessionId: string): number {
    return this.maxEventSeq(sessionId) + 1;
  }

  /**
   * Appends an event and returns its sequence number.
   *
   * The kind is normalised on the way in: an event the hub does not know is
   * filed under the raw kind with its original name and body kept, so the
   * stored stream never loses an event.
   */
  appendEvent(
    sessionId: string,
    kind: string,
    payload: unknown,
    createdAt: string,
    expiresAt: string | null = null,
  ): number {
    const seq = this.nextEventSeq(sessionId);
    const normalized = normalizeEvent({ kind, payload });
    this.db
      .prepare(
        'INSERT INTO session_events (session_id, seq, kind, payload, created_at, expires_at)'
          + ' VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        sessionId,
        seq,
        normalized.kind,
        normalized.payload === undefined ? null : JSON.stringify(normalized.payload),
        createdAt,
        expiresAt,
      );
    return seq;
  }

  /**
   * Appends an event under a sequence number the caller already handed out.
   *
   * The bus reserves the number before it writes, so a retried write lands
   * under the same number the subscribers already saw. Writing it twice
   * replaces the earlier row instead of failing.
   */
  appendEventAt(
    sessionId: string,
    seq: number,
    kind: string,
    payload: unknown,
    createdAt: string,
    expiresAt: string | null = null,
  ): void {
    const normalized = normalizeEvent({ kind, payload });
    this.db
      .prepare(
        'INSERT INTO session_events (session_id, seq, kind, payload, created_at, expires_at)'
          + ' VALUES (?, ?, ?, ?, ?, ?)'
          + ' ON CONFLICT(session_id, seq) DO UPDATE SET'
          + ' kind = excluded.kind, payload = excluded.payload,'
          + ' created_at = excluded.created_at, expires_at = excluded.expires_at',
      )
      .run(
        sessionId,
        seq,
        normalized.kind,
        normalized.payload === undefined ? null : JSON.stringify(normalized.payload),
        createdAt,
        expiresAt,
      );
  }

  /**
   * Lists the events of a session. When a cursor is given only the events
   * after that sequence number are returned, which is how a reconnecting
   * client catches up without ever receiving an event twice.
   */
  listEvents(sessionId: string, limit = 500, cursor?: number): HubEventRow[] {
    const rows =
      cursor === undefined
        ? (this.db
            .prepare('SELECT * FROM session_events WHERE session_id = ? ORDER BY seq ASC LIMIT ?')
            .all(sessionId, limit) as unknown as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              'SELECT * FROM session_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
            )
            .all(sessionId, cursor, limit) as unknown as Array<Record<string, unknown>>);
    return rows.map((row) => ({
      seq: Number(row.seq),
      session_id: String(row.session_id),
      kind: String(row.kind) as HubEventKindOrRaw,
      payload: row.payload === null ? null : String(row.payload),
      created_at: String(row.created_at),
      expires_at: row.expires_at === null ? null : String(row.expires_at),
    }));
  }

  /**
   * Replays the whole event stream of a session, in sequence order.
   *
   * The rows are read in batches until the stream is exhausted, so a session
   * with more events than one batch holds is replayed completely.
   */
  replayEvents(sessionId: string, batch = 500): HubEventRow[] {
    const rows: HubEventRow[] = [];
    let cursor: number | undefined;
    for (;;) {
      const page = this.listEvents(sessionId, batch, cursor);
      if (page.length === 0) break;
      rows.push(...page);
      if (page.length < batch) break;
      cursor = page[page.length - 1]!.seq;
    }
    return rows;
  }

  // ---- profiles ---------------------------------------------------------

  upsertProfile(row: HubProfileRow): void {
    this.db
      .prepare(
        'INSERT INTO profiles (id, name, dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
          + ' ON CONFLICT(id) DO UPDATE SET name = excluded.name, dir = excluded.dir, updated_at = excluded.updated_at',
      )
      .run(row.id, row.name, row.dir, row.created_at, row.updated_at);
  }

  getProfile(id: string): HubProfileRow | null {
    const row = this.db.prepare('SELECT * FROM profiles WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      dir: String(row.dir),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  listProfiles(): HubProfileRow[] {
    const rows = this.db.prepare('SELECT * FROM profiles ORDER BY id ASC').all() as unknown as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      dir: String(row.dir),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    }));
  }

  // ---- provider snapshots -----------------------------------------------

  recordProviderSnapshot(row: HubProviderSnapshotRow): void {
    this.db
      .prepare(
        'INSERT INTO provider_snapshots (id, provider_id, account_label, captured_at, payload)'
          + ' VALUES (?, ?, ?, ?, ?)',
      )
      .run(row.id, row.provider_id, row.account_label, row.captured_at, row.payload);
  }

  listProviderSnapshots(limit = 50): HubProviderSnapshotRow[] {
    const rows = this.db
      .prepare('SELECT * FROM provider_snapshots ORDER BY captured_at DESC, id DESC LIMIT ?')
      .all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      provider_id: row.provider_id === null ? null : String(row.provider_id),
      account_label: row.account_label === null ? null : String(row.account_label),
      captured_at: String(row.captured_at),
      payload: row.payload === null ? null : String(row.payload),
    }));
  }
}

function mapSession(row: Record<string, unknown>): HubSessionRow {
  return {
    id: String(row.id),
    title: String(row.title),
    harness: row.harness === null ? null : String(row.harness),
    workspace_path: row.workspace_path === null ? null : String(row.workspace_path),
    profile_id: row.profile_id === null ? null : String(row.profile_id),
    provider_id: row.provider_id === null ? null : String(row.provider_id),
    status: String(row.status) as HubSessionStatus,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}
