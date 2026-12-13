import { useCallback, useEffect, useState, type FormEvent } from 'react';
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

/** The navigation of the later milestones; M0 only marks the places. */
const NAV_PLACEHOLDERS = ['Workspaces', 'Providers', 'Tasks', 'Settings'];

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

  const load = useCallback(async (value: string, silent = false) => {
    if (!silent) setState('loading');
    try {
      const body = await listSessions(value);
      setSessions(body.sessions);
      setDefaultRepo(body.defaults.repoPath ?? '');
      setBlockers(body.blockers);
      setState('ready');
    } catch (error) {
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
          <div className="brand">星枢</div>
          <nav className="nav">
            {NAV_ITEMS.map((item) => (
              <NavLink key={item.path} className="nav-item" to={item.path} end={item.end}>
                {item.label}
              </NavLink>
            ))}
            {NAV_PLACEHOLDERS.map((item) => (
              <span className="nav-item nav-item-disabled" key={item} title="尚未开放">
                {item}
              </span>
            ))}
          </nav>
          <p className="sidebar-note">M1 · 会话、事件流与工作区</p>
        </aside>

        <main className="content">
          {state === 'unauthorized' && (
            <form className="token-panel" onSubmit={connect}>
              <p>
                这个中枢需要本地令牌。把 <code>~/.starhelm/hub.token</code> 里的内容粘贴到下面。
              </p>
              <div className="token-row">
                <input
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
            <div className="hub-banner" data-testid="hub-offline">
              <p className="error">{detail}</p>
              <p className="muted">
                中枢可能没有启动，或者网络断了。下面看到的可能是上一次读到的内容；点「重试」再连一次。
              </p>
              <button className="button" type="button" onClick={() => void load(token)}>
                重试
              </button>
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
                  onChanged={() => void load(token)}
                  loading={state === 'loading'}
                  unauthorized={state === 'unauthorized'}
                  offline={state === 'error'}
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
                  onChanged={() => void load(token)}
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
