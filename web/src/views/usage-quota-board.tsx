import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { listUsageQuota } from '../api';
import {
  UNKNOWN,
  consistencyText,
  coverageText,
  formatTokens,
  formatTokensShort,
  meterShare,
  meterStatusText,
  percentText,
  poolStateText,
  resetText,
  seriesBars,
  timeText,
  totalsBasisText,
  usageTotals,
  windowText,
  type LocalUsageEntry,
  type SessionUsageEntry,
  type UsageQuotaReport,
} from '../usage-quota';

/**
 * The board of the usage and the quota (#96).
 *
 * The page shows what the sessions of the hub used and how much of the
 * quota of the account is left. Every number says where it comes from: the
 * events of the sessions carry what the bridge reported, and the records of
 * Claude Code carry what Claude Code recorded itself. The two lines are
 * shown apart and are never added together.
 *
 * The page only shows. It sends nothing to the agent: it reads the report
 * the hub put together out of the events and out of the records of the
 * machine, and looking at it does not change a session.
 */

/** How often the page asks the hub for the report. */
const POLL_MS = 2500;

/** How many local records are shown at most. */
const LOCAL_ROWS = 20;

export interface UsageQuotaBoardProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** True when the hub refused the token. */
  readonly unauthorized: boolean;
}

export function UsageQuotaBoard({ token, unauthorized }: UsageQuotaBoardProps) {
  const [report, setReport] = useState<UsageQuotaReport | null>(null);
  const [sessionFilter, setSessionFilter] = useState('');
  const [notice, setNotice] = useState('');
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    if (unauthorized) return;
    try {
      setReport(await listUsageQuota(token));
      setNotice('');
      setLoaded(true);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
      setLoaded(true);
    }
  }, [token, unauthorized]);

  // The report is read once when the page opens and then again every few
  // seconds: a turn that runs while the page is open has to show up
  // without a reload.
  useEffect(() => {
    void load();
    if (unauthorized) return;
    const timer = setInterval(() => {
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load, unauthorized]);

  const sessions = report?.sessions ?? [];
  const visible = useMemo(
    () =>
      sessionFilter === ''
        ? sessions
        : sessions.filter((session) => session.sessionId === sessionFilter),
    [sessions, sessionFilter],
  );
  const local = report?.local.sessions ?? [];
  const shownLocal = local.slice(0, LOCAL_ROWS);

  return (
    <section className="usage-board" data-testid="usage-board">
      <header className="content-header">
        <h1>额度与用量</h1>
        <span className="muted">{report ? '读于 ' + timeText(report.generatedAt) : ''}</span>
      </header>
      <p className="hint">
        这里只读。token 用量按会话统计，额度与重置时间取自执行代理自己的登录态；读不到时显示「无法获取」，不显示 0。
      </p>

      {notice && <p className="error">{notice}</p>}
      {!loaded && <p className="muted">读取中…</p>}

      {loaded && (
        <>
          <QuotaCard report={report} />

          <section className="usage-block" data-testid="usage-sessions">
            <header className="content-header">
              <h2>中枢会话用量</h2>
              <span className="muted">{visible.length} 个会话</span>
            </header>
            <p className="source-note">
              口径：来自桥接事件。每回合的 token 用量取自桥接在回合结束时报告的 usage，
              合计为各回合之和；上下文窗口取自桥接的 usage_update。
            </p>
            <div className="field">
              <label htmlFor="usage-session">会话</label>
              <select
                id="usage-session"
                value={sessionFilter}
                onChange={(event) => setSessionFilter(event.target.value)}
              >
                <option value="">全部会话</option>
                {sessions.map((session) => (
                  <option key={session.sessionId} value={session.sessionId}>
                    {session.title || session.sessionId}
                  </option>
                ))}
              </select>
            </div>

            {visible.length === 0 && (
              <section className="empty-wall" data-testid="empty-usage-sessions">
                <h2>还没有会话</h2>
                <p>中枢里有了会话，这里才会有用量。</p>
              </section>
            )}

            {visible.map((session) => (
              <SessionRow key={session.sessionId} session={session} />
            ))}
          </section>

          <section className="usage-block" data-testid="usage-local">
            <header className="content-header">
              <h2>本机记录</h2>
              <span className="muted">
                {local.length} 个本机会话
                {local.length > shownLocal.length ? '（只显示最近 ' + shownLocal.length + ' 个）' : ''}
              </span>
            </header>
            <p className="source-note">
              口径：来自本机已有记录，即 Claude Code 自己写在
              {' '}
              <code>~/.claude/projects</code> 下的会话记录。合计优先取 Claude Code
              自报的 cost-state；没有自报合计时，按请求记录去重累加
              （一次 API 请求会被写成多条 assistant 记录，按 requestRef 去重）。
              这些是 Claude Code 自己的会话 id，与中枢会话不是同一个 id，因此不与上面一行相加。
            </p>
            {report !== null && report.local.state === 'unavailable' && (
              <p className="error">{report.local.reason}</p>
            )}
            {report !== null && report.local.state === 'ok' && local.length === 0 && (
              <p className="muted">本机没有可读的 Claude Code 会话记录。</p>
            )}
            {shownLocal.map((entry) => (
              <LocalRow key={entry.sessionId} entry={entry} />
            ))}
          </section>
        </>
      )}
    </section>
  );
}

/**
 * The quota of the account.
 *
 * The bridge reads it with the login it has. When nothing reported a quota,
 * the card says that it cannot get one instead of showing an empty usage.
 */
function QuotaCard({ report }: { readonly report: UsageQuotaReport | null }) {
  const quota = report?.quota ?? null;
  return (
    <section className="usage-block quota-block" data-testid="quota-card">
      <header className="content-header">
        <h2>额度</h2>
        <span className="muted">{quota ? '读于 ' + timeText(quota.at) : ''}</span>
      </header>
      <p className="source-note">
        口径：来自桥接事件。额度池与重置时间由桥接用执行代理现有的登录态读出，
        在一轮结束后写入会话事件流；看板只读取这些事件。
      </p>
      {quota === null && (
        <p className="muted" data-testid="quota-unavailable">
          无法获取{report && report.quotaReason !== '' ? '：' + report.quotaReason : ''}
        </p>
      )}
      {quota !== null && (
        <div className="quota-pools">
          {quota.pools.map((pool) => (
            <div className="quota-pool" key={pool.poolId}>
              <div className="quota-pool-head">
                <span className="quota-pool-label">{pool.label || pool.poolId}</span>
                <span className="muted">{poolStateText(pool.state)}</span>
              </div>
              {pool.meters.map((meter) => {
                const share = meterShare(meter.usedPercent);
                return (
                  <div className="quota-meter" key={pool.poolId + '/' + meter.meterId}>
                    <div className="quota-meter-head">
                      <span>{meter.label || meter.meterId}</span>
                      <span className="muted">
                        {meter.window === null ? '' : windowText(meter.window) + ' · '}
                        {percentText(meter.usedPercent)}
                      </span>
                    </div>
                    <div className="quota-bar">
                      <div
                        className="quota-fill"
                        style={{ width: share === null ? '0%' : share * 100 + '%' }}
                      />
                    </div>
                    <div className="quota-meter-foot muted">
                      <span>
                        重置：{resetText(meter.resetsAt)} · {meterStatusText(meter.status)}
                      </span>
                      {meter.used !== null && meter.limit !== null && (
                        <span>
                          {formatTokensShort(meter.used)}
                          {meter.unit === null ? '' : ' ' + meter.unit} /{' '}
                          {formatTokensShort(meter.limit)}
                          {meter.unit === null ? '' : ' ' + meter.unit}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** The usage of one session of the hub. */
function SessionRow({ session }: { readonly session: SessionUsageEntry }) {
  const totals = usageTotals(session.totals);
  const bars = seriesBars(session.series);
  const coverage = coverageText(session.totals);
  return (
    <article className="usage-row" data-testid="usage-session-row">
      <div className="session-head">
        <Link className="session-title" to={'/sessions/' + session.sessionId}>
          {session.title || session.sessionId}
        </Link>
        <span className="muted">{session.harness ?? ''}</span>
      </div>
      <dl className="usage-counts">
        <div>
          <dt>输入</dt>
          <dd>{totals.input}</dd>
        </div>
        <div>
          <dt>输出</dt>
          <dd>{totals.output}</dd>
        </div>
        <div>
          <dt>缓存读</dt>
          <dd>{totals.cachedRead}</dd>
        </div>
        <div>
          <dt>缓存写</dt>
          <dd>{totals.cachedWrite}</dd>
        </div>
        <div>
          <dt>合计</dt>
          <dd>{totals.total}</dd>
        </div>
      </dl>
      {coverage !== '' && <p className="muted">{coverage}</p>}
      {session.context !== null && (
        <p className="muted">
          上下文窗口：{formatTokens(session.context.used)} / {formatTokens(session.context.size)}
        </p>
      )}
      {bars.length > 0 && (
        <div className="usage-series" data-testid="usage-series">
          {bars.map((bar, index) => (
            <span
              className="usage-bar"
              key={session.sessionId + '#' + String(index)}
              style={{ height: Math.max(2, Math.round(bar.height * 40)) + 'px' }}
              title={bar.at + '：' + (bar.total === null ? UNKNOWN : formatTokens(bar.total))}
            />
          ))}
        </div>
      )}
    </article>
  );
}

/** The usage of one Claude Code session, as its own records report it. */
function LocalRow({ entry }: { readonly entry: LocalUsageEntry }) {
  const totals = usageTotals(entry.totals);
  const bars = seriesBars(entry.series);
  const note = consistencyText(entry);
  return (
    <article className="usage-row" data-testid="usage-local-row">
      <div className="session-head">
        <span className="session-title">{entry.sessionId}</span>
        <span className="muted">{timeText(entry.lastActivityAt)}</span>
      </div>
      <p className="session-path">{entry.cwd ?? '工作目录未知'}</p>
      <dl className="usage-counts">
        <div>
          <dt>输入</dt>
          <dd>{totals.input}</dd>
        </div>
        <div>
          <dt>输出</dt>
          <dd>{totals.output}</dd>
        </div>
        <div>
          <dt>缓存读</dt>
          <dd>{totals.cachedRead}</dd>
        </div>
        <div>
          <dt>缓存写</dt>
          <dd>{totals.cachedWrite}</dd>
        </div>
        <div>
          <dt>合计</dt>
          <dd>{totals.total}</dd>
        </div>
      </dl>
      <p className="muted">口径：{totalsBasisText(entry.totalsBasis)}</p>
      {note !== '' && <p className="muted">{note}</p>}
      {bars.length > 0 && (
        <div className="usage-series" data-testid="usage-local-series">
          {bars.map((bar, index) => (
            <span
              className="usage-bar"
              key={entry.sessionId + '#' + String(index)}
              style={{ height: Math.max(2, Math.round(bar.height * 40)) + 'px' }}
              title={bar.at + '：' + (bar.total === null ? UNKNOWN : formatTokens(bar.total))}
            />
          ))}
        </div>
      )}
    </article>
  );
}
