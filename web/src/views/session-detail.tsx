import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  acknowledgeExit,
  getSession,
  getSessionEvents,
  openWorkspace,
  promptSession,
  startSession,
  stopSession,
  switchWorkspace,
  type ExitEvidence,
  type RecyclePolicy,
  type SessionRow,
  type WorkspaceMode,
  type WorkspaceView,
} from '../api';
import {
  describeExitConfirmation,
  describeExitMode,
  describeReason,
  isAliveStatus,
  mergeStreamItems,
  statusAfterEvent,
  statusText,
  toStreamItem,
  type SessionEvent,
  type StreamItem,
} from '../session-events';
import { canSwitchWorkspace, workspaceFormValues } from '../workspace-form';
import { DeleteSession } from './delete-session';

/**
 * The detail page of a session (M1-5).
 *
 * The page shows the event stream of the session as it happens: the
 * messages, the tool calls and the permission requests of the harness. The
 * stream is read from the hub in two ways at once - the websocket carries
 * the events as they come, and the http replay carries the ones that
 * happened before. A page that is opened again shows the whole stream, not
 * only the part that came after it was opened.
 *
 * The actions of the page are the ones of the card: stop the session,
 * delete it, open the work tree of the session. A stop that is already on
 * its way is not sent twice.
 */

/** How often the page asks the hub for the events it has not seen. */
const POLL_MS = 2500;

export interface SessionDetailProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** Called when the hub has to be read again. */
  readonly onChanged?: () => void;
}

export function SessionDetail({ token, onChanged }: SessionDetailProps) {
  const params = useParams();
  const sessionId = params.sessionId ?? '';
  const navigate = useNavigate();

  const [session, setSession] = useState<SessionRow | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceView | null>(null);
  const [exit, setExit] = useState<ExitEvidence | null>(null);
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState('');
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState('');
  const [stopping, setStopping] = useState(false);
  const [promptText, setPromptText] = useState('');

  // The number of the last event the page has seen. It is the cursor of the
  // websocket subscription and of the poll.
  const cursor = useRef(0);
  // A stop that is on its way must not be sent again.
  const stoppingRef = useRef(false);

  const append = useCallback((incoming: readonly SessionEvent[]) => {
    if (incoming.length === 0) return;
    setEvents((current) => {
      const known = new Set(current.map((entry) => entry.seq));
      const fresh = incoming
        .filter((entry) => !known.has(entry.seq))
        .sort((left, right) => left.seq - right.seq);
      return fresh.length === 0 ? current : [...current, ...fresh];
    });
    for (const entry of incoming) {
      if (entry.seq > cursor.current) cursor.current = entry.seq;
    }
  }, []);

  const refresh = useCallback(async () => {
    if (sessionId === '') return;
    const body = await getSession(token, sessionId);
    setSession(body.session);
    setWorkspace(body.workspace);
    setExit(body.exit ?? null);
  }, [sessionId, token]);

  // The whole stream is read once when the page opens: a page that is
  // opened again shows what happened before it was opened.
  useEffect(() => {
    if (sessionId === '') return;
    let cancelled = false;
    setLoaded(false);
    cursor.current = 0;
    void (async () => {
      try {
        const body = await getSession(token, sessionId);
        const history = await getSessionEvents(token, sessionId);
        if (cancelled) return;
        setSession(body.session);
        setWorkspace(body.workspace);
        setExit(body.exit ?? null);
        append(history);
        setLoaded(true);
      } catch (error) {
        if (cancelled) return;
        setNotice(error instanceof Error ? error.message : String(error));
        setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, token, append]);

  // The live stream: the websocket carries the events as they come, and the
  // poll is the way back when the socket is not there.
  useEffect(() => {
    if (sessionId === '') return;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const connect = (): void => {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = protocol + '//' + window.location.host + '/?token=' + encodeURIComponent(token);
      try {
        socket = new WebSocket(url);
      } catch {
        timer = setTimeout(connect, POLL_MS);
        return;
      }
      socket.onopen = () => {
        socket?.send(JSON.stringify({ type: 'subscribe', sessionId, cursor: cursor.current }));
      };
      socket.onmessage = (message: MessageEvent) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(message.data));
        } catch {
          return;
        }
        if (parsed === null || typeof parsed !== 'object') return;
        const frame = parsed as Record<string, unknown>;
        if (frame.type !== 'event') return;
        append([
          {
            seq: typeof frame.seq === 'number' ? frame.seq : 0,
            sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : sessionId,
            kind: typeof frame.kind === 'string' ? frame.kind : 'raw',
            payload: frame.payload ?? null,
            createdAt: typeof frame.createdAt === 'string' ? frame.createdAt : '',
            ...(frame.degraded === true ? { degraded: true } : {}),
          },
        ]);
      };
      socket.onclose = () => {
        if (disposed) return;
        timer = setTimeout(connect, POLL_MS);
      };
      socket.onerror = () => {
        socket?.close();
      };
    };

    const poll = setInterval(() => {
      void getSessionEvents(token, sessionId, cursor.current)
        .then((fresh) => append(fresh))
        .catch(() => {
          // The hub is not reachable right now; the next round tries again.
        });
    }, POLL_MS);

    connect();
    return () => {
      disposed = true;
      clearInterval(poll);
      if (timer !== undefined) clearTimeout(timer);
      socket?.close();
    };
  }, [sessionId, token, append]);

  const items = useMemo<StreamItem[]>(
    () => mergeStreamItems(events.map((event) => toStreamItem(event))),
    [events],
  );

  // The state of the session is in the stream as well: it changes while the
  // session runs.
  const status = useMemo(() => {
    let current = session?.status ?? 'starting';
    for (const event of events) {
      const next = statusAfterEvent(event);
      if (next !== null) current = next;
    }
    return current;
  }, [events, session]);

  async function run(name: string, work: () => Promise<void>): Promise<void> {
    setBusy(name);
    setNotice('');
    setInfo('');
    try {
      await work();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy('');
    }
  }

  const start = (): Promise<void> =>
    run('start', async () => {
      await startSession(token, sessionId);
      await refresh();
    });

  const stop = (): Promise<void> => {
    // A second click must not reach the harness again.
    if (stoppingRef.current) return Promise.resolve();
    stoppingRef.current = true;
    setStopping(true);
    return run('stop', async () => {
      try {
        await stopSession(token, sessionId);
        await refresh();
      } finally {
        stoppingRef.current = false;
        setStopping(false);
      }
    });
  };

  // A session that is starting can be stopped: the hub waits for the
  // harness and takes it down as soon as it is up. The button must not
  // be greyed out while the start is on its way.
  const starting = busy === 'start';

  const send = (event: FormEvent): void => {
    event.preventDefault();
    const text = promptText.trim();
    if (text === '') return;
    void run('prompt', async () => {
      await promptSession(token, sessionId, text);
      setPromptText('');
    });
  };

  const open = (): Promise<void> =>
    run('open', async () => {
      const result = await openWorkspace(token, sessionId);
      setInfo(
        result.opened
          ? '已在文件管理器中打开 ' + result.path
          : '这个机器没有可用的文件管理器，工作区路径：' + result.path,
      );
    });

  /**
   * Marks the exit of the session as handled.
   *
   * The barrier that blocks the new sessions is lifted; the evidence keeps
   * saying that the exit was never confirmed.
   */
  const acknowledge = (): Promise<void> =>
    run('acknowledge', async () => {
      const result = await acknowledgeExit(token, sessionId);
      setExit(result.exit);
      onChanged?.();
    });

  return (
    <section className="detail" data-testid="session-detail">
      <header className="detail-header">
        <div className="detail-title">
          <Link className="back-link" to="/">
            ← 会话列表
          </Link>
          <h1>{session?.title || sessionId || '会话'}</h1>
          <span className={'status-badge status-' + status}>{statusText(status)}</span>
        </div>
        <div className="detail-actions">
          <button
            className="button"
            type="button"
            disabled={busy !== '' || isAliveStatus(status)}
            onClick={() => void start()}
          >
            启动
          </button>
          <button
            className="button"
            type="button"
            data-testid="stop-session"
            disabled={
              stopping ||
              (busy !== '' && !starting) ||
              (!isAliveStatus(status) && !starting)
            }
            onClick={() => void stop()}
          >
            {stopping ? '停止中…' : '停止'}
          </button>
          <button
            className="button"
            type="button"
            disabled={busy !== '' || !workspace?.path}
            onClick={() => void open()}
          >
            打开工作区
          </button>
          <DeleteSession
            token={token}
            sessionId={sessionId}
            onDeleted={() => {
              // The wall has to be read again: a session that was deleted
              // must not stay on it until the page is reloaded.
              onChanged?.();
              navigate('/', { replace: true });
            }}
          />
        </div>
      </header>

      <div className="detail-meta">
        <span className="muted">执行代理：{session?.harness ?? 'claude-code'}</span>
        <span className="session-path">{workspace?.path ?? '未设置工作区'}</span>
      </div>

      {notice && <p className="error">{notice}</p>}
      {info && <p className="ok">{info}</p>}

      {exit && (
        <section className="exit-card" data-testid="exit-evidence">
          <h2>退出证据</h2>
          <dl className="exit-facts">
            <div>
              <dt>方式</dt>
              <dd>{describeExitMode(exit.mode)}</dd>
            </div>
            <div>
              <dt>原因码</dt>
              <dd>{exit.reason}</dd>
            </div>
            <div>
              <dt>发起方</dt>
              <dd>{exit.initiator === 'host' ? '中枢' : '人'}</dd>
            </div>
            <div>
              <dt>耗时</dt>
              <dd>{(exit.durationMs / 1000).toFixed(1)} 秒</dd>
            </div>
            <div>
              <dt>进程退出</dt>
              <dd>{describeExitConfirmation(exit.confirmedScope, exit.processTreeConfirmed)}</dd>
            </div>
          </dl>
          {!exit.processTreeConfirmed && !exit.acknowledged && (
            <>
              <p className="error">
                这个会话的退出没有确认：harness 可能还在它的工作区里。确认处理完之前不能新建会话。
              </p>
              <button
                className="button"
                type="button"
                disabled={busy !== ''}
                onClick={() => void acknowledge()}
              >
                标记为已处理
              </button>
            </>
          )}
          {exit.acknowledged && <p className="muted">这个退出已被标记为已处理。</p>}
        </section>
      )}

      <div className="detail-body">
        <div className="stream-panel">
          <h2>事件流</h2>
          {!loaded && <p className="muted">读取中…</p>}
          {loaded && items.length === 0 && (
            <p className="muted" data-testid="empty-stream">
              这个会话还没有事件。
            </p>
          )}
          <ol className="stream">
            {items.map((entry, index) => (
              <li key={entry.seq + '-' + index} className={'stream-item stream-' + entry.kind}>
                <div className="stream-head">
                  <span className="stream-title">{entry.title}</span>
                  {entry.status && <span className="stream-status">{entry.status}</span>}
                  <span className="stream-time">{formatTime(entry.at)}</span>
                </div>
                {entry.text !== '' &&
                  (entry.kind === 'agent-message' ? (
                    <div className="stream-text markdown">
                      <Markdown remarkPlugins={[remarkGfm]}>{entry.text}</Markdown>
                    </div>
                  ) : (
                    <div className="stream-text">{entry.text}</div>
                  ))}
                {entry.code && (
                  <div className="stream-code">
                    {entry.code} · {describeReason(entry.code)}
                  </div>
                )}
              </li>
            ))}
          </ol>

          <form className="prompt-form" onSubmit={send}>
            <textarea
              value={promptText}
              onChange={(event) => setPromptText(event.target.value)}
              placeholder="给这个会话发一句话"
              rows={3}
              spellCheck={false}
            />
            <div className="form-actions">
              <button className="button" type="submit" disabled={busy !== '' || promptText.trim() === ''}>
                发送
              </button>
              <span className="muted">这一轮的结果会出现在上面的事件流里。</span>
            </div>
          </form>
        </div>

        <WorkspacePanel
          token={token}
          sessionId={sessionId}
          workspace={workspace}
          locked={isAliveStatus(status)}
          onSwitched={refresh}
        />
      </div>
    </section>
  );
}

/**
 * The panel that points the session at another workspace (M1-4, M1-5).
 *
 * The two kinds of workspace keep their own path, and the fate of the old
 * work tree is asked for instead of guessed. A running session is not
 * switched: the harness is working in the old workspace.
 */
function WorkspacePanel({
  token,
  sessionId,
  workspace,
  locked,
  onSwitched,
}: {
  readonly token: string;
  readonly sessionId: string;
  readonly workspace: WorkspaceView | null;
  readonly locked: boolean;
  readonly onSwitched: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<WorkspaceMode>('worktree');
  const [repoPath, setRepoPath] = useState('');
  const [directoryPath, setDirectoryPath] = useState('');
  const [policy, setPolicy] = useState<RecyclePolicy>('keep');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  // Whether the form already took the values of the session. The values
  // are taken once per opening: a form that was filled in by the person
  // in front of the screen must not be written over by a refresh.
  const synced = useRef(false);

  // The form takes the values of the session when it is opened. The data
  // of the session may arrive after the panel was drawn, and a form that
  // was filled in before the data was there would keep the empty values
  // it was given.
  useEffect(() => {
    if (!open) {
      synced.current = false;
      return;
    }
    if (synced.current || !workspace) return;
    const values = workspaceFormValues(workspace);
    setMode(values.mode);
    setRepoPath(values.repoPath);
    setDirectoryPath(values.directoryPath);
    synced.current = true;
  }, [open, workspace]);

  // The path of the mode the form is in: it is what the request sends,
  // and it has to be there before the request may be sent.
  const path = mode === 'worktree' ? repoPath : directoryPath;
  const ready = canSwitchWorkspace(mode, path);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setNotice('');
    try {
      await switchWorkspace(token, sessionId, {
        workspaceMode: mode,
        ...(mode === 'worktree' ? { repoPath: repoPath.trim() } : { directoryPath: directoryPath.trim() }),
        worktree: policy,
      });
      setOpen(false);
      await onSwitched();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="workspace-panel">
      <h2>工作区</h2>
      <p className="session-path">{workspace?.path ?? '未设置工作区'}</p>
      {workspace?.branch && <p className="muted">分支：{workspace.branch}</p>}
      {workspace && workspace.changes.length > 0 && (
        <ul className="changes">
          {workspace.changes.map((entry) => (
            <li key={entry.path}>
              <code>{entry.status}</code> {entry.path}
            </li>
          ))}
        </ul>
      )}
      {!open ? (
        <button className="button" type="button" disabled={locked} onClick={() => setOpen(true)}>
          切换工作区
        </button>
      ) : (
        <form className="workspace-form" onSubmit={(event) => void submit(event)}>
          <div className="field">
            <label htmlFor="switch-mode">类型</label>
            <select
              id="switch-mode"
              value={mode}
              onChange={(event) => setMode(event.target.value as WorkspaceMode)}
            >
              <option value="worktree">工作树</option>
              <option value="directory">普通目录</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="switch-path">{mode === 'worktree' ? '仓库路径' : '目录路径'}</label>
            <input
              id="switch-path"
              value={mode === 'worktree' ? repoPath : directoryPath}
              onChange={(event) =>
                mode === 'worktree'
                  ? setRepoPath(event.target.value)
                  : setDirectoryPath(event.target.value)
              }
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div className="field">
            <label htmlFor="switch-policy">旧工作树</label>
            <select
              id="switch-policy"
              value={policy}
              onChange={(event) => setPolicy(event.target.value as RecyclePolicy)}
            >
              <option value="keep">保留</option>
              <option value="remove">删除</option>
            </select>
          </div>
          {!ready && (
            <p className="muted">
              {mode === 'worktree' ? '请填写仓库路径。' : '请填写目录路径。'}
            </p>
          )}
          {notice && <p className="error">{notice}</p>}
          <div className="form-actions">
            <button className="button" type="submit" disabled={busy || !ready}>
              {busy ? '切换中…' : '切换'}
            </button>
            <button className="button button-quiet" type="button" disabled={busy} onClick={() => setOpen(false)}>
              取消
            </button>
          </div>
        </form>
      )}
      {locked && <p className="muted">会话在运行，先停止它才能切换工作区。</p>}
    </aside>
  );
}

/** The time of an event, in the words of the browser. */
function formatTime(value: string): string {
  if (value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString();
}
