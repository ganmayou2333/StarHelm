/**
 * The mapping of the event stream onto the entries of the session detail
 * page (M1-5).
 *
 * The module is free of react and of the browser on purpose: the mapping is
 * the part of the ui that can be checked without a browser, and the tests of
 * the hub run it in node.
 *
 * The vocabulary of the events is the one of the hub: the unified kinds
 * (session.created, session.update, permission.requested, turn.finished,
 * session.exited, error) plus the raw bucket for everything the hub does not
 * know. The body of a session update follows the shape of the ACP protocol,
 * because that is what the harness of Claude Code sends.
 */

/** One event of a session, as the hub hands it out. */
export interface SessionEvent {
  readonly seq: number;
  readonly sessionId: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly createdAt: string;
  readonly degraded?: boolean;
}

/** The kinds of entry the event stream is rendered from. */
export type StreamItemKind =
  | 'user-message'
  | 'agent-message'
  | 'thought'
  | 'tool-call'
  | 'tool-update'
  | 'permission'
  | 'plan'
  | 'notice'
  | 'turn'
  | 'status'
  | 'workspace'
  | 'error'
  | 'exit'
  | 'raw';

/** One entry of the rendered event stream. */
export interface StreamItem {
  /** The number of the event this entry came from. */
  readonly seq: number;
  /** What kind of entry this is. */
  readonly kind: StreamItemKind;
  /** The short name of the entry. */
  readonly title: string;
  /** The body of the entry, if it has one. */
  readonly text: string;
  /** The machine readable reason code, when the entry carries one. */
  readonly code?: string;
  /** The state of a tool call. */
  readonly status?: string;
  /** The tool call this entry belongs to. */
  readonly toolCallId?: string;
  /** When the entry happened. */
  readonly at: string;
  /** True when the entry came from an event the hub does not know. */
  readonly raw: boolean;
}

/**
 * The reason codes of the hub, in the words of the person in front of the
 * screen.
 *
 * A code that is not in this table is still shown - with the code itself -
 * because a code nobody explained is better than a code that is hidden.
 */
const REASON_TEXT: Readonly<Record<string, string>> = {
  STOPPED: '会话被手动停止。',
  EXITED: '执行代理结束了会话。',
  CRASHED: '执行代理崩溃了。',
  LAUNCH_FAILED: '执行代理没有启动起来。',
  AUTH_REQUIRED: '执行代理没有可用身份，请先登录。',
  TRANSPORT_FAILED: '与执行代理的连接中断。',
  TURN_FAILED: '这一轮执行失败。',
  UNKNOWN: '中枢不知道确切原因。',
};

/**
 * The way a session ended, in the words of the person in front of the
 * screen.
 *
 * A normal stop and a termination are told apart here: the first one is a
 * harness that listened, the second one is a harness that had to be taken
 * down.
 */
export function describeExitMode(mode: string | undefined): string {
  if (mode === 'terminated') return '超时终止';
  if (mode === 'graceful') return '正常停止';
  if (mode === 'crashed') return '崩溃退出';
  if (mode === 'failed') return '启动失败';
  return '未知';
}

/**
 * The warning of a delete that does not lift the gate.
 *
 * Deleting a session takes its row and its work away; it does not take
 * the exit of its harness with it. A harness that did not go away may
 * still be working in the workspace, so the gate stays until the person
 * says that the exit is handled.
 */
export function describeUnconfirmedExit(
  exit: { readonly processTreeConfirmed?: boolean; readonly acknowledged?: boolean } | null | undefined,
): string {
  if (!exit) return '';
  if (exit.processTreeConfirmed === true) return '';
  if (exit.acknowledged === true) return '';
  return '这个会话的退出没有确认：harness 可能还在它的工作区里。删除会话不会解除这道闸门，删除后仍要在会话墙把这次退出标记为已处理，才能新建会话。';
}

/**
 * The note of a blocker whose session is gone.
 *
 * The exit of a session that was deleted may still be unconfirmed: the
 * gate stays, and the person has to know that the session behind it is
 * not there any more.
 */
export function describeBlockerSession(sessionExists: boolean): string {
  return sessionExists ? '' : '（会话已删除，退出仍未确认）';
}

/**
 * What can be said about the exit of the process.
 *
 * The exit of the harness process and the exit of the tree around it are
 * two different things: only the second one means that nothing is left
 * behind in the workspace of the session.
 */
export function describeExitConfirmation(
  scope: string | undefined,
  confirmed: boolean,
): string {
  if (scope === 'harness-process-tree') return '已确认（进程树）';
  if (scope === 'harness-process') return '已确认（仅进程）';
  return confirmed ? '已确认' : '未确认';
}

/** The text of a reason code. */
export function describeReason(code: string | undefined): string {
  if (!code) return '';
  return REASON_TEXT[code] ?? ('原因码 ' + code + '（中枢没有解释这个码）。');
}

/**
 * The states of a session in the words of the person in front of the screen.
 */
const STATUS_TEXT: Readonly<Record<string, string>> = {
  starting: '未启动',
  running: '运行中',
  waiting_approval: '等待权限确认',
  stopped: '已停止',
  failed: '失败',
  exited: '已退出',
};

/** The text of a status of a session. */
export function statusText(status: string | undefined): string {
  if (!status) return '未知';
  return STATUS_TEXT[status] ?? status;
}

/** The status of a session that can still be stopped. */
export function isAliveStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'waiting_approval';
}

/**
 * Reads one event out of the row the http replay hands out.
 *
 * The row is the shape of the database, with the body of the event as text.
 * The websocket protocol sends the same event with the body as a value, so
 * both are accepted here.
 */
export function parseEventRow(row: Record<string, unknown>): SessionEvent {
  const payload = row.payload;
  let body: unknown = payload;
  if (typeof payload === 'string') {
    try {
      body = JSON.parse(payload);
    } catch {
      body = payload;
    }
  }
  const sessionId = typeof row.session_id === 'string' ? row.session_id : '';
  return {
    seq: typeof row.seq === 'number' ? row.seq : 0,
    sessionId,
    kind: typeof row.kind === 'string' ? row.kind : 'raw',
    payload: body ?? null,
    createdAt: typeof row.created_at === 'string' ? row.created_at : '',
    ...(row.degraded === true ? { degraded: true } : {}),
  };
}

/**
 * The status a session has after an event.
 *
 * The status of a session is not only in its row: it changes while the
 * session runs, and every change is written into the event stream.
 */
export function statusAfterEvent(event: SessionEvent): string | null {
  const payload = asRecord(event.payload);
  if (event.kind === 'session.update' && typeof payload.status === 'string') {
    return payload.status;
  }
  if (event.kind === 'session.exited') {
    const reason = typeof payload.reason === 'string' ? payload.reason : 'exited';
    if (reason === 'stopped') return 'stopped';
    if (reason === 'failed') return 'failed';
    // A harness that fell over leaves the session in the failed state.
    if (reason === 'crashed') return 'failed';
    return 'exited';
  }
  return null;
}

/**
 * Maps one event onto the entry that is rendered for it.
 *
 * An event the hub does not know is not thrown away: it becomes a raw
 * entry that still shows what the harness said.
 */
export function toStreamItem(event: SessionEvent): StreamItem {
  const payload = asRecord(event.payload);
  switch (event.kind) {
    case 'session.created': {
      // Two things share this kind: the session of the hub and the session
      // the harness opened. The one of the harness names a harness.
      if (typeof payload.harness === 'string') {
        return item(event, 'status', '执行代理已连接', textOf(payload.sessionId));
      }
      return item(event, 'status', '会话已创建', textOf(payload.title));
    }
    case 'session.update': {
      const update = asRecord(payload.update);
      if (Object.keys(update).length > 0) return fromSessionUpdate(event, update);
      const message = asRecord(payload.message);
      if (Object.keys(message).length > 0) {
        const role = message.role === 'user' ? 'user-message' : 'agent-message';
        return item(event, role, role === 'user-message' ? '你' : '执行代理', textOf(message.text));
      }
      if (typeof payload.status === 'string') {
        // The state of a session is not a reason code: showing it as one
        // makes the stream say that the hub does not know a code it
        // knows very well.
        return item(event, 'status', '会话状态', statusText(payload.status));
      }
      if (Object.keys(asRecord(payload.workspace)).length > 0) {
        return item(event, 'workspace', '工作区已切换', textOf(asRecord(payload.workspace).path));
      }
      return item(event, 'status', '会话已更新', '');
    }
    case 'permission.requested':
      return item(event, 'permission', '权限请求', permissionText(payload));
    case 'turn.finished':
      return item(event, 'turn', '回合结束', textOf(payload.stopReason), undefined, textOf(payload.stopReason));
    case 'quota.update':
      return item(event, 'status', '额度', quotaText(payload));
    case 'session.exited': {
      const evidence = asRecord(payload.exit);
      const mode = textOf(evidence.mode);
      const detail = exitDetail(evidence);
      return item(
        event,
        'exit',
        mode === 'terminated' ? '会话被强制终止' : '会话已停止',
        // An exit without evidence still says why it happened.
        detail === '' ? describeReason(codeOf(payload)) : detail,
        codeOf(payload),
      );
    }
    case 'error':
      return item(event, 'error', '错误', textOf(payload.message), codeOf(payload));
    default:
      return rawItem(event);
  }
}

/**
 * Puts the entries of the stream together.
 *
 * The harness sends a message in pieces, and a tool call in pieces as well:
 * the pieces of a message become one entry, and the update of a tool call
 * joins the call it belongs to.
 */
export function mergeStreamItems(items: readonly StreamItem[]): StreamItem[] {
  const merged: StreamItem[] = [];
  for (const entry of items) {
    const last = merged[merged.length - 1];
    if (!last) {
      merged.push(entry);
      continue;
    }
    if (
      last.kind === entry.kind &&
      (entry.kind === 'agent-message' || entry.kind === 'thought') &&
      last.text !== '' &&
      entry.text !== ''
    ) {
      merged[merged.length - 1] = { ...last, text: last.text + entry.text };
      continue;
    }
    if (
      entry.kind === 'tool-update' &&
      last.kind === 'tool-call' &&
      entry.toolCallId !== undefined &&
      entry.toolCallId === last.toolCallId
    ) {
      merged[merged.length - 1] = {
        ...last,
        text: entry.text !== '' ? entry.text : last.text,
        status: entry.status ?? last.status,
        seq: entry.seq,
      };
      continue;
    }
    merged.push(entry);
  }
  return merged;
}

/** Maps the update of a session onto the entry that is rendered for it. */
function fromSessionUpdate(event: SessionEvent, update: Record<string, unknown>): StreamItem {
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
  switch (kind) {
    case 'user_message_chunk':
      return item(event, 'user-message', '你', contentText(update.content));
    case 'agent_message_chunk':
    case 'session_message_chunk':
    case 'session_message':
      return item(event, 'agent-message', '执行代理', contentText(update.content));
    case 'agent_thought_chunk':
      return item(event, 'thought', '思考', contentText(update.content));
    case 'tool_call':
      return item(
        event,
        'tool-call',
        toolTitle(update),
        toolDetail(update),
        undefined,
        toolStatus(update),
        textOf(update.toolCallId),
      );
    case 'tool_call_update':
      return item(
        event,
        'tool-update',
        toolTitle(update),
        toolDetail(update),
        undefined,
        toolStatus(update),
        textOf(update.toolCallId),
      );
    case 'plan':
    case 'plan_update':
      return item(event, 'plan', '计划', planText(update));
    case 'plan_removed':
      return item(event, 'plan', '计划已移除', '');
    case 'notice':
      return item(event, 'notice', '提示', contentText(update.content));
    case 'compaction_update':
    case 'compaction_summary_chunk':
      return item(event, 'notice', '上下文整理', contentText(update.content));
    case 'usage_update':
      return item(event, 'status', '用量', usageText(update));
    case 'session_info_update':
    case 'current_mode_update':
    case 'config_option_update':
    case 'available_commands_update':
    case 'subagent_update':
      return item(event, 'status', labelOfKind(kind), compactJson(update));
    default:
      return rawItem(event, kind);
  }
}

/** An event the hub does not know, kept with what it said. */
function rawItem(event: SessionEvent, kind?: string): StreamItem {
  const payload = asRecord(event.payload);
  const rawKind = kind ?? textOf(payload.rawKind) ?? event.kind;
  const data = payload.data ?? payload;
  return item(event, 'raw', rawKind || '原始事件', compactJson(data), undefined, undefined, undefined, true);
}

/** Builds one entry of the stream. */
function item(
  event: SessionEvent,
  kind: StreamItemKind,
  title: string,
  text: string,
  code?: string,
  status?: string,
  toolCallId?: string,
  raw = false,
): StreamItem {
  return {
    seq: event.seq,
    kind,
    title,
    text,
    ...(code ? { code } : {}),
    ...(status ? { status } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    at: event.createdAt,
    raw,
  };
}

/**
 * The facts of an exit, in one line.
 *
 * Who asked, how long it took and whether the exit of the process was
 * confirmed: the evidence is what a person needs to judge the session.
 */
export function exitDetail(evidence: Record<string, unknown>): string {
  if (Object.keys(evidence).length === 0) return '';
  const parts: string[] = [];
  const initiator = textOf(evidence.initiator);
  if (initiator !== '') parts.push(initiator === 'host' ? '发起方：中枢' : '发起方：人');
  const duration = evidence.durationMs;
  if (typeof duration === 'number') parts.push('耗时 ' + (duration / 1000).toFixed(1) + ' 秒');
  parts.push(
    '进程退出：' +
      describeExitConfirmation(
        textOf(evidence.confirmedScope),
        evidence.processTreeConfirmed === true,
      ),
  );
  return parts.join(' · ');
}

/** The reason code of an event, when it carries one. */
function codeOf(payload: Record<string, unknown>): string | undefined {
  const code = payload.code;
  return typeof code === 'string' && code !== '' ? code : undefined;
}

/** The text of a permission request: the tool and the choices offered. */
function permissionText(payload: Record<string, unknown>): string {
  const toolCall = asRecord(payload.toolCall);
  const title = textOf(toolCall.title);
  const options = Array.isArray(payload.options) ? payload.options : [];
  const names = options
    .map((option) => {
      const entry = asRecord(option);
      const name = textOf(entry.name);
      const kind = textOf(entry.kind);
      return name === '' ? '' : kind === '' ? name : name + '（' + kind + '）';
    })
    .filter((entry) => entry !== '');
  const head = title === '' ? '执行代理请求一次权限。' : '执行代理请求：' + title;
  const offered = names.length === 0 ? head : head + ' 可选：' + names.join('、');
  return offered + ' · ' + permissionDecisionText(payload);
}

/**
 * What the host answered to a permission request.
 *
 * The decision belongs to the entry: the person in front of the screen
 * has to see that the request was allowed once, and that it was not
 * allowed at all.
 */
function permissionDecisionText(payload: Record<string, unknown>): string {
  const decision = asRecord(payload.decision);
  const outcome = textOf(decision.outcome);
  if (outcome === 'selected') {
    const kind = textOf(decision.kind);
    return kind === 'allow_always' ? '中枢已按持久授权放行。' : '中枢已按一次性放行。';
  }
  if (outcome === 'cancelled') {
    const reason = textOf(decision.reason);
    return reason === '' ? '中枢没有放行这次请求。' : '中枢没有放行这次请求（' + reason + '）。';
  }
  return '中枢还没有回答这次请求。';
}

/** The text of a tool call: what it did, or what it was asked to do. */
function toolDetail(update: Record<string, unknown>): string {
  const content = Array.isArray(update.content) ? update.content : [];
  const text = content.map((chunk) => contentText(chunk)).filter((entry) => entry !== '').join('\n');
  if (text !== '') return text;
  const output = update.rawOutput;
  if (output !== undefined && output !== null) return compactJson(output);
  const input = update.rawInput;
  if (input !== undefined && input !== null) return compactJson(input);
  return '';
}

/** The name of a tool call. */
function toolTitle(update: Record<string, unknown>): string {
  const title = textOf(update.title);
  if (title !== '') return title;
  const id = textOf(update.toolCallId);
  return id === '' ? '工具调用' : '工具调用 ' + id;
}

/** The state of a tool call. */
function toolStatus(update: Record<string, unknown>): string | undefined {
  const status = textOf(update.status);
  if (status !== '') return status;
  const kind = textOf(update.kind);
  return kind === '' ? undefined : kind;
}

/** The text of a plan. */
function planText(update: Record<string, unknown>): string {
  const entries = Array.isArray(update.entries) ? update.entries : [];
  if (entries.length === 0) return contentText(update.content);
  return entries
    .map((entry) => {
      const item = asRecord(entry);
      const content = textOf(item.content);
      const status = textOf(item.status);
      return status === '' ? content : content + '（' + status + '）';
    })
    .filter((entry) => entry !== '')
    .join('\n');
}

/** The text of the usage of a turn. */
function usageText(update: Record<string, unknown>): string {
  const usage = asRecord(update.usage);
  const parts: string[] = [];
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
    const value = usage[key];
    if (typeof value === 'number') parts.push(key + ' ' + value);
  }
  return parts.length === 0 ? compactJson(update) : parts.join('，');
}

/** The name of an update the hub knows but does not render in detail. */
/**
 * The text of a quota of the account.
 *
 * The bridge reports the pools of the account; the entry shows how much of
 * every window is used, so the stream carries the same facts the board
 * shows.
 */
function quotaText(payload: Record<string, unknown>): string {
  const pools = Array.isArray(payload.pools) ? payload.pools : [];
  const parts: string[] = [];
  for (const entry of pools) {
    const pool = asRecord(entry);
    const label = textOf(pool.label) || textOf(pool.poolId);
    const meters = Array.isArray(pool.meters) ? pool.meters : [];
    for (const raw of meters) {
      const meter = asRecord(raw);
      const name = textOf(meter.label) || textOf(meter.meterId);
      const percent = meter.usedPercent;
      const share = typeof percent === 'number' ? percent.toFixed(1) + '%' : '';
      parts.push((label === '' ? name : label + ' ' + name) + (share === '' ? '' : ' ' + share));
    }
  }
  return parts.length === 0 ? '' : parts.join('，');
}

/**
 * The name of an update the hub knows but does not render in detail.
 */
function labelOfKind(kind: string): string {
  switch (kind) {
    case 'session_info_update':
      return '会话信息';
    case 'current_mode_update':
      return '当前模式';
    case 'config_option_update':
      return '配置项';
    case 'available_commands_update':
      return '可用命令';
    case 'subagent_update':
      return '子代理';
    default:
      return kind;
  }
}

/** The text of a content block of the protocol. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((entry) => contentText(entry)).filter((entry) => entry !== '').join('\n');
  }
  const block = asRecord(content);
  if (Object.keys(block).length === 0) return '';
  if (typeof block.text === 'string') return block.text;
  if (block.content !== undefined) return contentText(block.content);
  if (typeof block.resource === 'object' && block.resource !== null) {
    const resource = asRecord(block.resource);
    return textOf(resource.text) || textOf(resource.uri);
  }
  return '';
}

/** A value as text, or an empty string. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** An unknown value as an object. */
function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/** A value as one line of text. */
function compactJson(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
