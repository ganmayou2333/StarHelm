import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { listPermissionRequests } from '../api';
import {
  filterPermissionEntries,
  toPermissionEntry,
  type PermissionEntry,
} from '../permission-requests';

/**
 * The centre of the permissions (#95).
 *
 * The page shows the permission requests of every session in one place: the
 * session they belong to, when they happened, what the agent asked for, the
 * choices it offered and what the hub decided.
 *
 * The page only shows. It does not approve and it does not refuse: the hub
 * answers the requests the way it always did, and this page is the place
 * where a person can see that it did.
 */

/** How often the page asks the hub for the requests it has not seen. */
const POLL_MS = 2500;

export interface PermissionCenterProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** True when the hub refused the token. */
  readonly unauthorized: boolean;
}

/** The decisions the list may be filtered by. */
const DECISION_FILTERS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: '', label: '全部决定' },
  { value: 'selected_once', label: '一次性放行' },
  { value: 'selected_always', label: '持久授权' },
  { value: 'cancelled', label: '没有放行' },
  { value: 'pending', label: '还没有回答' },
];

export function PermissionCenter({ token, unauthorized }: PermissionCenterProps) {
  const [entries, setEntries] = useState<PermissionEntry[]>([]);
  const [sessions, setSessions] = useState<ReadonlyArray<{ id: string; title: string }>>([]);
  const [sessionFilter, setSessionFilter] = useState('');
  const [decisionFilter, setDecisionFilter] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    if (unauthorized) return;
    try {
      const body = await listPermissionRequests(token);
      setEntries(body.requests.map((entry) => toPermissionEntry(entry)));
      setSessions(body.sessions);
      setNotice('');
      setLoaded(true);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
      setLoaded(true);
    }
  }, [token, unauthorized]);

  // The list is read once when the page opens and then again every few
  // seconds: a request that is made while the page is open has to show up
  // without a reload.
  useEffect(() => {
    void load();
    if (unauthorized) return;
    const timer = setInterval(() => {
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load, unauthorized]);

  const visible = useMemo(
    () => filterPermissionEntries(entries, { sessionId: sessionFilter, decision: decisionFilter }),
    [entries, sessionFilter, decisionFilter],
  );

  return (
    <section className="permission-center" data-testid="permission-center">
      <header className="content-header">
        <h1>权限请求</h1>
        <span className="muted">{visible.length} 条</span>
      </header>
      <p className="hint">
        这里集中列出所有会话收到的权限请求。请求仍由中枢按一次性放行，这里只展示，不做批准或拒绝。
      </p>

      <div className="permission-filters">
        <div className="field">
          <label htmlFor="permission-session">会话</label>
          <select
            id="permission-session"
            value={sessionFilter}
            onChange={(event) => setSessionFilter(event.target.value)}
          >
            <option value="">全部会话</option>
            {sessions.map((session) => (
              <option key={session.id} value={session.id}>
                {session.title || session.id}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="permission-decision">决定</label>
          <select
            id="permission-decision"
            value={decisionFilter}
            onChange={(event) => setDecisionFilter(event.target.value)}
          >
            {DECISION_FILTERS.map((filter) => (
              <option key={filter.value} value={filter.value}>
                {filter.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {notice && <p className="error">{notice}</p>}
      {!loaded && <p className="muted">读取中…</p>}
      {loaded && visible.length === 0 && (
        <section className="empty-wall" data-testid="empty-permission-center">
          <h2>还没有权限请求</h2>
          <p>中枢会在这里集中列出各会话收到的权限请求。</p>
        </section>
      )}

      {visible.length > 0 && (
        <ul className="permission-list">
          {visible.map((entry) => (
            <li key={entry.key} className="permission-item" data-testid="permission-item">
              <div className="session-head">
                <Link className="session-title" to={'/sessions/' + entry.sessionId}>
                  {entry.sessionTitle || entry.sessionId}
                </Link>
                <span className="stream-time">{formatTime(entry.at)}</span>
              </div>
              <div className="permission-tool">{entry.tool}</div>
              {entry.detail !== '' && <div className="session-path">{entry.detail}</div>}
              {entry.options.length > 0 && (
                <div className="muted">执行代理给出的选项：{optionsLine(entry)}</div>
              )}
              <div className="permission-decision">{entry.decision}</div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The choices of the agent, in one line. */
function optionsLine(entry: PermissionEntry): string {
  return entry.options
    .map((option) => {
      const name = option.name !== '' ? option.name : option.optionId;
      if (name === '') return '';
      return option.kind === '' ? name : name + '（' + option.kind + '）';
    })
    .filter((text) => text !== '')
    .join('、');
}

/** The time of a request, in the words of the browser. */
function formatTime(value: string): string {
  if (value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}
