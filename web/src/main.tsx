import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { FormEvent } from 'react';
import './styles.css';

interface Session {
  id: string;
  title: string;
  status: string;
}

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

/**
 * The session wall.
 *
 * The shell is always there: the navigation, the Sessions header and the
 * empty wall are rendered from the first paint, so opening the hub shows the
 * wall even before the token was entered. The token only gates the data.
 */
function App() {
  const [token, setToken] = useState<string>(storedToken);
  const [draft, setDraft] = useState<string>('');
  const [state, setState] = useState<LoadState>('loading');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [detail, setDetail] = useState<string>('');

  const load = useCallback(async (value: string) => {
    setState('loading');
    try {
      const response = await fetch('/api/sessions', {
        headers: value ? { authorization: 'Bearer ' + value } : {},
      });
      if (response.status === 401) {
        setState('unauthorized');
        return;
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const body = (await response.json()) as { sessions?: Session[] };
      setSessions(Array.isArray(body.sessions) ? body.sessions : []);
      setState('ready');
    } catch (error) {
      setDetail(error instanceof Error ? error.message : String(error));
      setState('error');
    }
  }, []);

  useEffect(() => {
    void load(token);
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
    <div className="app">
      <aside className="sidebar">
        <div className="brand">星枢</div>
        <nav className="nav">
          <span className="nav-item nav-item-active">Sessions</span>
          {NAV_PLACEHOLDERS.map((item) => (
            <span className="nav-item nav-item-disabled" key={item} title="尚未开放">
              {item}
            </span>
          ))}
        </nav>
        <p className="sidebar-note">M0 地基 · 尚未接入任何 harness</p>
      </aside>

      <main className="content">
        <header className="content-header">
          <h1>Sessions</h1>
          <button className="button" type="button" disabled title="M1 开放">
            新建会话
          </button>
        </header>
        <p className="hint">新建会话在 M1 开放。M0 只提供会话墙的空态与导航骨架。</p>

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

        {state === 'error' && <p className="error">无法连接中枢：{detail}</p>}
        {state === 'loading' && <p className="muted">读取中…</p>}

        {sessions.length === 0 ? (
          <section className="empty-wall" data-testid="empty-session-wall">
            <h2>还没有会话</h2>
            <p>中枢已经就绪。M1 之后，会话会出现在这里。</p>
          </section>
        ) : (
          <ul className="sessions">
            {sessions.map((session) => (
              <li key={session.id}>
                <span className="session-title">{session.title || session.id}</span>
                <span className="session-status">{session.status}</span>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<App />);
}
