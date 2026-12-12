import type { DatabaseSync } from 'node:sqlite';

/** One ordered schema step. The version numbers must be consecutive from 1. */
export interface HubMigration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

export const HUB_SCHEMA_VERSION = 5;

const SCHEMA_VERSION_TABLE = [
  "CREATE TABLE IF NOT EXISTS schema_version (",
  "  version INTEGER PRIMARY KEY,",
  "  name TEXT NOT NULL,",
  "  applied_at TEXT NOT NULL",
  ");",
].join('\n');

/**
 * The v1 hub tables. They live beside the v0.1 tables: the hub never rewrites
 * a v0.1 table, it only adds its own.
 */
const M0_SESSION_TABLES = [
  "CREATE TABLE IF NOT EXISTS sessions (",
  "  id TEXT PRIMARY KEY,",
  "  title TEXT NOT NULL DEFAULT '',",
  "  harness TEXT,",
  "  workspace_path TEXT,",
  "  profile_id TEXT,",
  "  provider_id TEXT,",
  "  status TEXT NOT NULL,",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL",
  ");",
  "CREATE TABLE IF NOT EXISTS session_events (",
  "  seq INTEGER PRIMARY KEY AUTOINCREMENT,",
  "  session_id TEXT NOT NULL,",
  "  kind TEXT NOT NULL,",
  "  payload TEXT,",
  "  created_at TEXT NOT NULL,",
  "  expires_at TEXT",
  ");",
  "CREATE INDEX IF NOT EXISTS idx_session_events_session ON session_events(session_id, seq);",
  "CREATE TABLE IF NOT EXISTS profiles (",
  "  id TEXT PRIMARY KEY,",
  "  name TEXT NOT NULL,",
  "  dir TEXT NOT NULL,",
  "  created_at TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL",
  ");",
  "CREATE TABLE IF NOT EXISTS provider_snapshots (",
  "  id TEXT PRIMARY KEY,",
  "  provider_id TEXT,",
  "  account_label TEXT,",
  "  captured_at TEXT NOT NULL,",
  "  payload TEXT",
  ");",
].join('\n');

/**
 * The M1-2 step: the sequence number belongs to the session, not to the
 * database.
 *
 * The first version counted one sequence over all sessions, so the events of
 * one session had holes in between whenever another session was written.
 * A replay could then not tell a hole from a lost event. The number now
 * belongs to the session and counts from one, so the events of a session are
 * a continuous run and a missing number is a missing event.
 */
const M1_SESSION_EVENT_SEQUENCE = [
  "CREATE TABLE session_events_m1 (",
  "  session_id TEXT NOT NULL,",
  "  seq INTEGER NOT NULL,",
  "  kind TEXT NOT NULL,",
  "  payload TEXT,",
  "  created_at TEXT NOT NULL,",
  "  expires_at TEXT,",
  "  PRIMARY KEY (session_id, seq)",
  ");",
  "INSERT INTO session_events_m1 (session_id, seq, kind, payload, created_at, expires_at)",
  "  SELECT session_id,",
  "         ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY seq),",
  "         kind, payload, created_at, expires_at",
  "    FROM session_events;",
  "DROP TABLE session_events;",
  "ALTER TABLE session_events_m1 RENAME TO session_events;",
  "CREATE INDEX IF NOT EXISTS idx_session_events_session ON session_events(session_id, seq);",
].join('\n');

/**
 * The M1-4 step: the workspace of a session becomes a first class record.
 *
 * The mode says who owns the directory: a work tree was cut by StarHelm and
 * may be recycled, a plain directory belongs to the user and is never
 * removed. The mode stays empty for the sessions of the earlier cards: they
 * have no workspace StarHelm owns, so they are treated as plain ones.
 */
const M1_SESSION_WORKSPACES = [
  "ALTER TABLE sessions ADD COLUMN workspace_mode TEXT;",
  "ALTER TABLE sessions ADD COLUMN workspace_repo_path TEXT;",
  "ALTER TABLE sessions ADD COLUMN workspace_branch TEXT;",
  "ALTER TABLE sessions ADD COLUMN workspace_base_sha TEXT;",
].join('\n');

/**
 * The M1-6 step: the exit of a session becomes evidence.
 *
 * The evidence says who asked for the stop, why it happened, how long it
 * took and whether the exit of the process was confirmed. An exit that is
 * not confirmed blocks the new sessions: a harness that did not go away may
 * still be working in the workspace of a session that is over.
 */
const M1_SESSION_EXIT_EVIDENCE = [
  "CREATE TABLE IF NOT EXISTS session_exit_evidence (",
  "  session_id TEXT PRIMARY KEY,",
  "  initiator TEXT NOT NULL,",
  "  reason TEXT NOT NULL,",
  "  mode TEXT NOT NULL,",
  "  duration_ms INTEGER NOT NULL,",
  "  process_tree_confirmed INTEGER NOT NULL,",
  "  confirmed_scope TEXT NOT NULL,",
  "  exit_code INTEGER,",
  "  signal TEXT,",
  "  recorded_at TEXT NOT NULL,",
  "  acknowledged INTEGER NOT NULL DEFAULT 0",
  ")",
].join('\n');

/**
 * The M1-7 step: the reminders of the hub get a record of their own.
 *
 * A reminder is not a table of its own before: it was read out of the event
 * stream every time. The table here answers a different question - which
 * reminders were already raised, so the same event is never raised twice -
 * and it holds the facts of the reminder as it was raised, so the list of
 * what was raised survives a restart of the hub.
 *
 * The settings table holds one name and one value per row. The switch that
 * turns the reminders off as a whole lives there, next to the hub's other
 * facts and not in the config file of the host: the person turns it off in
 * the interface, not by editing a file.
 */
const M1_NOTIFICATION_REMINDERS = [
  "CREATE TABLE IF NOT EXISTS hub_notifications (",
  "  key TEXT PRIMARY KEY,",
  "  kind TEXT NOT NULL,",
  "  session_id TEXT NOT NULL,",
  "  session_title TEXT NOT NULL DEFAULT '',",
  "  harness TEXT,",
  "  reason TEXT NOT NULL DEFAULT '',",
  "  occurred_at TEXT NOT NULL,",
  "  notified_at TEXT NOT NULL,",
  "  state TEXT NOT NULL DEFAULT 'notified'",
  ");",
  "CREATE TABLE IF NOT EXISTS hub_settings (",
  "  name TEXT PRIMARY KEY,",
  "  value TEXT NOT NULL",
  ");",
].join('\n');

export const HUB_MIGRATIONS: readonly HubMigration[] = [
  {
    version: 1,
    name: 'm0-session-tables',
    up(db) {
      db.exec(M0_SESSION_TABLES);
    },
  },
  {
    version: 2,
    name: 'm1-session-event-sequence',
    up(db) {
      db.exec(M1_SESSION_EVENT_SEQUENCE);
    },
  },
  {
    version: 3,
    name: 'm1-session-workspaces',
    up(db) {
      db.exec(M1_SESSION_WORKSPACES);
    },
  },
  {
    version: 4,
    name: 'm1-session-exit-evidence',
    up(db) {
      db.exec(M1_SESSION_EXIT_EVIDENCE);
    },
  },
  {
    version: 5,
    name: 'm1-notification-reminders',
    up(db) {
      db.exec(M1_NOTIFICATION_REMINDERS);
    },
  },
];

/** The highest applied schema version, or 0 when nothing was applied yet. */
export function hubSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as
    | { version: number | null }
    | undefined;
  return row?.version ?? 0;
}

/**
 * Applies every migration that is not applied yet, in order.
 *
 * The whole run happens in one transaction, so a failing migration leaves no
 * half-built schema behind: SQLite rolls the DDL back with the transaction.
 * Running the migrator again is a no-op.
 */
export function migrateHub(
  db: DatabaseSync,
  migrations: readonly HubMigration[] = HUB_MIGRATIONS,
): number {
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  ordered.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(
        'hub migrations must be numbered consecutively from 1, found ' + migration.version,
      );
    }
  });

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA_VERSION_TABLE);
    const current = hubSchemaVersion(db);
    for (const migration of ordered) {
      if (migration.version <= current) continue;
      migration.up(db);
      db.prepare('INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction was already gone; the original error is the real one.
    }
    throw error;
  }
  return hubSchemaVersion(db);
}
