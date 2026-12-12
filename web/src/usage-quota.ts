/**
 * The mapping of the report of the hub onto the board of the usage and the
 * quota (#96).
 *
 * The module is free of react and of the browser on purpose: the mapping is
 * the part of the ui that can be checked without a browser, and the tests of
 * the hub run it in node.
 *
 * The report keeps two lines apart and the board shows them apart: the
 * numbers the bridge reported and the numbers Claude Code recorded itself.
 * A number that is not there is "无法获取" and not a zero - a zero says the
 * agent used nothing, and that is a different claim.
 */

/** The token counts of one session, as the hub hands them out. */
export interface UsageCounts {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedReadTokens: number | null;
  readonly cachedWriteTokens: number | null;
  readonly totalTokens: number | null;
  readonly reported: number;
  readonly counted: number;
}

/** One point of the usage over time. */
export interface UsagePoint {
  readonly at: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedReadTokens: number | null;
  readonly cachedWriteTokens: number | null;
  readonly totalTokens: number | null;
}

/** One meter of a quota pool. */
export interface QuotaMeter {
  readonly meterId: string;
  readonly label: string;
  readonly usedPercent: number | null;
  readonly used: number | null;
  readonly limit: number | null;
  readonly unit: string | null;
  readonly window: string | null;
  readonly resetsAt: string | null;
  readonly status: string | null;
}

/** One pool of the quota. */
export interface QuotaPool {
  readonly poolId: string;
  readonly label: string;
  readonly state: string;
  readonly meters: readonly QuotaMeter[];
}

/** The quota of the account, as the bridge reported it. */
export interface QuotaSnapshot {
  readonly at: string;
  readonly sessionId: string | null;
  readonly pools: readonly QuotaPool[];
}

/** The usage of one session of the hub. */
export interface SessionUsageEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly harness: string | null;
  readonly workspacePath: string | null;
  readonly totals: UsageCounts;
  readonly series: readonly UsagePoint[];
  readonly context: { readonly used: number | null; readonly size: number | null } | null;
}

/** The usage of one Claude Code session, as its own records report it. */
export interface LocalUsageEntry {
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly lastActivityAt: string | null;
  readonly totals: UsageCounts;
  readonly totalsBasis: 'claude-code-cost-state' | 'request-records' | 'unknown';
  readonly consistent: boolean | null;
  readonly series: readonly UsagePoint[];
}

/** The records of the machine. */
export interface LocalUsageReport {
  readonly state: 'ok' | 'unavailable';
  readonly reason: string;
  readonly configDir: string;
  readonly sessions: readonly LocalUsageEntry[];
}

/** The whole board, as the api hands it out. */
export interface UsageQuotaReport {
  readonly generatedAt: string;
  readonly sessions: readonly SessionUsageEntry[];
  readonly quota: QuotaSnapshot | null;
  readonly quotaReason: string;
  readonly local: LocalUsageReport;
}

/** What is shown when a number is not there. */
export const UNKNOWN = '无法获取';

/**
 * A number of tokens, in the words of the person in front of the screen.
 *
 * The number is written out as it is: a board that rounds a number away
 * cannot be compared with the report of the source it came from.
 */
export function formatTokens(value: number | null): string {
  if (value === null) return UNKNOWN;
  return value.toLocaleString('zh-CN');
}

/** A number of tokens, in a short form for a chart. */
export function formatTokensShort(value: number | null): string {
  if (value === null) return UNKNOWN;
  if (value < 10_000) return value.toLocaleString('zh-CN');
  if (value < 100_000_000) return (value / 10_000).toFixed(1) + ' 万';
  return (value / 100_000_000).toFixed(2) + ' 亿';
}

/**
 * The counts of a session, as they are read.
 *
 * The four counts and the whole of it are shown side by side, so a person
 * can see how much of the usage was the cache.
 */
export function usageTotals(counts: UsageCounts): {
  readonly input: string;
  readonly output: string;
  readonly cachedRead: string;
  readonly cachedWrite: string;
  readonly total: string;
  readonly known: boolean;
} {
  return {
    input: formatTokens(counts.inputTokens),
    output: formatTokens(counts.outputTokens),
    cachedRead: formatTokens(counts.cachedReadTokens),
    cachedWrite: formatTokens(counts.cachedWriteTokens),
    total: formatTokens(counts.totalTokens),
    known: counts.reported > 0,
  };
}

/**
 * The note about a session whose usage is only partly known.
 *
 * A turn that carried no usage leaves the total of the session a lower
 * bound, and the board says so instead of showing it as the whole truth.
 */
export function coverageText(counts: UsageCounts): string {
  if (counts.counted === 0) return '';
  if (counts.reported === 0) {
    return counts.counted + ' 回合都没有报告用量';
  }
  if (counts.reported < counts.counted) {
    return counts.reported + ' / ' + counts.counted + ' 回合报告了用量';
  }
  return counts.counted + ' 回合都报告了用量';
}

/**
 * The length of a window, in the words of the person in front of the
 * screen.
 *
 * The source names the window as a duration of the ISO 8601: "PT5H" is five
 * hours and "P7D" is seven days.
 */
export function windowText(window: string | null): string {
  if (window === null) return UNKNOWN;
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(window.trim());
  if (match === null) return window;
  const days = match[1] === undefined ? 0 : Number(match[1]);
  const hours = match[2] === undefined ? 0 : Number(match[2]);
  const minutes = match[3] === undefined ? 0 : Number(match[3]);
  const parts: string[] = [];
  if (days > 0) parts.push(days + ' 天');
  if (hours > 0) parts.push(hours + ' 小时');
  if (minutes > 0) parts.push(minutes + ' 分钟');
  return parts.length === 0 ? window : parts.join(' ');
}

/** The state of a pool, in the words of the person in front of the screen. */
export function poolStateText(state: string): string {
  switch (state) {
    case 'available':
      return '可用';
    case 'exhausted':
      return '已用尽';
    case 'unavailable':
      return '不可用';
    default:
      return state === '' ? UNKNOWN : state;
  }
}

/** The state of a window, in the words of the person in front of the screen. */
export function meterStatusText(status: string | null): string {
  switch (status) {
    case 'ok':
      return '正常';
    case 'warning':
      return '接近上限';
    case 'exceeded':
      return '已用尽';
    default:
      return status === null || status === '' ? UNKNOWN : status;
  }
}

/** How much of a window is used, in percent. */
export function percentText(percent: number | null): string {
  if (percent === null) return UNKNOWN;
  return percent.toFixed(1) + '%';
}

/**
 * The share of a window that is used, as a number between 0 and 1.
 *
 * A window the source did not measure has no share: it is shown without a
 * bar instead of with an empty one, which would look like an unused window.
 */
export function meterShare(percent: number | null): number | null {
  if (percent === null) return null;
  return Math.max(0, Math.min(1, percent / 100));
}

/** When a window resets, in the words of the browser. */
export function resetText(resetsAt: string | null): string {
  if (resetsAt === null) return UNKNOWN;
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return resetsAt;
  return date.toLocaleString('zh-CN');
}

/**
 * The bars of the usage over time.
 *
 * Every bar is as high as its turn was against the biggest turn of the
 * session, so the shape of the usage can be read at a glance. A turn whose
 * usage is not known has no bar: it is left out instead of shown as zero.
 */
export function seriesBars(points: readonly UsagePoint[]): ReadonlyArray<{
  readonly height: number;
  readonly total: number | null;
  readonly at: string;
}> {
  const known = points.filter((point) => point.totalTokens !== null);
  const biggest = known.reduce((max, point) => Math.max(max, point.totalTokens ?? 0), 0);
  return points.map((point) => ({
    height: biggest > 0 && point.totalTokens !== null ? point.totalTokens / biggest : 0,
    total: point.totalTokens,
    at: point.at,
  }));
}

/**
 * Where the totals of a local record come from.
 *
 * The board says it, because a number without its source is a number
 * nobody can check.
 */
export function totalsBasisText(basis: LocalUsageEntry['totalsBasis']): string {
  switch (basis) {
    case 'claude-code-cost-state':
      return 'Claude Code 自报合计';
    case 'request-records':
      return '本机请求记录去重累加';
    default:
      return UNKNOWN;
  }
}

/**
 * The note about a local record whose requests do not add up.
 *
 * A transcript of another version of Claude Code may count its requests in
 * another way. The totals are the own report of Claude Code and stay; the
 * trend is only a hint then, and the board says so.
 */
export function consistencyText(entry: LocalUsageEntry): string {
  if (entry.consistent === null) return '';
  if (entry.consistent) return '';
  return '本机请求记录与 Claude Code 自报合计不一致，趋势仅供参考。';
}

/** The time of a record, in the words of the browser. */
export function timeText(value: string | null): string {
  if (value === null || value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN');
}
