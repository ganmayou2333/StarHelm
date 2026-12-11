import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { FormEvent } from 'react';
import './styles.css';

interface Session {
  id: string;
  title: string;
  status: string;
  workspace_path: string | null;
  workspace_mode: string | null;
  workspace_branch: string | null;
}

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'error';

/** The two workspace modes of the hub (M1-4). */
type WorkspaceMode = 'worktree' | 'directory';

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
  const [defaultRepo, setDefaultRepo] = useState<string>('');
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState<string>('');
  const [mode, setMode] = useState<WorkspaceMode>('worktree');
  const [location, setLocation] = useState<string>('');
  const [notice, setNotice] = useState<string>('');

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
      const body = (await response.json()) as {
        sessions?: Session[];
        defaults?: { repoPath?: string | null };
      };
      setSessions(Array.isArray(body.sessions) ? body.sessions : []);
      const repo = body.defaults?.repoPath ?? '';
      setDefaultRepo(repo);
      // The path field starts empty: the repository of the hub is only a
      // suggestion, and a typed path is never overwritten.
      setLocation((current) => (current.trim() === '' ? repo : current));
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

  /**
   * Creates a session with the workspace that was chosen.
   *
   * The default is a work tree of the named repository; a plain directory is
   * the second mode and it is marked as such on the wall.
   */
  async function create(event: FormEvent) {
    event.preventDefault();
    setNotice('');
    const payload: Record<string, unknown> = { title: title.trim(), workspaceMode: mode };
    if (mode === 'worktree') {
      payload.repoPath = location.trim();
    } else {
      payload.directoryPath = location.trim();
    }
    try {
      const response = await fetch('/api/sessions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const parsed = (await response.json()) as { message?: string };
      if (!response.ok) {
        setNotice(parsed.message ?? 'HTTP ' + response.status);
        return;
      }
      setCreating(false);
      setTitle('');
      await load(token);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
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
          <button
            className="button"
            type="button"
            onClick={() => setCreating((open) => !open)}
            disabled={state !== 'ready'}
          >
            新建会话
          </button>
        </header>
        <p className="hint">
          新建会话默认在自己的工作树里开始；要让它在一个已有目录里工作，可以改用普通目录模式。
        </p>

        {creating && (
          <form className="create-form" onSubmit={create}>
            <div className="field">
              <label htmlFor="session-title">标题</label>
              <input
                id="session-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="这次会话做什么"
                autoComplete="off"
              />
            </div>
            <div className="field">
              <label htmlFor="session-mode">工作区</label>
              <select
                id="session-mode"
                value={mode}
                onChange={(event) => setMode(event.target.value as WorkspaceMode)}
              >
                <option value="worktree">工作树（独立，互不影响）</option>
                <option value="directory">普通目录（已有目录）</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="session-location">
                {mode === 'worktree' ? '仓库路径' : '目录路径'}
              </label>
              <input
                id="session-location"
                value={location}
                onChange={(event) => setLocation(event.target.value)}
                placeholder={mode === 'worktree' ? '要切开工作树的仓库' : '会话要工作的目录'}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <div className="form-actions">
              <button className="button" type="submit">
                创建
              </button>
              <button className="button button-quiet" type="button" onClick={() => setCreating(false)}>
                取消
              </button>
              {defaultRepo && (
                <span className="muted">中枢默认仓库：{defaultRepo}</span>
              )}
            </div>
            {notice && <p className="error">{notice}</p>}
          </form>
        )}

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
            <p>中枢已经就绪。新建一个会话，它会在自己的工作树里开始。</p>
          </section>
        ) : (
          <ul className="sessions">
            {sessions.map((session) => (
              <li key={session.id}>
                <div className="session-head">
                  <span className="session-title">{session.title || session.id}</span>
                  <span
                    className={
                      'workspace-badge' +
                      (session.workspace_mode === 'directory' ? ' workspace-badge-plain' : '')
                    }
                    title={session.workspace_path ?? '未设置工作区'}
                  >
                    {session.workspace_mode === 'directory' ? '普通目录' : '工作树'}
                  </span>
                </div>
                <div className="session-head">
                  <span className="session-path">{session.workspace_path ?? '未设置工作区'}</span>
                  <span className="session-status">{session.status}</span>
                </div>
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
