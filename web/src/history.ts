/**
 * The view model of the history page (#120).
 *
 * The hub hands out the history report and the detail of one selected
 * conversation. This module keeps the types, the tolerant readers of the
 * response and the labels used by the page and by the tests.
 */

export type HistorySource = 'hub' | 'claude-code';

export type HistoryStatus =
  | 'ok'
  | 'partial'
  | 'missing'
  | 'corrupt'
  | 'unsupported'
  | 'limit-exceeded'
  | 'repo-unverified';

export interface HistoryRepoContext {
  readonly requested: string | null;
  readonly resolved: string | null;
  readonly state: 'ok' | 'unavailable';
  readonly reason: string;
}

export interface HistoryRepositoryLink {
  readonly state: 'verified' | 'unverified';
  readonly path: string | null;
  readonly reason: string;
}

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

export interface HistorySourceReport {
  readonly source: HistorySource;
  readonly state: 'ok' | 'unavailable';
  readonly reason: string;
  readonly conversations: readonly HistoryConversation[];
  readonly excluded: { readonly otherRepository: number };
  readonly truncated: boolean;
}

export interface HistoryReport {
  readonly generatedAt: string;
  readonly repo: HistoryRepoContext;
  readonly hub: HistorySourceReport;
  readonly claudeCode: HistorySourceReport;
}

export interface HistoryRef {
  readonly source: HistorySource;
  readonly conversationId: string;
  readonly messageId: string;
}

export type HistoryLocator =
  | { readonly kind: 'hub-event'; readonly seq: number; readonly endSeq: number }
  | { readonly kind: 'claude-line'; readonly line: number; readonly uuid: string | null };

export interface HistoryMessage {
  readonly ref: HistoryRef;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly createdAt: string | null;
  readonly locator: HistoryLocator;
}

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

const STATUS_TEXT: Readonly<Record<HistoryStatus, string>> = {
  ok: '可读',
  partial: '部分可读',
  missing: '缺失',
  corrupt: '记录损坏',
  unsupported: '格式不支持',
  'limit-exceeded': '超出读取上限',
  'repo-unverified': '仓库归属无法验证（不可用）',
};

const STATUSES: readonly HistoryStatus[] = [
  'ok',
  'partial',
  'missing',
  'corrupt',
  'unsupported',
  'limit-exceeded',
  'repo-unverified',
];

export function historyStatus(status: unknown): HistoryStatus {
  return typeof status === 'string' && (STATUSES as readonly string[]).includes(status)
    ? (status as HistoryStatus)
    : 'corrupt';
}

export function historyStatusText(status: HistoryStatus): string {
  return STATUS_TEXT[status] ?? status;
}

export function historySourceLabel(source: HistorySource): string {
  return source === 'hub' ? 'Hub 会话' : '本机 Claude Code';
}

export function historyRoleText(role: string): string {
  return role === 'user' ? '你' : '执行代理';
}

export function historyTimeText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '未知时间';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

export function historyLocatorText(locator: HistoryLocator): string {
  if (locator.kind === 'hub-event') {
    return locator.endSeq > locator.seq
      ? '事件 #' + locator.seq + '–#' + locator.endSeq
      : '事件 #' + locator.seq;
  }
  return '第 ' + locator.line + ' 行' + (locator.uuid ? ' · ' + locator.uuid : '');
}

export function historyRefText(ref: HistoryRef): string {
  return ref.source + ':' + ref.conversationId + '#' + ref.messageId;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function repositoryOf(value: unknown): HistoryRepositoryLink {
  const row = asRecord(value);
  return {
    state: row.state === 'verified' ? 'verified' : 'unverified',
    path: textOrNull(row.path),
    reason: typeof row.reason === 'string' ? row.reason : '',
  };
}

function sourceOf(value: unknown): HistorySource {
  return value === 'claude-code' ? 'claude-code' : 'hub';
}

function conversationOf(value: unknown): HistoryConversation {
  const row = asRecord(value);
  const source = sourceOf(row.source);
  return {
    source,
    conversationId: typeof row.conversationId === 'string' ? row.conversationId : '',
    title: typeof row.title === 'string' ? row.title : '',
    repository: repositoryOf(row.repository),
    workspacePath: textOrNull(row.workspacePath),
    updatedAt: textOrNull(row.updatedAt),
    status: historyStatus(row.status),
    available: row.available === true,
    note: typeof row.note === 'string' ? row.note : '',
  };
}

function sourceReportOf(value: unknown, source: HistorySource): HistorySourceReport {
  const row = asRecord(value);
  const conversations = Array.isArray(row.conversations) ? row.conversations : [];
  const excluded = asRecord(row.excluded);
  return {
    source,
    state: row.state === 'unavailable' ? 'unavailable' : 'ok',
    reason: typeof row.reason === 'string' ? row.reason : '',
    conversations: conversations
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map((entry) => conversationOf(entry)),
    excluded: {
      otherRepository:
        typeof excluded.otherRepository === 'number' ? excluded.otherRepository : 0,
    },
    truncated: row.truncated === true,
  };
}

/** Reads the history report out of the body the hub hands out. */
export function toHistoryReport(value: unknown): HistoryReport {
  const body = asRecord(value);
  const repo = asRecord(body.repo);
  return {
    generatedAt: typeof body.generatedAt === 'string' ? body.generatedAt : '',
    repo: {
      requested: textOrNull(repo.requested),
      resolved: textOrNull(repo.resolved),
      state: repo.state === 'ok' ? 'ok' : 'unavailable',
      reason: typeof repo.reason === 'string' ? repo.reason : '',
    },
    hub: sourceReportOf(body.hub, 'hub'),
    claudeCode: sourceReportOf(body.claudeCode, 'claude-code'),
  };
}

function messageOf(value: unknown): HistoryMessage | null {
  const row = asRecord(value);
  const ref = asRecord(row.ref);
  const locator = asRecord(row.locator);
  if (typeof row.text !== 'string') return null;
  const kind = locator.kind === 'hub-event' ? 'hub-event' : 'claude-line';
  return {
    ref: {
      source: sourceOf(ref.source),
      conversationId: typeof ref.conversationId === 'string' ? ref.conversationId : '',
      messageId: typeof ref.messageId === 'string' ? ref.messageId : '',
    },
    role: row.role === 'user' ? 'user' : 'assistant',
    text: row.text,
    createdAt: textOrNull(row.createdAt),
    locator:
      kind === 'hub-event'
        ? {
            kind: 'hub-event',
            seq: typeof locator.seq === 'number' ? locator.seq : 0,
            endSeq: typeof locator.endSeq === 'number' ? locator.endSeq : 0,
          }
        : {
            kind: 'claude-line',
            line: typeof locator.line === 'number' ? locator.line : 0,
            uuid: textOrNull(locator.uuid),
          },
  };
}

/** Reads one selected conversation out of the body the hub hands out. */
export function toHistoryDetail(value: unknown): HistoryConversationDetail {
  const row = asRecord(value);
  const source = sourceOf(row.source);
  const messages = Array.isArray(row.messages) ? row.messages : [];
  return {
    source,
    conversationId: typeof row.conversationId === 'string' ? row.conversationId : '',
    title: typeof row.title === 'string' ? row.title : '',
    repository: repositoryOf(row.repository),
    workspacePath: textOrNull(row.workspacePath),
    updatedAt: textOrNull(row.updatedAt),
    status: historyStatus(row.status),
    available: row.available === true,
    note: typeof row.note === 'string' ? row.note : '',
    messages: messages
      .map((entry) => messageOf(entry))
      .filter((entry): entry is HistoryMessage => entry !== null),
    skippedLines: typeof row.skippedLines === 'number' ? row.skippedLines : 0,
    truncated: row.truncated === true,
  };
}
