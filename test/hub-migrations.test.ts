import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/db.js';
import { HUB_MIGRATIONS, HUB_SCHEMA_VERSION, hubSchemaVersion, migrateHub } from '../src/hub/index.js';
import type { HubMigration } from '../src/hub/index.js';
import { runCleanup } from './helpers.js';

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'starhelm-hub-migrations-'));
}

function tableNames(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as Array<{
    name: string;
  }>;
  return rows.map((row) => row.name);
}

test('an empty database gets every hub table on first start', (t) => {
  const dir = tempDir();
  const db = new DatabaseSync(path.join(dir, 'hub.db'));
  t.after(() =>
    runCleanup([
      () => db.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );

  assert.equal(migrateHub(db), HUB_SCHEMA_VERSION);
  const tables = tableNames(db);
  for (const expected of ['schema_version', 'sessions', 'session_events', 'profiles', 'provider_snapshots']) {
    assert.ok(tables.includes(expected), expected + ' is created');
  }
  assert.equal(hubSchemaVersion(db), HUB_SCHEMA_VERSION);
});

test('running the migrator again changes nothing', (t) => {
  const dir = tempDir();
  const db = new DatabaseSync(path.join(dir, 'hub.db'));
  t.after(() =>
    runCleanup([
      () => db.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );

  migrateHub(db);
  const applied = db.prepare('SELECT version, name FROM schema_version ORDER BY version').all();
  assert.equal(migrateHub(db), HUB_SCHEMA_VERSION, 'the second run is a no-op');
  assert.deepEqual(
    db.prepare('SELECT version, name FROM schema_version ORDER BY version').all(),
    applied,
    'no migration is applied twice',
  );
});

test('an old v0.1 database is upgraded by adding tables only', (t) => {
  const dir = tempDir();
  const dbPath = path.join(dir, 'instance.db');

  const legacy = new Store(dbPath);
  legacy.insertTask({
    id: 'task-1',
    repo_path: '/repo',
    base_sha: 'abc',
    branch: 'starhelm/task-1',
    worktree_path: '/wt',
    artifacts_dir: '/artifacts',
    status: 'verifying',
    goal: 'legacy task',
    plan_hash: null,
    plan_json: null,
    approval_json: null,
    rejection_json: null,
    executor_json: null,
    acceptance_json: null,
    failure_code: null,
    failure_reason: null,
    outcome: null,
    attempt: 1,
    created_at: '2026-12-06T00:00:00.000Z',
    updated_at: '2026-12-06T00:00:00.000Z',
    started_at: null,
    finished_at: null,
    cleanup_json: null,
  });
  legacy.close();

  const db = new DatabaseSync(dbPath);
  t.after(() =>
    runCleanup([
      () => db.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );
  const before = tableNames(db);
  assert.equal(migrateHub(db), HUB_SCHEMA_VERSION);

  const after = tableNames(db);
  assert.deepEqual(
    before.filter((name) => !after.includes(name)),
    [],
    'every v0.1 table survives the upgrade',
  );
  assert.equal(
    db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version')?.value,
    '2',
    'the v0.1 meta key is untouched by the hub schema table',
  );
});

test('a failing migration leaves no half-built schema behind', (t) => {
  const dir = tempDir();
  const db = new DatabaseSync(path.join(dir, 'hub.db'));
  t.after(() =>
    runCleanup([
      () => db.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );

  const failing: HubMigration[] = [
    { version: 1, name: 'first', up(db) { db.exec('CREATE TABLE first_table (id TEXT);'); } },
    { version: 2, name: 'boom', up() { throw new Error('migration exploded'); } },
  ];
  assert.throws(() => migrateHub(db, failing), /migration exploded/);

  const tables = tableNames(db);
  assert.equal(tables.includes('first_table'), false, 'the first step is rolled back too');
  assert.equal(tables.includes('schema_version'), false, 'no schema version table is left behind');
  assert.equal(migrateHub(db, HUB_MIGRATIONS), HUB_SCHEMA_VERSION, 'the database is usable again');
});

test('the session event table reserves a place for the retention policy', (t) => {
  const dir = tempDir();
  const db = new DatabaseSync(path.join(dir, 'hub.db'));
  t.after(() =>
    runCleanup([
      () => db.close(),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    ]),
  );
  migrateHub(db);

  const columns = (db.prepare('PRAGMA table_info(session_events)').all() as unknown as Array<{
    name: string;
  }>).map((column) => column.name);
  assert.deepEqual(columns.sort(), ['created_at', 'expires_at', 'kind', 'payload', 'seq', 'session_id']);
});
