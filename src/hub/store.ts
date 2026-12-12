import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeEvent, type HubEventKindOrRaw } from './event-model.js';
import { hubSchemaVersion, migrateHub } from './migrations.js';
import type { SessionWorkspaceMode } from './workspace.js';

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
  /** Who owns the workspace: null for the sessions of the earlier cards. */
  workspace_mode: SessionWorkspaceMode | null;
  /** The repository the work tree was cut from. */
  workspace_repo_path: string | null;
  /** The branch checked out in the work tree. */
  workspace_branch: string | null;
  /** The commit the work tree was cut from. */
  workspace_base_sha: string | null;
  profile_id: string | null;
  provider_id: string | null;
  status: HubSessionStatus;
  created_at: string;
  updated_at: string;
}

/**
 * The evidence of the exit of a session (M1-6).
 *
 * One session has at most one exit: the evidence of the last one is the
 * one that is kept.
 */
export interface HubExitEvidenceRow {
  session_id: string;
  /** Who asked for the stop: the person or the host. */
  initiator: string;
  /** Why the session ended. */
  reason: string;
  /** How the session ended: it listened, or it had to be taken down. */
  mode: string;
  /** How long the stop took. */
  duration_ms: number;
  /** 1 when the exit of the process was confirmed. */
  process_tree_confirmed: number;
  /** What was confirmed. */
  confirmed_scope: string;
  /** The exit code of the process, when it exited on its own. */
  exit_code: number | null;
  /** The signal that ended the process, when there was one. */
  signal: string | null;
  /** When the evidence was written. */
  recorded_at: string;
  /** 1 when the person says the exit is handled. */
  acknowledged: number;
}

export interface HubEventRow {
  seq: number;
  session_id: string;
  kind: HubEventKindOrRaw;
  payload: string | null;
  created_at: string;
  expires_at: string | null;
}

/**
 * One permission request of a session, with the session it belongs to.
 *
 * The request is not stored twice: it is the event of the session, read
 * together with the name of that session. The centre of the permissions
 * shows the same request the detail page of the session shows.
 */
export interface HubPermissionEventRow extends HubEventRow {
  /** The title of the session the request belongs to. */
  session_title: string;
  /** The harness of that session. */
  harness: string | null;
}

/**
 * One event that carries usage or quota, with the session it belongs to.
 *
 * The usage of a session is not a table of its own: it is the events of
 * the session, read over all the sessions. The session an event belongs to
 * is therefore the session it was written for - the same answer the detail
 * page of that session gives.
 */
export interface HubUsageEventRow extends HubEventRow {
  /** The title of the session the event belongs to. */
  session_title: string;
  /** The harness of that session. */
  harness: string | null;
}

/**
 * One event that can raise a reminder, with the session it belongs to.
 *
 * The reminders are not stored twice: they are the events of the sessions,
 * read together with the name of those sessions. The detail page of a
 * session shows the same events the reminder is built from.
 */
export interface HubReminderEventRow extends HubEventRow {
  /** The title of the session the event belongs to. */
  session_title: string;
  /** The harness of that session. */
  harness: string | null;
}

/**
 * One reminder that was raised.
 *
 * The row is the record of the fact that the reminder went out: the key of
 * the event it came from, the facts it named, and when it was raised. The
 * key is the primary key, so the same event cannot be raised twice.
 */
export interface HubNotificationRow {
  key: string;
  kind: string;
  session_id: string;
  session_title: string;
  harness: string | null;
  reason: string;
  occurred_at: string;
  notified_at: string;
  /** How the reminder was dealt with: raised, or suppressed by the switch. */
  state: string;
}

/**
 * The refusal of a write that lands on a sequence number that is taken.
 *
 * A sequence number belongs to exactly one event. A write that would replace
 * the event that is already under the number is refused with this error
 * instead of silently overwriting it, so the record of a session can never
 * change behind the back of the reader.
 */
export class HubEventSeqConflictError extends Error {
  readonly sessionId: string;
  readonly seq: number;

  constructor(sessionId: string, seq: number) {
    super('事件序号 ' + seq + ' 已被会话 ' + sessionId + ' 的另一条事件占用。');
    this.name = 'HubEventSeqConflictError';
    this.sessionId = sessionId;
    this.seq = seq;
  }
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
  /**
   * The highest sequence number handed out per session.
   *
   * The numbers live in memory on purpose: a number that was handed out but
   * not written down yet must not be handed out twice, not even by a second
   * writer of the same session.
   */
  private readonly reservedSeq = new Map<string, number>();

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
        'INSERT INTO sessions (id, title, harness, workspace_path, workspace_mode, workspace_repo_path,'
          + ' workspace_branch, workspace_base_sha, profile_id, provider_id, status, created_at, updated_at)'
          + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        row.id,
        row.title,
        row.harness,
        row.workspace_path,
        row.workspace_mode,
        row.workspace_repo_path,
        row.workspace_branch,
        row.workspace_base_sha,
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
    patch: Partial<
      Pick<
        HubSessionRow,
        | 'title'
        | 'harness'
        | 'workspace_path'
        | 'workspace_mode'
        | 'workspace_repo_path'
        | 'workspace_branch'
        | 'workspace_base_sha'
        | 'profile_id'
        | 'provider_id'
        | 'status'
        | 'updated_at'
      >
    >,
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
      // The exit evidence of a session that is gone: an exit that was
      // confirmed may go with it. An exit that was never confirmed may
      // not: the harness may still be working in the workspace, and the
      // gate is there for exactly that. Deleting a session does not lift
      // the gate - only a confirmed exit or the person saying that the
      // exit is handled does.
      this.db
        .prepare(
          'DELETE FROM session_exit_evidence WHERE session_id = ?'
            + ' AND (process_tree_confirmed = 1 OR acknowledged = 1)',
        )
        .run(id);
      const result = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      this.db.exec('COMMIT');
      this.reservedSeq.delete(id);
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
   * Reserves the sequence number the next event of a session gets.
   *
   * One place hands the numbers out, so two writers of the same session can
   * never pick the same number. The number counts from one within its
   * session, so the events of a session are a continuous run: a number that
   * is missing is an event that is missing.
   *
   * A number that was handed out but not written down yet still counts, so a
   * degraded event keeps the number its subscribers already saw.
   */
  reserveEventSeq(sessionId: string): number {
    const reserved = this.reservedSeq.get(sessionId) ?? 0;
    const next = Math.max(reserved, this.maxEventSeq(sessionId)) + 1;
    this.reservedSeq.set(sessionId, next);
    return next;
  }

  /**
   * The event that sits under a sequence number, or null when there is none.
   */
  eventAt(sessionId: string, seq: number): HubEventRow | null {
    const row = this.db
      .prepare('SELECT * FROM session_events WHERE session_id = ? AND seq = ?')
      .get(sessionId, seq) as Record<string, unknown> | undefined;
    return row ? mapEvent(row) : null;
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
    const normalized = normalizeEvent({ kind, payload });
    const seq = this.reserveEventSeq(sessionId);
    this.appendEventAt(
      sessionId,
      seq,
      normalized.kind,
      normalized.payload,
      createdAt,
      expiresAt,
    );
    return seq;
  }

  /**
   * Appends an event under a sequence number the caller already holds.
   *
   * The number belongs to one event: a write that lands on a number that is
   * already taken is refused with a conflict instead of replacing the event
   * that is there. Writing the very same event again is a no-op, so a retried
   * write does not fail because of its own earlier attempt.
   *
   * The kind and the body are stored as they are handed in: the caller of
   * this method is the event bus, which has already normalised them.
   */
  appendEventAt(
    sessionId: string,
    seq: number,
    kind: string,
    payload: unknown,
    createdAt: string,
    expiresAt: string | null = null,
  ): void {
    const text = payload === undefined ? null : JSON.stringify(payload);
    const existing = this.eventAt(sessionId, seq);
    if (existing) {
      if (
        existing.kind === kind &&
        existing.payload === text &&
        existing.created_at === createdAt
      ) {
        return;
      }
      throw new HubEventSeqConflictError(sessionId, seq);
    }
    this.db
      .prepare(
        'INSERT INTO session_events (session_id, seq, kind, payload, created_at, expires_at)'
          + ' VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(sessionId, seq, kind, text, createdAt, expiresAt);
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
    return rows.map(mapEvent);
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

  /**
   * The permission requests of every session, newest first.
   *
   * The requests are not a table of their own: they are the events of the
   * kind `permission.requested`, read over all the sessions. The session a
   * request belongs to is therefore the session it was written for - the
   * same answer the detail page of that session gives.
   *
   * The order is the one a person reads them in: the newest request first,
   * and the requests of one ms apart keep the order of their sequence
   * numbers, so the list is the same every time it is read.
   */
  listPermissionEvents(options: { sessionId?: string; limit?: number } = {}): HubPermissionEventRow[] {
    const limit = Math.max(1, Math.min(options.limit ?? 500, 2000));
    const rows =
      options.sessionId === undefined
        ? (this.db
            .prepare(
              'SELECT e.*, COALESCE(s.title, \'\') AS session_title, s.harness AS harness'
                + ' FROM session_events e'
                + ' LEFT JOIN sessions s ON s.id = e.session_id'
                + ' WHERE e.kind = ?'
                + ' ORDER BY e.created_at DESC, e.session_id ASC, e.seq DESC'
                + ' LIMIT ?',
            )
            .all('permission.requested', limit) as unknown as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              'SELECT e.*, COALESCE(s.title, \'\') AS session_title, s.harness AS harness'
                + ' FROM session_events e'
                + ' LEFT JOIN sessions s ON s.id = e.session_id'
                + ' WHERE e.kind = ? AND e.session_id = ?'
                + ' ORDER BY e.created_at DESC, e.session_id ASC, e.seq DESC'
                + ' LIMIT ?',
            )
            .all('permission.requested', options.sessionId, limit) as unknown as Array<
            Record<string, unknown>
          >);
    return rows.map(mapPermissionEvent);
  }

  /**
   * The events that carry the usage or the quota of a session, oldest first.
   *
   * Three kinds of events are read: the end of a turn (the usage of that
   * turn), the update of a session that reports the context window, and the
   * quota the bridge pushed or the adapter asked for. The body of an event
   * is read in the database, so a session with many updates does not have
   * to be read whole.
   *
   * A body that is not JSON is not a reason to fail: it is simply not an
   * event of this kind.
   */
  listUsageEvents(options: { sessionId?: string; limit?: number } = {}): HubUsageEventRow[] {
    const limit = Math.max(1, Math.min(options.limit ?? 5000, 20000));
    const scope =
      options.sessionId === undefined ? '' : ' AND e.session_id = ?';
    const rows = this.db
      .prepare(
        "SELECT e.*, COALESCE(s.title, '') AS session_title, s.harness AS harness"
          + ' FROM session_events e'
          + ' LEFT JOIN sessions s ON s.id = e.session_id'
          + " WHERE (e.kind = 'turn.finished'"
          + " OR (e.kind = 'session.update'"
          + " AND json_extract(CASE WHEN json_valid(e.payload) THEN e.payload ELSE '{}' END,"
          + " '$.update.sessionUpdate') = 'usage_update')"
          + " OR e.kind = 'quota.update')" +
          scope +
          ' ORDER BY e.created_at ASC, e.session_id ASC, e.seq ASC'
          + ' LIMIT ?',
      )
      .all(
        ...(options.sessionId === undefined ? [] : [options.sessionId]),
        limit,
      ) as unknown as Array<Record<string, unknown>>;
    return rows.map(mapUsageEvent);
  }

  // ---- reminders (#97) ---------------------------------------------------

  /**
   * The events of the sessions that can raise a reminder, newest first.
   *
   * Three kinds of event are read: the end of a run, the failure of a run
   * and the exit of a session that failed. The events are read over all
   * the sessions, so a reminder of one session is found next to the
   * reminders of the others.
   *
   * The order is the newest first, because the newest fact of a session is
   * the one the person has to see: a session that failed after it finished
   * a run waits with the failure. The window holds the newest events, so a
   * fact that happened long ago does not push the fresh ones out.
   */
  listReminderEvents(options: { limit?: number } = {}): HubReminderEventRow[] {
    const limit = Math.max(1, Math.min(options.limit ?? 500, 5000));
    const rows = this.db
      .prepare(
        "SELECT e.*, COALESCE(s.title, '') AS session_title, s.harness AS harness"
          + ' FROM session_events e'
          + ' LEFT JOIN sessions s ON s.id = e.session_id'
          + " WHERE e.kind IN ('turn.finished', 'error', 'session.exited')"
          + ' ORDER BY e.created_at DESC, e.session_id ASC, e.seq DESC'
          + ' LIMIT ?',
      )
      .all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map(mapReminderEvent);
  }

  /**
   * The keys of the reminders that were raised.
   *
   * The keys are what makes a reminder raise once: the hub asks for the
   * keys it already raised and leaves them out of the pending ones.
   */
  listNotificationKeys(): string[] {
    const rows = this.db.prepare('SELECT key FROM hub_notifications').all() as unknown as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => String(row.key));
  }

  /** Writes down that a reminder was raised. */
  recordNotification(row: HubNotificationRow): void {
    this.db
      .prepare(
        'INSERT INTO hub_notifications (key, kind, session_id, session_title, harness, reason,'
          + ' occurred_at, notified_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          + ' ON CONFLICT(key) DO NOTHING',
      )
      .run(
        row.key,
        row.kind,
        row.session_id,
        row.session_title,
        row.harness,
        row.reason,
        row.occurred_at,
        row.notified_at,
        row.state,
      );
  }

  /** The reminders that were raised, newest first. */
  listNotifications(limit = 50): HubNotificationRow[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM hub_notifications WHERE state = 'notified'"
          + ' ORDER BY notified_at DESC, key DESC LIMIT ?',
      )
      .all(Math.max(1, Math.min(limit, 500))) as unknown as Array<Record<string, unknown>>;
    return rows.map(mapNotification);
  }

  // ---- settings ---------------------------------------------------------

  /** The value of a setting of the hub, when it has one. */
  getSetting(name: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM hub_settings WHERE name = ?').get(name) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  /** Writes the value of a setting of the hub. */
  setSetting(name: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO hub_settings (name, value) VALUES (?, ?)'
          + ' ON CONFLICT(name) DO UPDATE SET value = excluded.value',
      )
      .run(name, value);
  }

  // ---- exit evidence ----------------------------------------------------

  /**
   * Writes the evidence of the exit of a session down.
   *
   * The evidence of a session is replaced, not appended: a session that is
   * stopped twice has one exit, and it is the last one.
   */
  recordExitEvidence(row: HubExitEvidenceRow): void {
    this.db
      .prepare(
        'INSERT INTO session_exit_evidence (session_id, initiator, reason, mode, duration_ms,'
          + ' process_tree_confirmed, confirmed_scope, exit_code, signal, recorded_at, acknowledged)'
          + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          + ' ON CONFLICT(session_id) DO UPDATE SET initiator = excluded.initiator,'
          + ' reason = excluded.reason, mode = excluded.mode, duration_ms = excluded.duration_ms,'
          + ' process_tree_confirmed = excluded.process_tree_confirmed,'
          + ' confirmed_scope = excluded.confirmed_scope, exit_code = excluded.exit_code,'
          + ' signal = excluded.signal, recorded_at = excluded.recorded_at,'
          + ' acknowledged = excluded.acknowledged',
      )
      .run(
        row.session_id,
        row.initiator,
        row.reason,
        row.mode,
        row.duration_ms,
        row.process_tree_confirmed,
        row.confirmed_scope,
        row.exit_code,
        row.signal,
        row.recorded_at,
        row.acknowledged,
      );
  }

  /** The evidence of the exit of a session, when there is one. */
  getExitEvidence(sessionId: string): HubExitEvidenceRow | null {
    const row = this.db
      .prepare('SELECT * FROM session_exit_evidence WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? mapExitEvidence(row) : null;
  }

  /**
   * The exits that were never confirmed and are not handled yet.
   *
   * These are the barriers of the hub: a harness that did not go away may
   * still be working in a workspace, so no new session is started until the
   * person says it is handled.
   */
  listUnconfirmedExits(): HubExitEvidenceRow[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM session_exit_evidence'
          + ' WHERE process_tree_confirmed = 0 AND acknowledged = 0'
          + ' ORDER BY recorded_at ASC',
      )
      .all() as unknown as Array<Record<string, unknown>>;
    return rows.map(mapExitEvidence);
  }

  /**
   * Marks the exit of a session as handled by the person.
   *
   * The evidence keeps saying that the exit was not confirmed: only the
   * barrier is lifted.
   */
  acknowledgeExit(sessionId: string): boolean {
    const result = this.db
      .prepare('UPDATE session_exit_evidence SET acknowledged = 1 WHERE session_id = ?')
      .run(sessionId);
    return Number(result.changes) > 0;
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

function mapEvent(row: Record<string, unknown>): HubEventRow {
  return {
    seq: Number(row.seq),
    session_id: String(row.session_id),
    kind: String(row.kind) as HubEventKindOrRaw,
    payload: row.payload === null ? null : String(row.payload),
    created_at: String(row.created_at),
    expires_at: row.expires_at === null ? null : String(row.expires_at),
  };
}

function mapPermissionEvent(row: Record<string, unknown>): HubPermissionEventRow {
  return {
    seq: Number(row.seq),
    session_id: String(row.session_id),
    kind: String(row.kind) as HubEventKindOrRaw,
    payload: row.payload === null ? null : String(row.payload),
    created_at: String(row.created_at),
    expires_at: row.expires_at === null ? null : String(row.expires_at),
    session_title: row.session_title === null ? '' : String(row.session_title),
    harness: row.harness === null ? null : String(row.harness),
  };
}

function mapUsageEvent(row: Record<string, unknown>): HubUsageEventRow {
  return {
    seq: Number(row.seq),
    session_id: String(row.session_id),
    kind: String(row.kind) as HubEventKindOrRaw,
    payload: row.payload === null ? null : String(row.payload),
    created_at: String(row.created_at),
    expires_at: row.expires_at === null ? null : String(row.expires_at),
    session_title: row.session_title === null ? '' : String(row.session_title),
    harness: row.harness === null ? null : String(row.harness),
  };
}

function mapReminderEvent(row: Record<string, unknown>): HubReminderEventRow {
  return {
    seq: Number(row.seq),
    session_id: String(row.session_id),
    kind: String(row.kind) as HubEventKindOrRaw,
    payload: row.payload === null ? null : String(row.payload),
    created_at: String(row.created_at),
    expires_at: row.expires_at === null ? null : String(row.expires_at),
    session_title: row.session_title === null ? '' : String(row.session_title),
    harness: row.harness === null ? null : String(row.harness),
  };
}

function mapNotification(row: Record<string, unknown>): HubNotificationRow {
  return {
    key: String(row.key),
    kind: String(row.kind),
    session_id: String(row.session_id),
    session_title: row.session_title === null ? '' : String(row.session_title),
    harness: row.harness === null ? null : String(row.harness),
    reason: row.reason === null ? '' : String(row.reason),
    occurred_at: String(row.occurred_at),
    notified_at: String(row.notified_at),
    state: row.state === null || row.state === undefined ? 'notified' : String(row.state),
  };
}

function mapExitEvidence(row: Record<string, unknown>): HubExitEvidenceRow {
  return {
    session_id: String(row.session_id),
    initiator: String(row.initiator),
    reason: String(row.reason),
    mode: String(row.mode),
    duration_ms: Number(row.duration_ms),
    process_tree_confirmed: Number(row.process_tree_confirmed),
    confirmed_scope: String(row.confirmed_scope),
    exit_code: row.exit_code === null ? null : Number(row.exit_code),
    signal: row.signal === null ? null : String(row.signal),
    recorded_at: String(row.recorded_at),
    acknowledged: Number(row.acknowledged),
  };
}

function mapSession(row: Record<string, unknown>): HubSessionRow {
  return {
    id: String(row.id),
    title: String(row.title),
    harness: row.harness === null ? null : String(row.harness),
    workspace_path: row.workspace_path === null ? null : String(row.workspace_path),
    workspace_mode:
      row.workspace_mode === null ? null : (String(row.workspace_mode) as SessionWorkspaceMode),
    workspace_repo_path: row.workspace_repo_path === null ? null : String(row.workspace_repo_path),
    workspace_branch: row.workspace_branch === null ? null : String(row.workspace_branch),
    workspace_base_sha: row.workspace_base_sha === null ? null : String(row.workspace_base_sha),
    profile_id: row.profile_id === null ? null : String(row.profile_id),
    provider_id: row.provider_id === null ? null : String(row.provider_id),
    status: String(row.status) as HubSessionStatus,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}
