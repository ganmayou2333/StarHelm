import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { ExitEvidence, SessionRow } from '../api';
import { describeExitMode, statusText } from '../session-events';
import { DeleteSession } from './delete-session';

/**
 * The session wall (M1-4, M1-5).
 *
 * The wall is the way into a session: every session has a link to its
 * detail page, and the detail page is where the events, the stop and the
 * delete live.
 *
 * The form that creates a session keeps one field per kind of workspace. A
 * repository path and a directory path are not the same thing, and a form
 * that carries one into the other asks the hub for something it cannot do.
 */

export interface SessionWallProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** The sessions of the hub. */
  readonly sessions: readonly SessionRow[];
  /** The repository the hub cuts its work trees from. */
  readonly defaultRepo: string;
  /** Called when the wall has to be read again. */
  readonly onChanged: () => void;
  /** True while the hub is being read. */
  readonly loading: boolean;
  /** True when the hub refused the token. */
  readonly unauthorized: boolean;
  /**
   * The exits that were never confirmed.
   *
   * They block the new sessions: a harness that did not go away may still
   * be working in the workspace of a session that is over.
   */
  readonly blockers: readonly ExitEvidence[];
}

/** The two workspace modes of the hub (M1-4). */
type WorkspaceMode = 'worktree' | 'directory';

export function SessionWall({
  token,
  sessions,
  defaultRepo,
  onChanged,
  loading,
  unauthorized,
  blockers,
}: SessionWallProps) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<WorkspaceMode>('worktree');
  const [repoPath, setRepoPath] = useState('');
  const [directoryPath, setDirectoryPath] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    // The repository of the hub is only a suggestion: a path that was typed
    // is never overwritten.
    setRepoPath((current) => (current.trim() === '' ? defaultRepo : current));
  }, [defaultRepo]);

  function changeMode(next: WorkspaceMode): void {
    setMode(next);
    // The two kinds of workspace keep their own path; switching the mode
    // never carries one into the other.
    if (next === 'worktree' && repoPath.trim() === '') setRepoPath(defaultRepo);
  }

  async function create(event: FormEvent): Promise<void> {
    event.preventDefault();
    setNotice('');
    const payload: Record<string, unknown> = { title: title.trim(), workspaceMode: mode };
    if (mode === 'worktree') {
      payload.repoPath = repoPath.trim();
    } else {
      payload.directoryPath = directoryPath.trim();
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
      onChanged();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <>
      <header className="content-header">
        <h1>Sessions</h1>
        <button
          className="button"
          type="button"
          onClick={() => setCreating((open) => !open)}
          disabled={loading || unauthorized || blockers.length > 0}
        >
          新建会话
        </button>
      </header>
      <p className="hint">
        新建会话默认在自己的工作树里开始；要让它在一个已有目录里工作，可以改用普通目录模式。
      </p>

      {blockers.length > 0 && (
        <div className="blocker" data-testid="exit-blocker">
          <p>
            有 {blockers.length} 个会话的退出没有确认。harness 可能还在它的工作区里，处理完之前不能新建会话。
          </p>
          <ul>
            {blockers.map((blocker) => (
              <li key={blocker.sessionId}>
                <Link to={'/sessions/' + blocker.sessionId}>{blocker.sessionId}</Link>
                <span className="muted">
                  {describeExitMode(blocker.mode)} · {blocker.reason}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {creating && (
        <form className="create-form" onSubmit={(event) => void create(event)}>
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
              onChange={(event) => changeMode(event.target.value as WorkspaceMode)}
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
              value={mode === 'worktree' ? repoPath : directoryPath}
              onChange={(event) =>
                mode === 'worktree' ? setRepoPath(event.target.value) : setDirectoryPath(event.target.value)
              }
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
            {defaultRepo && <span className="muted">中枢默认仓库：{defaultRepo}</span>}
          </div>
          {notice && <p className="error">{notice}</p>}
        </form>
      )}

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
                <Link className="session-title" to={'/sessions/' + session.id}>
                  {session.title || session.id}
                </Link>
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
              <div className="session-path">{session.workspace_path ?? '未设置工作区'}</div>
              <div className="session-foot">
                <span className="session-status">{statusText(session.status)}</span>
                <Link className="button button-quiet" to={'/sessions/' + session.id}>
                  详情
                </Link>
                <DeleteSession token={token} sessionId={session.id} onDeleted={onChanged} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
