/**
 * The usage and the quota of the hub (#96).
 *
 * The board reads two sources and never mixes their numbers:
 *
 * - the events of the sessions (the bridge line): the usage a turn reported
 *   and the quota the bridge pushed;
 * - the records Claude Code keeps on the machine (the local line).
 *
 * A number its source did not report is `null`, never a zero. A zero says
 * the agent used nothing, and that is a different claim from "the source did
 * not say". The board shows "无法获取" for a number it does not have.
 */

import type { HubStore, HubUsageEventRow } from './store.js';
import { readLocalUsage, type LocalUsageReport } from './local-records.js';

/**
 * The token counts one source reported for one turn or one request.
 *
 * The fields are optional because the sources do not all report the same
 * ones: the bridge counts the cache in two ways, Claude Code counts it in
 * two other ways.
 */
export interface TokenCounts {
  readonly inputTokens?: number | null | undefined;
  readonly outputTokens?: number | null | undefined;
  readonly cachedReadTokens?: number | null | undefined;
  readonly cachedWriteTokens?: number | null | undefined;
  readonly totalTokens?: number | null | undefined;
}

/** The token counts of a session, as the board shows them. */
export interface UsageCounts {
  /** The tokens that were sent to the model. */
  readonly inputTokens: number | null;
  /** The tokens the model wrote. */
  readonly outputTokens: number | null;
  /** The tokens that were read out of the cache. */
  readonly cachedReadTokens: number | null;
  /** The tokens that were written into the cache. */
  readonly cachedWriteTokens: number | null;
  /** The whole of it. */
  readonly totalTokens: number | null;
  /** How many turns (or requests) carried a usage at all. */
  readonly reported: number;
  /** How many turns (or requests) there were. */
  readonly counted: number;
}

/** One point of the usage over time. */
export interface UsagePoint {
  /** When the turn or the request happened. */
  readonly at: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedReadTokens: number | null;
  readonly cachedWriteTokens: number | null;
  readonly totalTokens: number | null;
}

/** The context window the bridge reported for a session. */
export interface ContextUsage {
  /** The tokens that fill the window. */
  readonly used: number | null;
  /** The size of the window. */
  readonly size: number | null;
}

/** One meter of a quota pool: one window of the account. */
export interface QuotaMeter {
  readonly meterId: string;
  readonly label: string;
  /** How much of the window is used, in percent. */
  readonly usedPercent: number | null;
  /** How much was used, when the source counts in a unit. */
  readonly used: number | null;
  /** The limit, when the source counts in a unit. */
  readonly limit: number | null;
  /** The unit the source counts in. */
  readonly unit: string | null;
  /** The length of the window, as an ISO 8601 duration. */
  readonly window: string | null;
  /** When the window resets. */
  readonly resetsAt: string | null;
  /** The state of the window, in the words of the source. */
  readonly status: string | null;
}

/** One pool of the quota: the plan, the extra usage, a model of its own. */
export interface QuotaPool {
  readonly poolId: string;
  readonly label: string;
  /** The state of the pool, in the words of the source. */
  readonly state: string;
  readonly meters: readonly QuotaMeter[];
}

/** The quota of the account, as the bridge reported it. */
export interface QuotaSnapshot {
  /** When the snapshot was taken. */
  readonly at: string;
  /** The session the snapshot belongs to. */
  readonly sessionId: string | null;
  readonly pools: readonly QuotaPool[];
}

/** The usage of one session of the hub, as the bridge reported it. */
export interface SessionUsageEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly harness: string | null;
  readonly workspacePath: string | null;
  readonly totals: UsageCounts;
  /** One point per turn, oldest first. */
  readonly series: readonly UsagePoint[];
  /** The context window, when the bridge reported one. */
  readonly context: ContextUsage | null;
}

/** The whole board, as the api hands it out. */
export interface UsageQuotaReport {
  /** When the report was put together. */
  readonly generatedAt: string;
  /** The sessions of the hub and the usage the bridge reported for them. */
  readonly sessions: readonly SessionUsageEntry[];
  /** The quota of the account, when something reported one. */
  readonly quota: QuotaSnapshot | null;
  /** Why there is no quota, when there is none. */
  readonly quotaReason: string;
  /** The records Claude Code keeps on the machine. */
  readonly local: LocalUsageReport;
}

/** How many events the report reads at most. */
export const USAGE_EVENT_LIMIT = 5000;

/**
 * The counts of a session that reported nothing yet.
 *
 * The count of turns is kept even when no turn reported a usage: a session
 * that ran three turns and said nothing about its tokens is not a session
 * that used zero tokens.
 */
export function emptyUsageCounts(counted = 0): UsageCounts {
  return {
    inputTokens: null,
    outputTokens: null,
    cachedReadTokens: null,
    cachedWriteTokens: null,
    totalTokens: null,
    reported: 0,
    counted,
  };
}

/** The accumulator the counts are put together in. */
interface Accumulator {
  input: number | null;
  output: number | null;
  cachedRead: number | null;
  cachedWrite: number | null;
  total: number | null;
  reported: number;
  counted: number;
}

/** A fresh accumulator. */
function accumulator(counted = 0): Accumulator {
  return {
    input: null,
    output: null,
    cachedRead: null,
    cachedWrite: null,
    total: null,
    reported: 0,
    counted,
  };
}

/**
 * Adds one usage to an accumulator.
 *
 * A count the source did not report stays unknown: it is not read as a
 * zero, because a missing count and a count of zero are not the same thing.
 */
export function addUsage(target: Accumulator, usage: TokenCounts | null): void {
  if (usage === null) return;
  const input = numberOf(usage.inputTokens);
  const output = numberOf(usage.outputTokens);
  const cachedRead = numberOf(usage.cachedReadTokens);
  const cachedWrite = numberOf(usage.cachedWriteTokens);
  const total = numberOf(usage.totalTokens);
  if (
    input === null &&
    output === null &&
    cachedRead === null &&
    cachedWrite === null &&
    total === null
  ) {
    return;
  }
  target.reported += 1;
  target.input = add(target.input, input);
  target.output = add(target.output, output);
  target.cachedRead = add(target.cachedRead, cachedRead);
  target.cachedWrite = add(target.cachedWrite, cachedWrite);
  target.total = add(target.total, total);
}

/** The counts of an accumulator, as the board shows them. */
export function usageCountsOf(target: Accumulator): UsageCounts {
  const derived =
    target.total === null &&
    target.input !== null &&
    target.output !== null &&
    target.cachedRead !== null &&
    target.cachedWrite !== null
      ? target.input + target.output + target.cachedRead + target.cachedWrite
      : null;
  return {
    inputTokens: target.input,
    outputTokens: target.output,
    cachedReadTokens: target.cachedRead,
    cachedWriteTokens: target.cachedWrite,
    totalTokens: target.total ?? derived,
    reported: target.reported,
    counted: target.counted,
  };
}

/**
 * The usage of a turn, as the bridge reported it.
 *
 * The bridge counts the tokens of one turn and answers with the shape of
 * the protocol. A turn that carried no usage is not a turn that used
 * nothing, so nothing is read out of it.
 */
export function turnUsageOf(payload: unknown): TokenCounts | null {
  const body = asRecord(payload);
  const usage = asRecord(body.usage);
  if (Object.keys(usage).length === 0) return null;
  return {
    inputTokens: numberOf(usage.inputTokens),
    outputTokens: numberOf(usage.outputTokens),
    cachedReadTokens: numberOf(usage.cachedReadTokens),
    cachedWriteTokens: numberOf(usage.cachedWriteTokens),
    totalTokens: numberOf(usage.totalTokens),
  };
}

/**
 * The context window of a session, as the bridge reported it.
 *
 * The bridge sends it as a session update of the kind `usage_update`: the
 * tokens that fill the window and the size of the window.
 */
export function contextUsageOf(payload: unknown): ContextUsage | null {
  const body = asRecord(payload);
  const update = asRecord(body.update);
  if (update.sessionUpdate !== 'usage_update') return null;
  const used = numberOf(update.used);
  const size = numberOf(update.size);
  if (used === null && size === null) return null;
  return { used, size };
}

/**
 * The quota pools, as the bridge reported them.
 *
 * The bridge answers with the pools of the account: the plan, the extra
 * usage and the weekly window of a model. A pool without a meter says
 * nothing about the usage of the account, so the pools without one are
 * left out.
 *
 * The answer is the body of a quota event of the hub, so the pools sit at
 * the top of it.
 */
export function quotaPoolsOf(payload: unknown): QuotaPool[] {
  const body = asRecord(payload);
  const data = asRecord(body.data);
  const pools = Array.isArray(body.pools)
    ? body.pools
    : Array.isArray(data.pools)
      ? data.pools
      : [];
  const out: QuotaPool[] = [];
  for (const entry of pools) {
    const pool = asRecord(entry);
    const meters = Array.isArray(pool.meters) ? pool.meters : [];
    const parsed = meters
      .map((meter) => quotaMeterOf(meter))
      .filter((meter): meter is QuotaMeter => meter !== null);
    if (parsed.length === 0) continue;
    out.push({
      poolId: textOf(pool.poolId),
      label: textOf(pool.label),
      state: textOf(pool.state),
      meters: parsed,
    });
  }
  return out;
}

/** One meter of a pool, as the bridge reported it. */
function quotaMeterOf(value: unknown): QuotaMeter | null {
  const meter = asRecord(value);
  const meterId = textOf(meter.meterId);
  const usedPercent = numberOf(meter.usedPercent);
  const used = numberOf(meter.used);
  const limit = numberOf(meter.limit);
  const resetsAt = textOf(meter.resetsAt);
  const window = textOf(meter.window);
  if (
    meterId === '' &&
    usedPercent === null &&
    used === null &&
    limit === null &&
    resetsAt === '' &&
    window === ''
  ) {
    return null;
  }
  return {
    meterId,
    label: textOf(meter.label),
    usedPercent,
    used,
    limit,
    unit: textOf(meter.unit) || null,
    window: window === '' ? null : window,
    resetsAt: resetsAt === '' ? null : resetsAt,
    status: textOf(meter.status) || null,
  };
}

/**
 * Puts the board together.
 *
 * The report is a read: it looks at the events of the sessions and at the
 * records of the machine, and it asks nothing of the agent.
 */
export function buildUsageReport(deps: {
  readonly store: HubStore;
  readonly now?: () => Date;
  readonly claudeConfigDir?: string | undefined;
}): UsageQuotaReport {
  const now = deps.now ? deps.now() : new Date();
  const events = deps.store.listUsageEvents({ limit: USAGE_EVENT_LIMIT });
  const sessions = deps.store.listSessions(200);

  const bySession = new Map<string, SessionUsageEntry>();
  for (const session of sessions) {
    bySession.set(session.id, {
      sessionId: session.id,
      title: session.title,
      harness: session.harness,
      workspacePath: session.workspace_path,
      totals: emptyUsageCounts(),
      series: [],
      context: null,
    });
  }

  const totals = new Map<string, Accumulator>();
  const series = new Map<string, UsagePoint[]>();
  const context = new Map<string, ContextUsage>();

  for (const event of events) {
    const payload = parsePayload(event.payload);
    const entry = bySession.get(event.session_id);
    if (entry === undefined) continue;

    if (event.kind === 'turn.finished') {
      const usage = turnUsageOf(payload);
      const acc = totals.get(event.session_id) ?? accumulator();
      acc.counted += 1;
      addUsage(acc, usage);
      totals.set(event.session_id, acc);
      if (usage !== null) {
        const points = series.get(event.session_id) ?? [];
        points.push({
          at: event.created_at,
          inputTokens: usage.inputTokens ?? null,
          outputTokens: usage.outputTokens ?? null,
          cachedReadTokens: usage.cachedReadTokens ?? null,
          cachedWriteTokens: usage.cachedWriteTokens ?? null,
          totalTokens: usage.totalTokens ?? null,
        });
        series.set(event.session_id, points);
      }
      continue;
    }

    if (event.kind === 'session.update') {
      const window = contextUsageOf(payload);
      if (window !== null) context.set(event.session_id, window);
    }
  }

  const entries: SessionUsageEntry[] = sessions.map((session) => {
    const acc = totals.get(session.id);
    return {
      sessionId: session.id,
      title: session.title,
      harness: session.harness,
      workspacePath: session.workspace_path,
      totals: acc === undefined ? emptyUsageCounts() : usageCountsOf(acc),
      series: series.get(session.id) ?? [],
      context: context.get(session.id) ?? null,
    };
  });

  const quota = latestQuota(events);

  return {
    generatedAt: now.toISOString(),
    sessions: entries,
    quota: quota.snapshot,
    quotaReason: quota.reason,
    local: readLocalUsage({ configDir: deps.claudeConfigDir }),
  };
}

/**
 * The newest quota that was reported.
 *
 * The bridge pushes a snapshot when the limits of the account move, and the
 * adapter asks for one after a turn. The newest of them is the one the board
 * shows; when nothing ever reported a quota, the board says that it cannot
 * get one instead of showing a zero.
 */
function latestQuota(events: readonly HubUsageEventRow[]): {
  snapshot: QuotaSnapshot | null;
  reason: string;
} {
  let newest: { at: string; sessionId: string | null; pools: QuotaPool[] } | null = null;
  for (const event of events) {
    if (event.kind !== 'quota.update') continue;
    const payload = parsePayload(event.payload);
    const pools = quotaPoolsOf(payload);
    if (newest === null || event.created_at >= newest.at) {
      newest = { at: event.created_at, sessionId: event.session_id, pools };
    }
  }
  if (newest === null) {
    return {
      snapshot: null,
      reason: '桥接没有上报过额度：没有运行中的会话，或该会话还没有做过一轮。',
    };
  }
  if (newest.pools.length === 0) {
    return {
      snapshot: null,
      reason: '桥接上报了额度，但账号没有可读的额度池（登录态读不到用量）。',
    };
  }
  return {
    snapshot: { at: newest.at, sessionId: newest.sessionId, pools: newest.pools },
    reason: '',
  };
}

/** The body of an event, as a value instead of as the text it is kept in. */
function parsePayload(payload: string | null): unknown {
  if (payload === null) return null;
  try {
    return JSON.parse(payload);
  } catch {
    // A body the hub cannot read is shown as it was written.
    return payload;
  }
}

/** A number, when the value is one. */
function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Adds a count that was reported to the ones that were. */
function add(current: number | null, next: number | null): number | null {
  if (next === null) return current;
  return (current ?? 0) + next;
}

/** A value as an object. */
function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/** A value as text, or an empty string. */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
