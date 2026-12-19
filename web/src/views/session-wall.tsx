import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { acknowledgeExit, createSession, type ExitEvidence, type SessionRow, type WorkspaceMode } from '../api';
import { describeBlockerSession, describeExitMode, statusText } from '../session-events';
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
  readonly ready: boolean;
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

export function SessionWall({
  token,
  sessions,
  defaultRepo,
  onChanged,
  loading,
  ready,
  unauthorized,
  blockers,
}: SessionWallProps) {
  const navigate = useNavigate();
  const mounted = useRef(false);
  const submitting = useRef(false);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<WorkspaceMode>('worktree');
  const [repoPath, setRepoPath] = useState<string | null>(null);
  const [directoryPath, setDirectoryPath] = useState('');
  const [notice, setNotice] = useState('');
  // The blocker that is being handled right now, and what went wrong.
  const [handling, setHandling] = useState('');
  const [blockerNotice, setBlockerNotice] = useState('');

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const repository = repoPath ?? defaultRepo;
  const location = mode === 'worktree' ? repository : directoryPath;
  const canCreate = ready && blockers.length === 0;

  async function create(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (submitting.current || !canCreate || !location.trim()) return;
    submitting.current = true;
    setCreating(true);
    setNotice('');
    try {
      const { session } = await createSession(token, mode === 'worktree'
        ? { title: title.trim(), workspaceMode: mode, repoPath: repository.trim() }
        : { title: title.trim(), workspaceMode: mode, directoryPath: directoryPath.trim() });
      onChanged();
      if (mounted.current) navigate('/sessions/' + session.id);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      submitting.current = false;
      setCreating(false);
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
        <h1>Agent 会话</h1>
      </header>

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

      <form className="agent-create" onSubmit={(event) => void create(event)} aria-labelledby="agent-create-title">
        <header className="agent-section-heading">
          <h2 id="agent-create-title">新建会话</h2>
          <span className="agent-provider">Claude Code</span>
        </header>
        <fieldset disabled={!canCreate || creating}>
          <legend className="sr-only">会话工作区</legend>
          <div className="agent-create-grid">
            <div className="field agent-location">
              <label htmlFor="session-location">{mode === 'worktree' ? 'Git 仓库路径' : '本地目录路径'}</label>
              <input id="session-location" required value={location}
                onChange={(event) => mode === 'worktree' ? setRepoPath(event.target.value) : setDirectoryPath(event.target.value)}
                placeholder="C:\\Projects\\my-project" autoComplete="off" spellCheck={false} />
            </div>
            <div className="field">
              <label htmlFor="session-mode">工作区模式</label>
              <select id="session-mode" value={mode} onChange={(event) => setMode(event.target.value as WorkspaceMode)}>
                <option value="worktree">独立工作树</option>
                <option value="directory">普通目录</option>
              </select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="session-title">会话名称 <span className="muted">（选填）</span></label>
            <input
              id="session-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：修复登录页"
              autoComplete="off"
            />
          </div>
          <div className="form-actions">
            <button className="button button-primary" type="submit" disabled={!location.trim() || !canCreate || creating}>
              {creating ? '正在创建…' : '创建会话'}
            </button>
            <span className="muted">{mode === 'worktree' ? '从仓库创建独立工作树。' : 'Agent 将在所选目录中工作。'}</span>
          </div>
        </fieldset>
        {notice && <p className="error" role="alert">{notice}</p>}
      </form>

      <section className="agent-recent" aria-labelledby="agent-recent-title">
        <h2 id="agent-recent-title">最近会话</h2>
        {sessions.length === 0 ? (
          <div className="empty-wall" data-testid="empty-session-wall">
            <p>{unauthorized ? '连接后查看会话' : loading ? '正在读取会话…' : ready ? '还没有会话' : '无法读取会话'}</p>
          </div>
        ) : (
          <ul className="sessions">
            {sessions.map((session) => (
              <li key={session.id}>
                <div className="session-head">
                  <Link className="session-title" to={'/sessions/' + session.id}>
                    {session.title || '未命名会话'}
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
                  <span className={'status-badge status-' + session.status}>{statusText(session.status)}</span>
                  <DeleteSession token={token} sessionId={session.id} onDeleted={onChanged} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
