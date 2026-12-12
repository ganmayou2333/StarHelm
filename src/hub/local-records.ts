/**
 * The records Claude Code keeps on the machine (#96).
 *
 * Claude Code writes one transcript per session under
 * `~/.claude/projects/<directory>/<session>.jsonl`. The file holds what
 * the agent did and what it cost, and it is the second source of the board:
 * the events of the hub say what the bridge reported, these files say what
 * Claude Code recorded itself.
 *
 * The two are not the same account and not the same session: the session id
 * of the transcript is the one of Claude Code, and its directory is the
 * working directory, not the session of the hub. The board therefore shows
 * them as two lines and never adds them together.
 *
 * The totals come from the own report of Claude Code when the transcript
 * has one: the `cost-state` record carries the usage per model and the
 * cost of the whole session. A transcript without that record is summed up
 * from its own request records, and every request is counted once - one
 * request of the API is written down as several blocks of one assistant
 * message, and adding them up would count a request several times.
 *
 * A number that cannot be read is `null` and not a zero.
 */

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { UsageCounts, UsagePoint } from './usage-quota.js';

/** How many transcripts are read at most. */
export const LOCAL_RECORD_FILE_LIMIT = 200;

/** The usage of one Claude Code session, as its own records report it. */
export interface LocalUsageEntry {
  /** The session id of Claude Code; not the id of a session of the hub. */
  readonly sessionId: string;
  /** The working directory the transcript was written for. */
  readonly cwd: string | null;
  /** When the session was last seen. */
  readonly lastActivityAt: string | null;
  readonly totals: UsageCounts;
  /**
   * Where the totals come from.
   *
   * - `claude-code-cost-state`: the own report of Claude Code;
   * - `request-records`: the request records of the transcript, summed up;
   * - `unknown`: the transcript holds nothing this hub can read.
   */
  readonly totalsBasis: 'claude-code-cost-state' | 'request-records' | 'unknown';
  /**
   * Whether the request records add up to what Claude Code reported.
   *
   * `null` when there is no own report to compare them with. A transcript
   * that was written by another version of Claude Code may count its
   * requests in another way, and the board says so instead of showing a
   * trend that does not belong to the totals.
   */
  readonly consistent: boolean | null;
  /** One point per request, oldest first. */
  readonly series: readonly UsagePoint[];
}

/** The records of the machine, as the board shows them. */
export interface LocalUsageReport {
  /** `ok` when the records could be read, `unavailable` when not. */
  readonly state: 'ok' | 'unavailable';
  /** Why there is nothing to show, when there is nothing. */
  readonly reason: string;
  /** The directory the records were read from. */
  readonly configDir: string;
  readonly sessions: readonly LocalUsageEntry[];
}

/** One request of the transcript: one answer of the API. */
interface RequestRecord {
  readonly at: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly cachedWriteTokens: number;
}

/** What one transcript holds. */
interface ParsedTranscript {
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly lastActivityAt: string | null;
  readonly requests: readonly RequestRecord[];
  /** The own report of Claude Code, when the transcript has one. */
  readonly reported: ReportedUsage | null;
}

/** The own report of Claude Code about a session. */
interface ReportedUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly cachedWriteTokens: number;
}

/** One parsed transcript, kept until the file changes. */
interface CacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly parsed: ParsedTranscript | null;
}

/** The transcripts that were read already. */
const cache = new Map<string, CacheEntry>();

/**
 * The directory Claude Code keeps its records in.
 *
 * The environment decides it: `CLAUDE_CONFIG_DIR` names another one, and
 * the home directory of the machine is the default.
 */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CLAUDE_CONFIG_DIR;
  if (typeof configured === 'string' && configured.trim() !== '') {
    return path.resolve(configured.trim());
  }
  return path.join(homedir(), '.claude');
}

/**
 * The records of the machine.
 *
 * The transcripts are read once and kept until the file changes, so a board
 * that is opened again does not read the same megabytes twice.
 */
export function readLocalUsage(options: { configDir?: string | undefined } = {}): LocalUsageReport {
  const configDir = options.configDir ?? claudeConfigDir();
  const projectsDir = path.join(configDir, 'projects');
  let entries: string[];
  try {
    entries = readdirSync(projectsDir);
  } catch (error) {
    return {
      state: 'unavailable',
      reason:
        '本机没有可读的 Claude Code 记录（' +
        projectsDir +
        '：' +
        messageOf(error) +
        '）。',
      configDir,
      sessions: [],
    };
  }

  const sessions: LocalUsageEntry[] = [];
  let read = 0;
  for (const project of entries) {
    const projectDir = path.join(projectsDir, project);
    let files: string[];
    try {
      files = readdirSync(projectDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      if (read >= LOCAL_RECORD_FILE_LIMIT) break;
      const filePath = path.join(projectDir, file);
      const parsed = readTranscript(filePath);
      if (parsed === null) continue;
      read += 1;
      sessions.push(entryOf(parsed));
    }
  }

  sessions.sort((left, right) => (right.lastActivityAt ?? '').localeCompare(left.lastActivityAt ?? ''));
  return {
    state: 'ok',
    reason: '',
    configDir,
    sessions,
  };
}

/**
 * Reads one transcript.
 *
 * A file that did not change is not read again; a file that cannot be read
 * is skipped, so one broken transcript does not take the whole line down.
 */
function readTranscript(filePath: string): ParsedTranscript | null {
  let mtimeMs = 0;
  let size = 0;
  try {
    const stat = statSync(filePath);
    mtimeMs = stat.mtimeMs;
    size = stat.size;
  } catch {
    return null;
  }
  const cached = cache.get(filePath);
  if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.parsed;
  }
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const parsed = parseTranscript(text, filePath);
  cache.set(filePath, { mtimeMs, size, parsed });
  return parsed;
}

/** Reads the records of one transcript. */
function parseTranscript(text: string, filePath: string): ParsedTranscript | null {
  let sessionId = path.basename(filePath, '.jsonl');
  let cwd: string | null = null;
  let lastActivityAt: string | null = null;
  let reported: ReportedUsage | null = null;
  const requests = new Map<string, RequestRecord>();

  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const body = asRecord(record);
    if (typeof body.sessionId === 'string' && body.sessionId !== '') sessionId = body.sessionId;
    if (typeof body.cwd === 'string' && body.cwd !== '') cwd = body.cwd;
    const timestamp = typeof body.timestamp === 'string' ? body.timestamp : null;
    if (timestamp !== null) lastActivityAt = timestamp;

    if (body.type === 'assistant') {
      const usage = asRecord(asRecord(body.message).usage);
      if (Object.keys(usage).length === 0) continue;
      const inputTokens = numberOf(usage.input_tokens);
      const outputTokens = numberOf(usage.output_tokens);
      const cachedReadTokens = numberOf(usage.cache_read_input_tokens);
      const cachedWriteTokens = numberOf(usage.cache_creation_input_tokens);
      if (
        inputTokens === null &&
        outputTokens === null &&
        cachedReadTokens === null &&
        cachedWriteTokens === null
      ) {
        continue;
      }
      // One request of the API is written down as several blocks of one
      // assistant message. The reference of the request is what says that
      // they are one request.
      const key =
        typeof body.requestRef === 'string' && body.requestRef !== ''
          ? body.requestRef
          : typeof body.uuid === 'string'
            ? 'uuid:' + body.uuid
            : 'line:' + String(requests.size);
      if (!requests.has(key)) {
        requests.set(key, {
          at: timestamp,
          inputTokens: inputTokens ?? 0,
          outputTokens: outputTokens ?? 0,
          cachedReadTokens: cachedReadTokens ?? 0,
          cachedWriteTokens: cachedWriteTokens ?? 0,
        });
      }
      continue;
    }

    if (body.type === 'cost-state') {
      reported = reportedUsageOf(body);
    }
  }

  if (requests.size === 0 && reported === null) return null;

  const points = [...requests.values()].sort((left, right) =>
    (left.at ?? '').localeCompare(right.at ?? ''),
  );
  return {
    sessionId,
    cwd,
    lastActivityAt,
    requests: points,
    reported,
  };
}

/**
 * The own report of Claude Code about a session.
 *
 * The record carries the usage per model; the session is the sum of its
 * models.
 */
function reportedUsageOf(body: Record<string, unknown>): ReportedUsage | null {
  const modelUsage = asRecord(body.modelUsage);
  const models = Object.values(modelUsage);
  if (models.length === 0) return null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  for (const model of models) {
    const entry = asRecord(model);
    inputTokens += numberOf(entry.inputTokens) ?? 0;
    outputTokens += numberOf(entry.outputTokens) ?? 0;
    cachedReadTokens += numberOf(entry.cacheReadInputTokens) ?? 0;
    cachedWriteTokens += numberOf(entry.cacheCreationInputTokens) ?? 0;
  }
  return { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens };
}

/** The entry of the board for one transcript. */
function entryOf(parsed: ParsedTranscript): LocalUsageEntry {
  const summed = parsed.requests.reduce(
    (total, request) => ({
      inputTokens: total.inputTokens + request.inputTokens,
      outputTokens: total.outputTokens + request.outputTokens,
      cachedReadTokens: total.cachedReadTokens + request.cachedReadTokens,
      cachedWriteTokens: total.cachedWriteTokens + request.cachedWriteTokens,
    }),
    { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 },
  );

  const reported = parsed.reported;
  const totals: UsageCounts =
    reported !== null
      ? {
          inputTokens: reported.inputTokens,
          outputTokens: reported.outputTokens,
          cachedReadTokens: reported.cachedReadTokens,
          cachedWriteTokens: reported.cachedWriteTokens,
          totalTokens:
            reported.inputTokens +
            reported.outputTokens +
            reported.cachedReadTokens +
            reported.cachedWriteTokens,
          reported: 1,
          counted: parsed.requests.length,
        }
      : parsed.requests.length > 0
        ? {
            inputTokens: summed.inputTokens,
            outputTokens: summed.outputTokens,
            cachedReadTokens: summed.cachedReadTokens,
            cachedWriteTokens: summed.cachedWriteTokens,
            totalTokens:
              summed.inputTokens +
              summed.outputTokens +
              summed.cachedReadTokens +
              summed.cachedWriteTokens,
            reported: parsed.requests.length,
            counted: parsed.requests.length,
          }
        : {
            inputTokens: null,
            outputTokens: null,
            cachedReadTokens: null,
            cachedWriteTokens: null,
            totalTokens: null,
            reported: 0,
            counted: 0,
          };

  const consistent =
    reported === null
      ? null
      : reported.inputTokens === summed.inputTokens &&
        reported.outputTokens === summed.outputTokens &&
        reported.cachedReadTokens === summed.cachedReadTokens &&
        reported.cachedWriteTokens === summed.cachedWriteTokens;

  const series: UsagePoint[] = parsed.requests.map((request) => ({
    at: request.at ?? '',
    inputTokens: request.inputTokens,
    outputTokens: request.outputTokens,
    cachedReadTokens: request.cachedReadTokens,
    cachedWriteTokens: request.cachedWriteTokens,
    totalTokens:
      request.inputTokens +
      request.outputTokens +
      request.cachedReadTokens +
      request.cachedWriteTokens,
  }));

  return {
    sessionId: parsed.sessionId,
    cwd: parsed.cwd,
    lastActivityAt: parsed.lastActivityAt,
    totals,
    totalsBasis:
      reported !== null
        ? 'claude-code-cost-state'
        : parsed.requests.length > 0
          ? 'request-records'
          : 'unknown',
    consistent,
    series,
  };
}

/**
 * Whether two paths name the same directory.
 *
 * Windows writes the same directory in more than one way - a short name of
 * the user and the long one, for instance - so the paths are compared after
 * they were resolved.
 */
export function samePath(left: string, right: string): boolean {
  if (normalized(left) === normalized(right)) return true;
  try {
    const resolvedLeft = normalized(realPath(left));
    const resolvedRight = normalized(realPath(right));
    if (resolvedLeft === resolvedRight) return true;
  } catch {
    // A path that does not exist cannot be resolved; the comparison above
    // already had its word.
  }
  return false;
}

/** A path as it is compared. */
function normalized(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** The real path of a path, with the short names written out. */
function realPath(value: string): string {
  return realpathSync.native(value);
}

/** A number, when the value is one. */
function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A value as an object. */
function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/** The message of a failure, in the words of the machine. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
