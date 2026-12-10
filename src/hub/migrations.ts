import type { DatabaseSync } from 'node:sqlite';

/** One ordered schema step. The version numbers must be consecutive from 1. */
export interface HubMigration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

export const HUB_SCHEMA_VERSION = 1;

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

export const HUB_MIGRATIONS: readonly HubMigration[] = [
  {
    version: 1,
    name: 'm0-session-tables',
    up(db) {
      db.exec(M0_SESSION_TABLES);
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
