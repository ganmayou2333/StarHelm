import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { acknowledgeExit, type ExitEvidence, type SessionRow } from '../api';
import { describeBlockerSession, describeExitMode, statusText } from '../session-events';
import { DeleteSession } from './delete-session';
import { InstructionComposer } from './instruction-composer';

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
   * True when the hub cannot be reached right now.
   *
   * The wall then says so instead of showing an empty wall that would look
   * like there are no sessions at all.
   */
  readonly offline: boolean;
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
  offline,
  blockers,
}: SessionWallProps) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<WorkspaceMode>('worktree');
  const [repoPath, setRepoPath] = useState('');
  const [directoryPath, setDirectoryPath] = useState('');
  const [notice, setNotice] = useState('');
  // The blocker that is being handled right now, and what went wrong.
  const [handling, setHandling] = useState('');
  const [blockerNotice, setBlockerNotice] = useState('');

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

  /**
   * Marks the exit of a session as handled.
   *
   * The gate is lifted by the person and not by the hub: an exit that was
   * never confirmed may only be taken away when somebody says that the
   * harness is gone. The blocker of a session that was deleted is handled
   * here as well - the evidence is what is acknowledged, not the session.
   */
  async function handle(sessionId: string): Promise<void> {
    setHandling(sessionId);
    setBlockerNotice('');
    try {
      await acknowledgeExit(token, sessionId);
      onChanged();
    } catch (error) {
      setBlockerNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setHandling('');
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

      <section className="instruction-panel" data-testid="wall-instruction">
        <h2>发指令</h2>
        <p className="hint">选一个会话，把一句话发过去。窄屏上也是这一条路。</p>
        <InstructionComposer
          token={token}
          sessions={sessions.map((session) => ({ id: session.id, title: session.title }))}
          hint="这一轮的结果会出现在会话的事件流里。"
        />
      </section>

      {blockers.length > 0 && (
        <div className="blocker" data-testid="exit-blocker">
          <p>
            有 {blockers.length} 个会话的退出没有确认。harness 可能还在它的工作区里，处理完之前不能新建会话。
          </p>
          <ul>
            {blockers.map((blocker) => {
              const exists = sessions.some((session) => session.id === blocker.sessionId);
              return (
                <li key={blocker.sessionId}>
                  {exists ? (
                    <Link to={'/sessions/' + blocker.sessionId}>{blocker.sessionId}</Link>
                  ) : (
                    <span>{blocker.sessionId}</span>
                  )}
                  <span className="muted">
                    {describeExitMode(blocker.mode)} · {blocker.reason}
                    {describeBlockerSession(exists)}
                  </span>
                  <button
                    className="button button-quiet"
                    type="button"
                    disabled={handling !== ''}
                    onClick={() => void handle(blocker.sessionId)}
                  >
                    {handling === blocker.sessionId ? '处理中…' : '标记为已处理'}
                  </button>
                </li>
              );
            })}
          </ul>
          {blockerNotice && <p className="error">{blockerNotice}</p>}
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
          {offline ? (
            <>
              <h2>中枢没有响应</h2>
              <p>会话列表现在读不到。中枢可能没有启动，或者网络断了。</p>
            </>
          ) : (
            <>
              <h2>还没有会话</h2>
              <p>中枢已经就绪。新建一个会话，它会在自己的工作树里开始。</p>
            </>
          )}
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
