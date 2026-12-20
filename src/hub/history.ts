/**
 * Read-only history sources for conversation curation (#120).
 *
 * Two local sources are exposed for the repository the user is working in:
 *
 * - the sessions of the hub and their replayed event streams;
 * - the Claude Code transcripts Claude Code keeps under
 *   `~/.claude/projects/<project>/<session>.jsonl`.
 *
 * The reader is read-only: it never writes a record, starts a session or
 * sends anything to a model. A listing only hands out metadata and the state
 * of each conversation; the message bodies are read only for the one
 * conversation the user selects (GET /api/history/<source>/<id>), and even
 * then they are read into the response only, never persisted.
 *
 * Repository ownership is verified with Git itself: the repository identity
 * is the canonical common git directory, so a linked worktree and its main
 * repository share one identity. Windows paths are compared after case and
 * separator normalisation and after resolving short names. A record whose
 * repository cannot be verified is listed as unavailable instead of being
 * attributed to the current repository; a record belonging to another
 * repository is excluded and only counted.
 */

import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { canonicalPath } from '../git.js';
import { LOCAL_RECORD_FILE_LIMIT, claudeConfigDir, samePath } from './local-records.js';
import type { HubEventRow, HubSessionRow, HubStore } from './store.js';

/** The two history sources this card reads. */
export const HISTORY_SOURCES = ['hub', 'claude-code'] as const;

/** One of the history sources. */
export type HistorySource = (typeof HISTORY_SOURCES)[number];

/**
 * The state of one conversation.
 *
 * `ok` and `partial` are readable; `partial` says that some lines or event
 * payloads could not be read and were skipped. The other states are
 * unavailable and carry a reason: `missing` (not found in this repository
 * context), `corrupt` (nothing readable), `unsupported` (readable records
 * but no supported conversation messages), `limit-exceeded` (a read bound
 * was hit) and `repo-unverified` (the repository cannot be verified).
 */
export type HistoryStatus =
  | 'ok'
  | 'partial'
  | 'missing'
  | 'corrupt'
  | 'unsupported'
  | 'limit-exceeded'
  | 'repo-unverified';

/** The read bounds of the history reader. */
export interface HistoryLimits {
  /** The number of transcript files inspected at most. */
  readonly maxTranscripts: number;
  /** The size of one transcript read at most, in bytes. */
  readonly maxFileBytes: number;
  /** The length of one transcript line read at most, in characters. */
  readonly maxLineChars: number;
  /** The number of supported messages kept at most. */
  readonly maxMessages: number;
  /** The number of hub events inspected at most. */
  readonly maxEvents: number;
  /** The prefix read at most when a file is too large to parse. */
  readonly maxMetadataBytes: number;
  /** The time a git identity query may take. */
  readonly gitTimeoutMs: number;
}

/** The default bounds of the history reader. */
export const HISTORY_LIMITS: HistoryLimits = {
  maxTranscripts: LOCAL_RECORD_FILE_LIMIT,
  maxFileBytes: 16 * 1024 * 1024,
  maxLineChars: 256 * 1024,
  maxMessages: 500,
  maxEvents: 5000,
  maxMetadataBytes: 64 * 1024,
  gitTimeoutMs: 5000,
};

/** The resolved repository context of a history request. */
export interface HistoryRepoContext {
  /** The repository path the client named, when it named one. */
  readonly requested: string | null;
  /** The canonical root of the repository, when it was verified. */
  readonly resolved: string | null;
  readonly state: 'ok' | 'unavailable';
  readonly reason: string;
}

/** The repository ownership of one conversation. */
export interface HistoryRepositoryLink {
  readonly state: 'verified' | 'unverified';
  /** The canonical root of the main repository, when verified. */
  readonly path: string | null;
  readonly reason: string;
}

/** A locatable reference to one message. */
export interface HistoryRef {
  readonly source: HistorySource;
  /** The stable id of the conversation within its source. */
  readonly conversationId: string;
  /** The stable id of the message within the conversation. */
  readonly messageId: string;
}

/** Where a message sits in its source record. */
export type HistoryLocator =
  | { readonly kind: 'hub-event'; readonly seq: number; readonly endSeq: number }
  | { readonly kind: 'claude-line'; readonly line: number; readonly uuid: string | null };

/** One message of a conversation. */
export interface HistoryMessage {
  readonly ref: HistoryRef;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly createdAt: string | null;
  readonly locator: HistoryLocator;
}

/** One conversation as the list hands it out (metadata only). */
export interface HistoryConversation {
  readonly source: HistorySource;
  readonly conversationId: string;
  readonly title: string;
  readonly repository: HistoryRepositoryLink;
  readonly workspacePath: string | null;
  readonly updatedAt: string | null;
  readonly status: HistoryStatus;
  readonly available: boolean;
  readonly note: string;
}

/** One source of the history report. */
export interface HistorySourceReport {
  readonly source: HistorySource;
  readonly state: 'ok' | 'unavailable';
  readonly reason: string;
  readonly conversations: readonly HistoryConversation[];
  readonly excluded: { readonly otherRepository: number };
  readonly truncated: boolean;
}

/** The whole history report of one repository context. */
export interface HistoryReport {
  readonly generatedAt: string;
  readonly repo: HistoryRepoContext;
  readonly hub: HistorySourceReport;
  readonly claudeCode: HistorySourceReport;
}

/** One selected conversation, with its messages. */
export interface HistoryConversationDetail {
  readonly source: HistorySource;
  readonly conversationId: string;
  readonly title: string;
  readonly repository: HistoryRepositoryLink;
  readonly workspacePath: string | null;
  readonly updatedAt: string | null;
  readonly status: HistoryStatus;
  readonly available: boolean;
  readonly note: string;
  readonly messages: readonly HistoryMessage[];
  readonly skippedLines: number;
  readonly truncated: boolean;
}

/** Where the sessions and the Claude Code records come from. */
export interface HistoryOptions {
  readonly store: HubStore;
  readonly repoPath?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly now?: (() => Date) | undefined;
  readonly limits?: Partial<HistoryLimits> | undefined;
}

interface GitRepositoryInfo {
  readonly commonDir: string;
  readonly root: string;
  readonly repoRoot: string;
  readonly identity: string;
}

type RepoMatch =
  | { readonly kind: 'same'; readonly link: HistoryRepositoryLink }
  | { readonly kind: 'other' }
  | { readonly kind: 'unverified'; readonly link: HistoryRepositoryLink };

interface InternalMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly createdAt: string | null;
  readonly seq: number;
  readonly endSeq: number;
  readonly chunk: boolean;
}

interface ParsedClaudeTranscript {
  readonly filePath: string;
  readonly conversationId: string;
  readonly cwd: string | null;
  readonly updatedAt: string | null;
  readonly status: HistoryStatus;
  readonly note: string;
  readonly messages: readonly HistoryMessage[];
  readonly skippedLines: number;
  readonly truncated: boolean;
  /** True when the transcript wrote no cwd and the repository is unknown. */
  readonly cwdMissing: boolean;
}

interface ClaudeEntry {
  readonly parsed: ParsedClaudeTranscript;
  readonly conversation: HistoryConversation;
}

function limitsOf(partial: Partial<HistoryLimits> | undefined): HistoryLimits {
  return { ...HISTORY_LIMITS, ...(partial ?? {}) };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function normalizePath(value: string): string {
  const slashed = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function sameIdentity(left: string, right: string): boolean {
  if (process.platform === 'win32') return samePath(left, right);
  return normalizePath(left) === normalizePath(right);
}

/**
 * Resolves the git repository of a directory.
 *
 * The common git directory is the identity: the main repository and every
 * linked worktree share it. A directory that is missing, not a work tree or
 * bare has no identity.
 */
function gitRepositoryOf(directory: string, timeoutMs: number): GitRepositoryInfo | null {
  if (!existsSync(directory)) return null;
  try {
    if (!statSync(directory).isDirectory()) return null;
  } catch {
    return null;
  }
  const result = spawnSync(
    'git',
    ['-C', directory, 'rev-parse', '--is-bare-repository', '--git-common-dir', '--show-toplevel'],
    { encoding: 'utf8', windowsHide: true, timeout: timeoutMs },
  );
  if (result.error || result.status !== 0) return null;
  const lines = (result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length < 3) return null;
  const [bare, commonRaw, toplevel] = lines;
  if (bare !== 'false' || toplevel === undefined || commonRaw === undefined) return null;
  const commonDir = canonicalPath(path.resolve(directory, commonRaw));
  const root = canonicalPath(toplevel);
  // The main repository root is the parent of the shared .git directory.
  const repoRoot = canonicalPath(path.dirname(commonDir));
  return {
    commonDir,
    root,
    repoRoot,
    identity: normalizePath(commonDir),
  };
}

/** Resolves the repository context the history request is scoped to. */
function resolveRepoContext(
  raw: string | undefined,
  limits: HistoryLimits,
): { context: HistoryRepoContext; info: GitRepositoryInfo | null } {
  const requested = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
  if (requested === null) {
    return {
      context: {
        requested: null,
        resolved: null,
        state: 'unavailable',
        reason: '未指定当前 Git 仓库路径；无法确定要列出哪个仓库的历史。',
      },
      info: null,
    };
  }
  const resolvedPath = path.resolve(requested);
  if (!existsSync(resolvedPath)) {
    return {
      context: {
        requested,
        resolved: null,
        state: 'unavailable',
        reason: '仓库路径不存在：' + resolvedPath,
      },
      info: null,
    };
  }
  const info = gitRepositoryOf(resolvedPath, limits.gitTimeoutMs);
  if (info === null) {
    return {
      context: {
        requested,
        resolved: null,
        state: 'unavailable',
        reason: '无法验证仓库上下文：该路径不是可读的 Git 工作树。',
      },
      info: null,
    };
  }
  return {
    context: {
      requested,
      resolved: info.repoRoot,
      state: 'ok',
      reason: '',
    },
    info,
  };
}

function classifyWorkspace(
  directory: string | null,
  target: GitRepositoryInfo,
  limits: HistoryLimits,
  cache: Map<string, GitRepositoryInfo | null>,
): RepoMatch {
  if (directory === null || directory.trim() === '') {
    return {
      kind: 'unverified',
      link: {
        state: 'unverified',
        path: null,
        reason: '记录没有保存工作区路径，无法验证仓库归属。',
      },
    };
  }
  const resolved = path.resolve(directory);
  let info: GitRepositoryInfo | null;
  if (cache.has(resolved)) {
    info = cache.get(resolved) ?? null;
  } else {
    info = gitRepositoryOf(resolved, limits.gitTimeoutMs);
    cache.set(resolved, info);
  }
  if (info === null) {
    return {
      kind: 'unverified',
      link: {
        state: 'unverified',
        path: null,
        reason: '无法验证仓库归属：工作区目录不存在或不是 Git 工作树（' + directory + '）。',
      },
    };
  }
  if (sameIdentity(info.identity, target.identity)) {
    return {
      kind: 'same',
      link: { state: 'verified', path: info.repoRoot, reason: '' },
    };
  }
  return { kind: 'other' };
}

function unavailableSource(source: HistorySource, reason: string): HistorySourceReport {
  return {
    source,
    state: 'unavailable',
    reason,
    conversations: [],
    excluded: { otherRepository: 0 },
    truncated: false,
  };
}

function readPrefix(filePath: string, maxBytes: number): string {
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return '';
  }
  try {
    const buffer = Buffer.alloc(Math.max(0, maxBytes));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('utf8');
  } catch {
    return '';
  } finally {
    closeSync(fd);
  }
}

/** Whether a Claude Code content array carries a tool result block. */
function claudeContentHasToolResult(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((block) => asRecord(block).type === 'tool_result');
}

/** Whether a user line is only a Claude Code local command wrapper. */
function claudeCommandWrapper(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith('<command-name>') || trimmed.startsWith('<local-command-');
}

/** The text of a Claude Code message content, joining its text blocks. */
function claudeContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    const body = asRecord(block);
    if (body.type === 'text' && typeof body.text === 'string' && body.text !== '') {
      parts.push(body.text);
    }
  }
  return parts.join('\n');
}

/** The text of an ACP/Hub update content, joining its text blocks. */
function hubContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const body = asRecord(block);
      if (body.type === 'text' && typeof body.text === 'string' && body.text !== '') {
        parts.push(body.text);
      }
    }
    return parts.join('\n');
  }
  const body = asRecord(content);
  return typeof body.text === 'string' ? body.text : '';
}

interface ClaudeLineMeta {
  sessionId: string | null;
  cwd: string | null;
  updatedAt: string | null;
}

/** Reads only the metadata prefix of a transcript; no message is kept. */
function readClaudeMetadataPrefix(text: string): ClaudeLineMeta {
  let sessionId: string | null = null;
  let cwd: string | null = null;
  let updatedAt: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const body = asRecord(parsed);
    if (typeof body.sessionId === 'string' && body.sessionId !== '') sessionId = body.sessionId;
    if (typeof body.cwd === 'string' && body.cwd !== '') cwd = body.cwd;
    if (typeof body.timestamp === 'string' && body.timestamp !== '') updatedAt = body.timestamp;
  }
  return { sessionId, cwd, updatedAt };
}

/**
 * Parses one Claude Code transcript for a conversation.
 *
 * Only top-level user and assistant text records of the main thread become
 * messages. Tool results, thinking blocks, summaries and system records are
 * not conversation text, and neither are compact summaries or meta records:
 * those are generated or internal lines, not the user's own words (see the
 * prompt classification in Agent HUD's Claude transcript rules at
 * jazzenchen/agent-hud-open bcfebddb5de08717397140d5b23eb6197af6bbac,
 * src/crates/agents/src/claude/transcript.rs, Apache-2.0). Every message
 * carries its source, conversation id and message id, and a line locator.
 * The file is read, never written.
 */
function parseClaudeTranscript(
  filePath: string,
  limits: HistoryLimits,
  includeMessages: boolean,
): ParsedClaudeTranscript {
  const fallbackId = path.basename(filePath, '.jsonl');
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(filePath);
  } catch {
    return {
      filePath,
      conversationId: fallbackId,
      cwd: null,
      updatedAt: null,
      status: 'missing',
      note: '记录文件不存在或无法读取。',
      messages: [],
      skippedLines: 0,
      truncated: false,
      cwdMissing: true,
    };
  }

  if (stat.size > limits.maxFileBytes) {
    const meta = readClaudeMetadataPrefix(readPrefix(filePath, limits.maxMetadataBytes));
    return {
      filePath,
      conversationId: meta.sessionId ?? fallbackId,
      cwd: meta.cwd,
      updatedAt: meta.updatedAt ?? new Date(stat.mtimeMs).toISOString(),
      status: 'limit-exceeded',
      note:
        '记录文件超过单文件读取上限（' +
        limits.maxFileBytes +
        ' 字节），未读取对话内容。',
      messages: [],
      skippedLines: 0,
      truncated: false,
      cwdMissing: meta.cwd === null,
    };
  }

  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      filePath,
      conversationId: fallbackId,
      cwd: null,
      updatedAt: null,
      status: code === 'ENOENT' ? 'missing' : 'corrupt',
      note: '记录文件无法读取：' + (error instanceof Error ? error.message : String(error)),
      messages: [],
      skippedLines: 0,
      truncated: false,
      cwdMissing: true,
    };
  }

  let sessionId: string | null = null;
  let cwd: string | null = null;
  let updatedAt: string | null = null;
  let badLines = 0;
  let validRecords = 0;
  let limitExceeded = false;
  let limitNote = '';
  let messageCount = 0;
  const rawMessages: Array<{
    role: 'user' | 'assistant';
    text: string;
    createdAt: string | null;
    line: number;
    uuid: string | null;
  }> = [];

  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const lineNumber = index + 1;
    if (line.trim() === '') continue;
    if (line.length > limits.maxLineChars) {
      limitExceeded = true;
      limitNote =
        '记录第 ' + lineNumber + ' 行超过单行读取上限（' + limits.maxLineChars + ' 字符），未返回对话内容。';
      break;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      badLines += 1;
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      badLines += 1;
      continue;
    }
    validRecords += 1;
    const body = parsed as Record<string, unknown>;
    if (typeof body.sessionId === 'string' && body.sessionId !== '') sessionId = body.sessionId;
    if (typeof body.cwd === 'string' && body.cwd !== '') cwd = body.cwd;
    if (typeof body.timestamp === 'string' && body.timestamp !== '') updatedAt = body.timestamp;

    if (body.type !== 'user' && body.type !== 'assistant') continue;
    if (body.isSidechain === true) continue;
    // Compact summaries and meta records are generated or internal lines.
    // Agent HUD admits meta lines only for injected peer or rewake text; in
    // this read-only history they are never the local user's own words.
    if (body.isCompactSummary === true || body.isMeta === true) continue;
    const message = asRecord(body.message);
    if (body.type === 'user') {
      if (claudeContentHasToolResult(message.content)) continue;
    }
    const messageText = claudeContentText(message.content);
    if (messageText.trim() === '') continue;
    if (body.type === 'user' && claudeCommandWrapper(messageText)) continue;
    const uuid = typeof body.uuid === 'string' && body.uuid !== '' ? body.uuid : null;
    messageCount += 1;
    if (messageCount > limits.maxMessages) {
      limitExceeded = true;
      limitNote =
        '记录超过单对话消息上限（' + limits.maxMessages + ' 条），未返回对话内容。';
      break;
    }
    // The list only validates the transcript and counts its messages; the
    // message bodies are built only when the conversation is selected.
    if (includeMessages) {
      rawMessages.push({
        role: body.type,
        text: messageText,
        createdAt: typeof body.timestamp === 'string' ? body.timestamp : null,
        line: lineNumber,
        uuid,
      });
    }
  }

  const conversationId = sessionId ?? fallbackId;
  let status: HistoryStatus;
  let note = '';
  if (limitExceeded) {
    status = 'limit-exceeded';
    note = limitNote;
  } else if (messageCount === 0) {
    if (badLines > 0) {
      status = 'corrupt';
      note = '记录损坏：' + badLines + ' 行无法解析，没有可读的对话消息。';
    } else if (validRecords > 0) {
      status = 'unsupported';
      note = '记录中没有支持的对话消息（只有系统或其他类型的记录）。';
    } else {
      status = 'corrupt';
      note = '记录为空或没有可解析的 JSON 记录。';
    }
  } else if (badLines > 0) {
    status = 'partial';
    note = '部分读取：跳过 ' + badLines + ' 行无法解析的记录。';
  } else {
    status = 'ok';
  }

  const messages =
    includeMessages && (status === 'ok' || status === 'partial')
      ? buildClaudeMessages(conversationId, rawMessages)
      : [];

  return {
    filePath,
    conversationId,
    cwd,
    updatedAt: updatedAt ?? new Date(stat.mtimeMs).toISOString(),
    status,
    note,
    messages,
    skippedLines: badLines,
    truncated: false,
    cwdMissing: cwd === null,
  };
}

/** Builds the readable messages of a Claude transcript, keeping the uuid when present. */
function buildClaudeMessages(
  conversationId: string,
  rawMessages: ReadonlyArray<{
    readonly role: 'user' | 'assistant';
    readonly text: string;
    readonly createdAt: string | null;
    readonly line: number;
    readonly uuid: string | null;
  }>,
): HistoryMessage[] {
  const seen = new Set<string>();
  const messages: HistoryMessage[] = [];
  for (const raw of rawMessages) {
    const messageId =
      raw.uuid !== null && !seen.has(raw.uuid) ? raw.uuid : 'line:' + raw.line;
    seen.add(messageId);
    messages.push({
      ref: { source: 'claude-code', conversationId, messageId },
      role: raw.role,
      text: raw.text,
      createdAt: raw.createdAt,
      locator: { kind: 'claude-line', line: raw.line, uuid: raw.uuid },
    });
  }
  return messages;
}

function claudeTitle(conversationId: string): string {
  const shortId = conversationId.length > 8 ? conversationId.slice(0, 8) : conversationId;
  return 'Claude Code 会话 ' + shortId;
}

function claudeAvailable(status: HistoryStatus): boolean {
  return status === 'ok' || status === 'partial';
}

interface ClaudeScan {
  readonly report: HistorySourceReport;
  readonly entries: readonly ClaudeEntry[];
}

function scanClaudeSource(
  options: HistoryOptions,
  limits: HistoryLimits,
  repoContext: HistoryRepoContext,
  target: GitRepositoryInfo | null,
  cache: Map<string, GitRepositoryInfo | null>,
): ClaudeScan {
  if (repoContext.state !== 'ok' || target === null) {
    return {
      report: unavailableSource('claude-code', repoContext.reason),
      entries: [],
    };
  }
  const configDir = options.claudeConfigDir ?? claudeConfigDir();
  const projectsDir = path.join(configDir, 'projects');
  let projectNames: string[];
  try {
    projectNames = readdirSync(projectsDir);
  } catch (error) {
    return {
      report: unavailableSource(
        'claude-code',
        '本机没有可读的 Claude Code 记录（' +
          projectsDir +
          '：' +
          (error instanceof Error ? error.message : String(error)) +
          '）。',
      ),
      entries: [],
    };
  }

  const candidates: Array<{ readonly filePath: string; readonly mtimeMs: number }> = [];
  for (const projectName of projectNames) {
    const projectDir = path.join(projectsDir, projectName);
    let fileNames: string[];
    try {
      fileNames = readdirSync(projectDir);
    } catch {
      continue;
    }
    for (const fileName of fileNames) {
      if (!fileName.endsWith('.jsonl')) continue;
      const filePath = path.join(projectDir, fileName);
      try {
        const stat = statSync(filePath);
        if (stat.isFile()) candidates.push({ filePath, mtimeMs: stat.mtimeMs });
      } catch {
        // A file that vanished between readdir and stat is simply not listed.
      }
    }
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const toScan = candidates.slice(0, limits.maxTranscripts);
  const truncated = candidates.length > toScan.length;
  const conversations: HistoryConversation[] = [];
  const entries: ClaudeEntry[] = [];
  let otherRepository = 0;

  for (const candidate of toScan) {
    const parsed = parseClaudeTranscript(candidate.filePath, limits, false);
    const match = classifyWorkspace(parsed.cwd, target, limits, cache);
    if (match.kind === 'other') {
      otherRepository += 1;
      continue;
    }
    let status: HistoryStatus;
    let note: string;
    let repository: HistoryRepositoryLink;
    if (match.kind === 'unverified') {
      status = 'repo-unverified';
      note = match.link.reason;
      if (parsed.status === 'limit-exceeded' || parsed.status === 'corrupt' || parsed.status === 'unsupported') {
        note = note + ' ' + parsed.note;
      }
      repository = match.link;
    } else {
      status = parsed.status;
      note = parsed.note;
      repository = match.link;
    }
    const conversation: HistoryConversation = {
      source: 'claude-code',
      conversationId: parsed.conversationId,
      title: claudeTitle(parsed.conversationId),
      repository,
      workspacePath: parsed.cwd,
      updatedAt: parsed.updatedAt,
      status,
      available: repository.state === 'verified' && claudeAvailable(status),
      note,
    };
    conversations.push(conversation);
    entries.push({ parsed, conversation });
  }

  conversations.sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? ''));
  return {
    report: {
      source: 'claude-code',
      state: 'ok',
      reason: truncated
        ? '记录文件超过扫描上限（' + limits.maxTranscripts + ' 个），只列出最近扫描的部分。'
        : '',
      conversations,
      excluded: { otherRepository },
      truncated,
    },
    entries,
  };
}

function hubTitle(session: HubSessionRow): string {
  return session.title.trim() === '' ? session.id : session.title;
}

function scanHubSource(
  options: HistoryOptions,
  limits: HistoryLimits,
  repoContext: HistoryRepoContext,
  target: GitRepositoryInfo | null,
  cache: Map<string, GitRepositoryInfo | null>,
): HistorySourceReport {
  if (repoContext.state !== 'ok' || target === null) {
    return unavailableSource('hub', repoContext.reason);
  }
  const allSessions = options.store.listSessions(201);
  const truncated = allSessions.length > 200;
  const sessions = allSessions.slice(0, 200);
  const conversations: HistoryConversation[] = [];
  let otherRepository = 0;
  for (const session of sessions) {
    const workspaceForRepo = session.workspace_repo_path ?? session.workspace_path;
    const match = classifyWorkspace(workspaceForRepo, target, limits, cache);
    if (match.kind === 'other') {
      otherRepository += 1;
      continue;
    }
    if (match.kind === 'unverified') {
      conversations.push({
        source: 'hub',
        conversationId: session.id,
        title: hubTitle(session),
        repository: match.link,
        workspacePath: session.workspace_path,
        updatedAt: session.updated_at,
        status: 'repo-unverified',
        available: false,
        note: match.link.reason,
      });
      continue;
    }
    conversations.push({
      source: 'hub',
      conversationId: session.id,
      title: hubTitle(session),
      repository: match.link,
      workspacePath: session.workspace_path,
      updatedAt: session.updated_at,
      status: 'ok',
      available: true,
      note: '',
    });
  }
  conversations.sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? ''));
  return {
    source: 'hub',
    state: 'ok',
    reason: truncated ? '会话数超过列出上限（200 个），只列出最近的会话。' : '',
    conversations,
    excluded: { otherRepository },
    truncated,
  };
}

/** Builds the history report for one repository context. */
export function buildHistoryReport(options: HistoryOptions): HistoryReport {
  const limits = limitsOf(options.limits);
  const now = options.now ? options.now() : new Date();
  const resolved = resolveRepoContext(options.repoPath, limits);
  const cache = new Map<string, GitRepositoryInfo | null>();
  const hub = scanHubSource(options, limits, resolved.context, resolved.info, cache);
  const claude = scanClaudeSource(options, limits, resolved.context, resolved.info, cache);
  return {
    generatedAt: now.toISOString(),
    repo: resolved.context,
    hub,
    claudeCode: claude.report,
  };
}

function detailOf(
  source: HistorySource,
  conversationId: string,
  title: string,
  repository: HistoryRepositoryLink,
  workspacePath: string | null,
  updatedAt: string | null,
  status: HistoryStatus,
  note: string,
  messages: readonly HistoryMessage[] = [],
  skippedLines = 0,
  truncated = false,
): HistoryConversationDetail {
  return {
    source,
    conversationId,
    title,
    repository,
    workspacePath,
    updatedAt,
    status,
    available: repository.state === 'verified' && claudeAvailable(status),
    note,
    messages,
    skippedLines,
    truncated,
  };
}

function unavailableDetail(
  source: HistorySource,
  conversationId: string,
  repoContext: HistoryRepoContext,
): HistoryConversationDetail {
  return detailOf(
    source,
    conversationId,
    source === 'hub' ? conversationId : claudeTitle(conversationId),
    { state: 'unverified', path: null, reason: repoContext.reason },
    null,
    null,
    'repo-unverified',
    repoContext.reason,
  );
}

function readHubDetail(
  options: HistoryOptions,
  limits: HistoryLimits,
  conversationId: string,
  repoContext: HistoryRepoContext,
  target: GitRepositoryInfo | null,
  cache: Map<string, GitRepositoryInfo | null>,
): HistoryConversationDetail {
  if (repoContext.state !== 'ok' || target === null) {
    return unavailableDetail('hub', conversationId, repoContext);
  }
  const session = options.store.getSession(conversationId);
  if (session === null) {
    return detailOf(
      'hub',
      conversationId,
      conversationId,
      { state: 'unverified', path: null, reason: '当前仓库上下文中找不到该对话。' },
      null,
      null,
      'missing',
      '当前仓库上下文中找不到该对话，或它属于另一个仓库。',
    );
  }
  const match = classifyWorkspace(
    session.workspace_repo_path ?? session.workspace_path,
    target,
    limits,
    cache,
  );
  if (match.kind === 'other') {
    // A conversation of another repository answers like one that does not
    // exist: neither its title nor its workspace path is handed out.
    return detailOf(
      'hub',
      conversationId,
      conversationId,
      { state: 'unverified', path: null, reason: '当前仓库上下文中找不到该对话。' },
      null,
      null,
      'missing',
      '当前仓库上下文中找不到该对话，或它属于另一个仓库。',
    );
  }
  if (match.kind === 'unverified') {
    return detailOf(
      'hub',
      conversationId,
      hubTitle(session),
      match.link,
      session.workspace_path,
      session.updated_at,
      'repo-unverified',
      match.link.reason,
    );
  }

  // The highest sequence number is checked before the stream is replayed,
  // so an over-limit stream is refused without reading its events.
  if (options.store.maxEventSeq(conversationId) > limits.maxEvents) {
    return detailOf(
      'hub',
      conversationId,
      hubTitle(session),
      match.link,
      session.workspace_path,
      session.updated_at,
      'limit-exceeded',
      '会话事件超过读取上限（' + limits.maxEvents + ' 条），未返回对话内容。',
    );
  }
  const events = options.store.replayEvents(conversationId, 500);
  const extracted = extractHubMessages(events, conversationId, limits);
  const messages = extracted.messages.map((message) => ({
    ref: {
      source: 'hub' as const,
      conversationId,
      messageId: 'seq:' + String(message.seq),
    },
    role: message.role,
    text: message.text,
    createdAt: message.createdAt,
    locator: {
      kind: 'hub-event' as const,
      seq: message.seq,
      endSeq: message.endSeq,
    },
  }));
  return detailOf(
    'hub',
    conversationId,
    hubTitle(session),
    match.link,
    session.workspace_path,
    session.updated_at,
    extracted.status,
    extracted.note,
    messages,
    extracted.skippedEvents,
    false,
  );
}

function extractHubMessages(
  events: readonly HubEventRow[],
  conversationId: string,
  limits: HistoryLimits,
): {
  readonly status: HistoryStatus;
  readonly note: string;
  readonly messages: readonly InternalMessage[];
  readonly skippedEvents: number;
} {
  const messages: InternalMessage[] = [];
  let badPayloads = 0;
  let limitExceeded = false;
  for (const event of events) {
    if (event.kind !== 'session.update') continue;
    if (event.payload === null || event.payload.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.payload);
    } catch {
      badPayloads += 1;
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      badPayloads += 1;
      continue;
    }
    const body = parsed as Record<string, unknown>;
    const direct = asRecord(body.message);
    if (Object.keys(direct).length > 0) {
      const role = direct.role === 'user' ? 'user' : direct.role === 'assistant' ? 'assistant' : null;
      const text = typeof direct.text === 'string' ? direct.text : '';
      if (role !== null && text.trim() !== '') {
        if (messages.length >= limits.maxMessages) {
          limitExceeded = true;
          break;
        }
        messages.push({
          role,
          text,
          createdAt: event.created_at,
          seq: event.seq,
          endSeq: event.seq,
          chunk: false,
        });
      }
      continue;
    }
    const update = asRecord(body.update);
    if (Object.keys(update).length === 0) continue;
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    let role: 'user' | 'assistant' | null = null;
    let chunk = false;
    if (kind === 'user_message_chunk' || kind === 'user_message') {
      role = 'user';
      chunk = kind === 'user_message_chunk';
    } else if (
      kind === 'agent_message_chunk' ||
      kind === 'session_message_chunk' ||
      kind === 'session_message'
    ) {
      role = 'assistant';
      chunk = kind === 'agent_message_chunk' || kind === 'session_message_chunk';
    }
    if (role === null) continue;
    const text = hubContentText(update.content);
    if (text.trim() === '') continue;
    const last = messages[messages.length - 1];
    if (chunk && last !== undefined && last.role === role && last.chunk) {
      messages[messages.length - 1] = {
        ...last,
        text: last.text + text,
        endSeq: event.seq,
      };
      continue;
    }
    if (messages.length >= limits.maxMessages) {
      limitExceeded = true;
      break;
    }
    messages.push({
      role,
      text,
      createdAt: event.created_at,
      seq: event.seq,
      endSeq: event.seq,
      chunk,
    });
  }
  if (limitExceeded) {
    return {
      status: 'limit-exceeded',
      note: '会话消息超过读取上限（' + limits.maxMessages + ' 条），未返回对话内容。',
      messages: [],
      skippedEvents: 0,
    };
  }
  if (messages.length === 0) {
    if (badPayloads > 0) {
      return {
        status: 'corrupt',
        note: '部分事件载荷无法解析（' + badPayloads + ' 条），没有可读的对话消息。',
        messages: [],
        skippedEvents: badPayloads,
      };
    }
    return {
      status: 'unsupported',
      note: '该会话的流中没有用户或执行代理的对话消息。',
      messages: [],
      skippedEvents: 0,
    };
  }
  if (badPayloads > 0) {
    return {
      status: 'partial',
      note: '部分读取：跳过 ' + badPayloads + ' 条无法解析的事件载荷。',
      messages,
      skippedEvents: badPayloads,
    };
  }
  return { status: 'ok', note: '', messages, skippedEvents: 0 };
}

function readClaudeDetail(
  options: HistoryOptions,
  limits: HistoryLimits,
  conversationId: string,
  repoContext: HistoryRepoContext,
  target: GitRepositoryInfo | null,
  cache: Map<string, GitRepositoryInfo | null>,
): HistoryConversationDetail {
  if (repoContext.state !== 'ok' || target === null) {
    return unavailableDetail('claude-code', conversationId, repoContext);
  }
  const scan = scanClaudeSource(options, limits, repoContext, target, cache);
  const entry = scan.entries.find((item) => item.parsed.conversationId === conversationId);
  if (entry === undefined) {
    return detailOf(
      'claude-code',
      conversationId,
      claudeTitle(conversationId),
      { state: 'unverified', path: null, reason: '当前仓库上下文中找不到该对话。' },
      null,
      null,
      'missing',
      '当前仓库上下文中找不到该对话，或它属于另一个仓库。',
    );
  }
  const { parsed, conversation } = entry;
  if (conversation.repository.state !== 'verified') {
    return detailOf(
      'claude-code',
      conversationId,
      conversation.title,
      conversation.repository,
      parsed.cwd,
      parsed.updatedAt,
      'repo-unverified',
      conversation.note,
    );
  }
  // Only the selected transcript is parsed for its message bodies.
  const selected = parseClaudeTranscript(parsed.filePath, limits, true);
  const messages = selected.messages.map((message) => ({
    ...message,
    ref: {
      source: 'claude-code' as const,
      conversationId,
      messageId: message.ref.messageId,
    },
  }));
  return detailOf(
    'claude-code',
    conversationId,
    conversation.title,
    conversation.repository,
    selected.cwd ?? parsed.cwd,
    selected.updatedAt ?? parsed.updatedAt,
    selected.status,
    selected.note,
    messages,
    selected.skippedLines,
    selected.truncated,
  );
}

/** Reads one selected conversation; only this call builds message bodies. */
export function readHistoryConversation(
  options: HistoryOptions & {
    readonly source: HistorySource;
    readonly conversationId: string;
  },
): HistoryConversationDetail {
  const limits = limitsOf(options.limits);
  const resolved = resolveRepoContext(options.repoPath, limits);
  const cache = new Map<string, GitRepositoryInfo | null>();
  if (options.source === 'hub') {
    return readHubDetail(
      options,
      limits,
      options.conversationId,
      resolved.context,
      resolved.info,
      cache,
    );
  }
  return readClaudeDetail(
    options,
    limits,
    options.conversationId,
    resolved.context,
    resolved.info,
    cache,
  );
}
