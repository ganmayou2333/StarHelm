import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import './styles.css';
import { ApiError, hubErrorText, listSessions, type ExitEvidence, type SessionRow } from './api';
import { LEGACY_TODO_ROUTES, NAV_ITEMS, TODO_ROUTE } from './routes';
import { ReminderWatcher } from './reminder-watcher';
import { TodoCenter } from './views/todo-center';
import { UsageQuotaBoard } from './views/usage-quota-board';
import { SessionDetail } from './views/session-detail';
import { SessionWall } from './views/session-wall';

/**
 * The shell of the hub.
 *
 * The shell is always there: the navigation and the routes are rendered
 * from the first paint, so opening the hub shows the session wall even
 * before the token was entered. The token only gates the data.
 *
 * The routes are the ones of the hub: the wall at the root, the todo
 * centre under /todos, the board of the usage and the quota under /usage,
 * and the detail page of a session under /sessions/<id>. The routes that
 * used to show the things that wait lead to the todo centre, so a request
 * that waits is in one interface only. The host answers a deep link with
 * the application document, so a link that is opened again comes back to
 * the same place.
 */

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'error';

/** The bearer token is kept in the browser only; the hub never sees it twice. */
const TOKEN_KEY = 'starhelm.hub.token';

function projectOf(session: SessionRow): string {
  if (session.workspace_mode === 'directory') return session.workspace_path ?? '';
  return session.workspace_repo_path ?? session.workspace_path ?? '';
}

function SessionNavigation({ sessions }: { sessions: readonly SessionRow[] }) {
  const [showHistory, setShowHistory] = useState(false);
  const projects = new Map<string, SessionRow[]>();
  for (const session of sessions) {
    const project = projectOf(session);
    const entries = projects.get(project);
    if (entries) entries.push(session);
    else projects.set(project, [session]);
  }
  if (sessions.length === 0) return null;

  return (
    <section className="app-history" aria-label="项目和会话" data-show-history={showHistory}>
      <button className="button history-toggle" type="button" aria-expanded={showHistory}
        aria-controls="project-sessions" onClick={() => setShowHistory((shown) => !shown)}>
        {showHistory ? '收起项目会话' : '查看项目会话'}
      </button>
      <div className="project-sessions" id="project-sessions">
        <h2>项目</h2>
        {[...projects].map(([project, entries]) => (
          <details key={project} open>
            <summary title={project}>{project.split(/[\\/]/).filter(Boolean).at(-1) || '无项目'}</summary>
            <ul>
              {entries.map((entry) => (
                <li key={entry.id}>
                  <NavLink className="project-session-link" to={'/sessions/' + entry.id} end
                    onClick={() => setShowHistory(false)} title={entry.title || '未命名会话'}>
                    {entry.title || '未命名会话'}
                  </NavLink>
                </li>
              ))}
            </ul>
          </details>
        ))}
      </div>
    </section>
  );
}

function storedToken(): string {
  try {
    return window.localStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

function App() {
  const [token, setToken] = useState<string>(storedToken);
  const [draft, setDraft] = useState<string>('');
  const [state, setState] = useState<LoadState>('loading');
  const [detail, setDetail] = useState<string>('');
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [defaultRepo, setDefaultRepo] = useState<string>('');
  const [blockers, setBlockers] = useState<ExitEvidence[]>([]);
  const [retrying, setRetrying] = useState(false);
  // A response may write the connection, the sessions or the token state only
  // when it belongs to the current token and is newer than every response
  // already applied. A slow poll therefore still recovers the page, while an
  // older refusal, 401 or empty list never replaces a newer applied result.
  const requestSeq = useRef(0);
  const appliedSeq = useRef(0);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const load = useCallback(async (value: string, silent = false) => {
    const seq = ++requestSeq.current;
    if (!silent) setState('loading');
    const canApply = (): boolean => seq > appliedSeq.current && value === tokenRef.current;
    try {
      const body = await listSessions(value);
      if (!canApply()) return;
      appliedSeq.current = seq;
      setSessions(body.sessions);
      setDefaultRepo(body.defaults.repoPath ?? '');
      setBlockers(body.blockers);
      setDetail('');
      setState('ready');
    } catch (error) {
      if (!canApply()) return;
      appliedSeq.current = seq;
      if (error instanceof ApiError && error.status === 401) {
        setState('unauthorized');
        return;
      }
      setDetail(hubErrorText(error));
      setState('error');
    }
  }, []);

  useEffect(() => {
    void load(token);
  }, [load, token]);

  // The wall is read again every few seconds: a gate that is raised
  // while the page is open has to show up without a reload, or the
  // person does not know that the hub is blocked.
  useEffect(() => {
    if (token === '') return;
    const timer = setInterval(() => {
      void load(token, true);
    }, 2500);
    return () => clearInterval(timer);
  }, [load, token]);

  /**
   * Tries the hub again without dropping the sessions that were read before.
   *
   * The poll keeps running on its own; this button lets the person ask right
   * away when the hub came back.
   */
  async function retry(): Promise<void> {
    if (retrying) return;
    setRetrying(true);
    try {
      await load(token, true);
    } finally {
      setRetrying(false);
    }
  }

  function connect(event: FormEvent) {
    event.preventDefault();
    const value = draft.trim();
    if (value === '') return;
    try {
      window.localStorage.setItem(TOKEN_KEY, value);
    } catch {
      // A browser without storage still works for this tab.
    }
    setToken(value);
  }

  return (
    <BrowserRouter>
      <div className="app">
        <ReminderWatcher token={token} unauthorized={state === 'unauthorized'} />
        <aside className="sidebar">
          <div className="brand"><span className="brand-mark" aria-hidden="true" />星枢</div>
          <nav className="nav" aria-label="星枢导航">
            {NAV_ITEMS.map((item) => (
              <NavLink key={item.path} className="nav-item" to={item.path} end={item.end}>
                {item.label}
              </NavLink>
            ))}
          </nav>
          {state === 'ready' && <SessionNavigation sessions={sessions} />}
          <p className="sidebar-note">
            <span className="hub-indicator" data-connected={state === 'ready'} aria-hidden="true" />
            {state === 'ready' ? '本机 Hub 已连接' : state === 'loading' ? '正在连接本机 Hub' : '本机 Hub 未连接'}
          </p>
        </aside>

        <main className="content">
          {state === 'unauthorized' && (
            <form className="token-panel" onSubmit={connect}>
              <p>
              粘贴本机 <code>~/.starhelm/hub.token</code> 中的令牌以连接星枢。
              </p>
              <div className="token-row">
                <input
                type="password"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder="hub token"
                  aria-label="hub token"
                  autoComplete="off"
                  spellCheck={false}
                />
                <button className="button" type="submit">
                  连接
                </button>
              </div>
            </form>
          )}

          {state === 'error' && (
            <div className="hub-offline" data-testid="hub-offline" role="alert">
              <p className="error">{detail}</p>
              <p className="muted">
                {sessions.length > 0
                  ? '下面保留的是上一次读到的会话，可能不是最新。'
                  : '连接恢复后这里会显示会话。'}
                点「重试」再连一次。
              </p>
              <div className="form-actions">
                <button className="button" type="button" disabled={retrying} onClick={() => void retry()}>
                  {retrying ? '重试中…' : '重试'}
                </button>
              </div>
            </div>
          )}
          {state === 'loading' && <p className="muted">读取中…</p>}

          <Routes>
            <Route
              path="/"
              element={
                <SessionWall
                  token={token}
                  sessions={sessions}
                  defaultRepo={defaultRepo}
                  onChanged={() => void load(token, true)}
                  loading={state === 'loading'}
                  ready={state === 'ready'}
                  unauthorized={state === 'unauthorized'}
                  blockers={blockers}
                />
              }
            />
            <Route
              path={TODO_ROUTE}
              element={
                <TodoCenter
                  token={token}
                  unauthorized={state === 'unauthorized'}
                />
              }
            />
            <Route
              path="/usage"
              element={
                <UsageQuotaBoard
                  token={token}
                  unauthorized={state === 'unauthorized'}
                />
              }
            />
            {LEGACY_TODO_ROUTES.map((path) => (
              <Route key={path} path={path} element={<Navigate to={TODO_ROUTE} replace />} />
            ))}
            <Route
              path="/sessions/:sessionId"
              element={
                <SessionDetail
                  token={token}
                  onChanged={() => void load(token, true)}
                />
              }
            />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<App />);
}
