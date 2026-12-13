import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CheckConfig } from './config.js';
import type { TaskStatus } from './state.js';

export const ACTIVE_STATUSES: readonly TaskStatus[] = [
  'preparing',
  'awaiting_approval',
  'approved',
  'running',
  'checking',
  'verifying',
];

export interface TaskRow {
  id: string;
  repo_path: string;
  base_sha: string;
  branch: string;
  worktree_path: string;
  artifacts_dir: string;
  status: TaskStatus;
  goal: string;
  plan_hash: string | null;
  plan_json: string | null;
  approval_json: string | null;
  rejection_json: string | null;
  executor_json: string | null;
  acceptance_json: string | null;
  failure_code: string | null;
  failure_reason: string | null;
  outcome: string | null;
  attempt: number;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  cleanup_json: string | null;
}

export interface CheckRow extends CheckConfig {
  task_id: string;
  ordinal: number;
}

export type CheckRunStatus = 'running' | 'passed' | 'failed' | 'timed_out' | 'error' | 'cancelled';

export interface CheckRunRow {
  id: string;
  task_id: string;
  check_id: string;
  attempt: number;
  status: CheckRunStatus;
  exit_code: number | null;
  timed_out: number;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  log_path: string | null;
  log_sha256: string | null;
  error: string | null;
}

export interface ArtifactRow {
  id: number;
  task_id: string;
  kind: string;
  path: string;
  sha256: string | null;
  bytes: number | null;
  created_at: string;
}

export interface ProcessRow {
  id: number;
  task_id: string;
  pid: number;
  role: string;
  command_json: string | null;
  completion_id: string | null;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
}

export interface EvidenceRow {
  task_id: string;
  stage: string;
  diff_sha256: string | null;
  files_json: string | null;
  captured_at: string;
  clean: number;
}

export interface EventRow {
  seq: number;
  task_id: string | null;
  at: string;
  type: string;
  payload_json: string | null;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  repo_path TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  branch TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  artifacts_dir TEXT NOT NULL,
  status TEXT NOT NULL,
  goal TEXT NOT NULL,
  plan_hash TEXT,
  plan_json TEXT,
  approval_json TEXT,
  rejection_json TEXT,
  executor_json TEXT,
  acceptance_json TEXT,
  failure_code TEXT,
  failure_reason TEXT,
  outcome TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  cleanup_json TEXT
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, seq);

CREATE TABLE IF NOT EXISTS checks (
  task_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  check_id TEXT NOT NULL,
  title TEXT NOT NULL,
  command TEXT NOT NULL,
  args_json TEXT NOT NULL,
  cwd TEXT NOT NULL,
  required INTEGER NOT NULL,
  timeout_ms INTEGER NOT NULL,
  PRIMARY KEY (task_id, check_id)
);

CREATE TABLE IF NOT EXISTS check_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER,
  timed_out INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  log_path TEXT,
  log_sha256 TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_check_runs_task ON check_runs(task_id, attempt);

CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT,
  bytes INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id);

CREATE TABLE IF NOT EXISTS processes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  role TEXT NOT NULL,
  command_json TEXT,
  completion_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER
);
CREATE INDEX IF NOT EXISTS idx_processes_open ON processes(task_id, ended_at);

CREATE TABLE IF NOT EXISTS evidence (
  task_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  diff_sha256 TEXT,
  files_json TEXT,
  captured_at TEXT NOT NULL,
  clean INTEGER NOT NULL,
  PRIMARY KEY (task_id, stage)
);
`;

const TASK_COLUMNS = [
  'repo_path',
  'base_sha',
  'branch',
  'worktree_path',
  'artifacts_dir',
  'status',
  'goal',
  'plan_hash',
  'plan_json',
  'approval_json',
  'rejection_json',
  'executor_json',
  'acceptance_json',
  'failure_code',
  'failure_reason',
  'outcome',
  'attempt',
  'updated_at',
  'started_at',
  'finished_at',
  'cleanup_json',
] as const satisfies readonly (keyof TaskRow)[];

export class Store {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
    // Upgrade existing instances under the same SQLite write lock used for the schema change.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns = this.db.prepare('PRAGMA table_info(processes)').all();
      if (!columns.some((column) => column.name === 'completion_id')) {
        this.db.exec('ALTER TABLE processes ADD COLUMN completion_id TEXT');
      }
      this.setMeta('schema_version', '2');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Runs a write transaction: the reads and the writes inside it are one step.
   *
   * The transaction takes the write lock right away, so two callers that read
   * the same row and write it back cannot both believe they were first. This
   * matters when the hub and the core write the same task: the second one sees
   * the state the first one left behind.
   */
  withWrite<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The transaction was already gone; the original error is the real one.
      }
      throw error;
    }
  }

  // ---- meta -------------------------------------------------------------

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  }

  // ---- tasks ------------------------------------------------------------

  insertTask(row: TaskRow): void {
    this.db
      .prepare(
        `INSERT INTO tasks (id, repo_path, base_sha, branch, worktree_path, artifacts_dir, status, goal,
           plan_hash, plan_json, approval_json, rejection_json, executor_json, acceptance_json,
           failure_code, failure_reason, outcome, attempt, created_at, updated_at, started_at,
           finished_at, cleanup_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.repo_path,
        row.base_sha,
        row.branch,
        row.worktree_path,
        row.artifacts_dir,
        row.status,
        row.goal,
        row.plan_hash,
        row.plan_json,
        row.approval_json,
        row.rejection_json,
        row.executor_json,
        row.acceptance_json,
        row.failure_code,
        row.failure_reason,
        row.outcome,
        row.attempt,
        row.created_at,
        row.updated_at,
        row.started_at,
        row.finished_at,
        row.cleanup_json,
      );
  }

  getTask(id: string): TaskRow | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row ?? null;
  }

  listTasks(limit = 100, offset = 0): TaskRow[] {
    return this.db
      .prepare('SELECT * FROM tasks ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as unknown as TaskRow[];
  }

  listTasksByStatuses(statuses: readonly string[]): TaskRow[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => '?').join(', ');
    return this.db
      .prepare(`SELECT * FROM tasks WHERE status IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...statuses) as unknown as TaskRow[];
  }

  updateTask(id: string, patch: Partial<Record<(typeof TASK_COLUMNS)[number], string | number | null>>): void {
    const keys = Object.keys(patch).filter((key): key is (typeof TASK_COLUMNS)[number] =>
      (TASK_COLUMNS as readonly string[]).includes(key),
    );
    if (keys.length === 0) return;
    const assignments = keys.map((key) => `${key} = ?`).join(', ');
    const values = keys.map((key) => patch[key] as string | number | null);
    this.db.prepare(`UPDATE tasks SET ${assignments} WHERE id = ?`).run(...values, id);
  }

  // ---- checks snapshot --------------------------------------------------

  replaceChecks(taskId: string, checks: readonly CheckConfig[]): void {
    this.db.prepare('DELETE FROM checks WHERE task_id = ?').run(taskId);
    const insert = this.db.prepare(
      `INSERT INTO checks (task_id, ordinal, check_id, title, command, args_json, cwd, required, timeout_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    checks.forEach((check, index) => {
      insert.run(
        taskId,
        index,
        check.id,
        check.title,
        check.command,
        JSON.stringify(check.args),
        check.cwd,
        check.required ? 1 : 0,
        check.timeoutMs,
      );
    });
  }

  listChecks(taskId: string): CheckRow[] {
    const rows = this.db
      .prepare('SELECT * FROM checks WHERE task_id = ? ORDER BY ordinal ASC')
      .all(taskId) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      task_id: String(row.task_id),
      ordinal: Number(row.ordinal),
      id: String(row.check_id),
      title: String(row.title),
      command: String(row.command),
      args: JSON.parse(String(row.args_json)) as string[],
      cwd: String(row.cwd),
      required: Number(row.required) === 1,
      timeoutMs: Number(row.timeout_ms),
    }));
  }

  // ---- check runs -------------------------------------------------------

  insertCheckRun(row: CheckRunRow): void {
    this.db
      .prepare(
        `INSERT INTO check_runs (id, task_id, check_id, attempt, status, exit_code, timed_out, started_at,
           finished_at, duration_ms, log_path, log_sha256, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.task_id,
        row.check_id,
        row.attempt,
        row.status,
        row.exit_code,
        row.timed_out,
        row.started_at,
        row.finished_at,
        row.duration_ms,
        row.log_path,
        row.log_sha256,
        row.error,
      );
  }

  updateCheckRun(
    id: string,
    patch: Partial<Pick<CheckRunRow, 'status' | 'exit_code' | 'timed_out' | 'finished_at' | 'duration_ms' | 'log_path' | 'log_sha256' | 'error'>>,
  ): void {
    const allowed = ['status', 'exit_code', 'timed_out', 'finished_at', 'duration_ms', 'log_path', 'log_sha256', 'error'] as const;
    const keys = Object.keys(patch).filter((key): key is (typeof allowed)[number] =>
      (allowed as readonly string[]).includes(key),
    );
    if (keys.length === 0) return;
    const assignments = keys.map((key) => `${key} = ?`).join(', ');
    const values = keys.map((key) => patch[key] as string | number | null);
    this.db.prepare(`UPDATE check_runs SET ${assignments} WHERE id = ?`).run(...values, id);
  }

  listCheckRuns(taskId: string, attempt?: number): CheckRunRow[] {
    const rows =
      attempt === undefined
        ? (this.db
            .prepare('SELECT * FROM check_runs WHERE task_id = ? ORDER BY rowid ASC')
            .all(taskId) as unknown as Array<Record<string, unknown>>)
        : (this.db
            .prepare('SELECT * FROM check_runs WHERE task_id = ? AND attempt = ? ORDER BY rowid ASC')
            .all(taskId, attempt) as unknown as Array<Record<string, unknown>>);
    return rows.map(mapCheckRun);
  }

  // ---- artifacts --------------------------------------------------------

  addArtifact(row: Omit<ArtifactRow, 'id'>): void {
    this.db
      .prepare('INSERT INTO artifacts (task_id, kind, path, sha256, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(row.task_id, row.kind, row.path, row.sha256, row.bytes, row.created_at);
  }

  listArtifacts(taskId: string): ArtifactRow[] {
    return this.db
      .prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY id ASC')
      .all(taskId) as unknown as ArtifactRow[];
  }

  // ---- processes --------------------------------------------------------

  addProcess(taskId: string, pid: number, role: string, command: unknown, at: string, completionId: string | null): number {
    const result = this.db
      .prepare('INSERT INTO processes (task_id, pid, role, command_json, started_at, completion_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(taskId, pid, role, command === undefined ? null : JSON.stringify(command), at, completionId);
    return Number(result.lastInsertRowid);
  }

  endProcess(id: number, at: string, exitCode: number | null): void {
    this.db.prepare('UPDATE processes SET ended_at = ?, exit_code = ? WHERE id = ?').run(at, exitCode, id);
  }

  getOpenProcess(id: number): ProcessRow | undefined {
    return this.db.prepare('SELECT * FROM processes WHERE id = ? AND ended_at IS NULL').get(id) as unknown as ProcessRow | undefined;
  }

  listOpenProcesses(taskId?: string): ProcessRow[] {
    const rows =
      taskId === undefined
        ? (this.db.prepare('SELECT * FROM processes WHERE ended_at IS NULL ORDER BY id ASC').all() as unknown as ProcessRow[])
        : (this.db
            .prepare('SELECT * FROM processes WHERE task_id = ? AND ended_at IS NULL ORDER BY id ASC')
            .all(taskId) as unknown as ProcessRow[]);
    return rows;
  }

  // ---- evidence ---------------------------------------------------------

  upsertEvidence(row: EvidenceRow): void {
    this.db
      .prepare(
        `INSERT INTO evidence (task_id, stage, diff_sha256, files_json, captured_at, clean)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id, stage) DO UPDATE SET
           diff_sha256 = excluded.diff_sha256,
           files_json = excluded.files_json,
           captured_at = excluded.captured_at,
           clean = excluded.clean`,
      )
      .run(row.task_id, row.stage, row.diff_sha256, row.files_json, row.captured_at, row.clean);
  }

  getEvidence(taskId: string, stage: string): EvidenceRow | null {
    const row = this.db
      .prepare('SELECT * FROM evidence WHERE task_id = ? AND stage = ?')
      .get(taskId, stage) as EvidenceRow | undefined;
    return row ?? null;
  }

  listEvidence(taskId: string): EvidenceRow[] {
    return this.db
      .prepare('SELECT * FROM evidence WHERE task_id = ? ORDER BY stage ASC')
      .all(taskId) as unknown as EvidenceRow[];
  }

  // ---- events -----------------------------------------------------------

  appendEvent(taskId: string | null, type: string, payload: unknown, at: string): void {
    // Column order matters: (task_id, at, type, payload_json). The previous
    // binding shifted `type` into the timestamp column, so every persisted
    // event carried a timestamp where its type belonged.
    this.db
      .prepare('INSERT INTO events (task_id, at, type, payload_json) VALUES (?, ?, ?, ?)')
      .run(taskId, at, type, payload === undefined ? null : JSON.stringify(payload));
  }

  listEvents(taskId: string | null, limit = 500): EventRow[] {
    const rows =
      taskId === null
        ? (this.db.prepare('SELECT * FROM events ORDER BY seq ASC LIMIT ?').all(limit) as unknown as EventRow[])
        : (this.db
            .prepare('SELECT * FROM events WHERE task_id = ? ORDER BY seq ASC LIMIT ?')
            .all(taskId, limit) as unknown as EventRow[]);
    return rows;
  }
}

function mapCheckRun(row: Record<string, unknown>): CheckRunRow {
  return {
    id: String(row.id),
    task_id: String(row.task_id),
    check_id: String(row.check_id),
    attempt: Number(row.attempt),
    status: String(row.status) as CheckRunStatus,
    exit_code: row.exit_code === null ? null : Number(row.exit_code),
    timed_out: Number(row.timed_out),
    started_at: String(row.started_at),
    finished_at: row.finished_at === null ? null : String(row.finished_at),
    duration_ms: row.duration_ms === null ? null : Number(row.duration_ms),
    log_path: row.log_path === null ? null : String(row.log_path),
    log_sha256: row.log_sha256 === null ? null : String(row.log_sha256),
    error: row.error === null ? null : String(row.error),
  };
}
