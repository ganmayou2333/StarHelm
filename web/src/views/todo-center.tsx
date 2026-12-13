import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { hubErrorText, listConfirmations, listTodos, setReminderSwitch, type TodoAnswer } from '../api';
import type { ConfirmationList } from '../confirmations';
import {
  NOTIFICATION_SWITCH_HINT,
  notificationHint,
  notificationPermissionOf,
  requestNotificationPermission,
  type NotificationPermission,
  type NotificationSource,
} from '../notifications';
import { decisionKind, decisionText, optionsText, toolTitle } from '../permission-requests';
import { toReminderEntries } from '../reminders';
import { todoCategoryText, toTodoEntries, type TodoEntry } from '../todos';
import { ConfirmationsPanel } from './confirmations-panel';

/**
 * The todo centre of the hub (#97).
 *
 * The page shows everything that waits for the person: a session that
 * finished a run and waits for the next instruction, a permission request
 * that nobody answered yet, and a session that failed or an exit that was
 * never confirmed.
 *
 * It is the one place where these things are shown. The centre of the
 * permissions and the centre of the reminders that came before it lead to
 * this page, so a request that waits is never in two interfaces at once.
 *
 * The page only reads the list and moves the switch. It does not change the
 * behaviour of a session: looking at a todo changes nothing but the page.
 */

/** How often the page asks the hub for the list. */
const POLL_MS = 2500;

/** The decisions the permission requests may be filtered by. */
const DECISION_FILTERS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: '', label: '全部决定' },
  { value: 'selected_once', label: '一次性放行' },
  { value: 'selected_always', label: '持久授权' },
  { value: 'cancelled', label: '没有放行' },
  { value: 'pending', label: '还没有回答' },
];

export interface TodoCenterProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** True when the hub refused the token. */
  readonly unauthorized: boolean;
}

export function TodoCenter({ token, unauthorized }: TodoCenterProps) {
  const [answer, setAnswer] = useState<TodoAnswer | null>(null);
  const [notice, setNotice] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [sessionFilter, setSessionFilter] = useState('');
  const [decisionFilter, setDecisionFilter] = useState('');
  // The task plans that wait for a person. They are read on their own: a task
  // library that cannot be read must not take the todo list with it.
  const [confirmations, setConfirmations] = useState<ConfirmationList | null>(null);
  // What the browser says about the notifications of the page. It is read
  // on every poll: the person may give the permission while the page is
  // open.
  const [permission, setPermission] = useState<NotificationPermission>('default');
  const [asking, setAsking] = useState(false);

  const load = useCallback(async () => {
    if (unauthorized) return;
    try {
      setAnswer(await listTodos(token));
      setPermission(permissionOfBrowser());
      setNotice('');
      setLoaded(true);
    } catch (error) {
      setNotice(hubErrorText(error));
      setLoaded(true);
    }
    try {
      setConfirmations(await listConfirmations(token));
    } catch (error) {
      setConfirmations({ state: 'unavailable', reason: hubErrorText(error), confirmations: [] });
    }
  }, [token, unauthorized]);

  // The list is read once when the page opens and then again every few
  // seconds: a session that finishes while the page is open has to show up
  // without a reload.
  useEffect(() => {
    void load();
    if (unauthorized) return;
    const timer = setInterval(() => {
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load, unauthorized]);

  const entries = useMemo(
    () =>
      answer === null
        ? { input: [] as TodoEntry[], approval: [] as TodoEntry[], failure: [] as TodoEntry[] }
        : toTodoEntries(answer),
    [answer],
  );

  const raised = useMemo(
    () =>
      answer === null
        ? []
        : toReminderEntries({ enabled: answer.enabled, pending: [], raised: answer.raised }).raised,
    [answer],
  );

  // The permission requests may be filtered by their session and by the
  // decision the hub made, the way the centre of the permissions did it.
  const approvals = useMemo(
    () =>
      entries.approval.filter((entry) => {
        if (sessionFilter !== '' && entry.sessionId !== sessionFilter) return false;
        if (decisionFilter !== '' && decisionKindOf(entry) !== decisionFilter) return false;
        return true;
      }),
    [entries.approval, sessionFilter, decisionFilter],
  );

  const waitingApprovals = approvals.filter((entry) => entry.waiting).length;
  const hint = notificationHint(permission);

  /**
   * Asks the browser for the permission of the notifications.
   *
   * The browser only answers a request that came from a click of the
   * person, so this is called from the button and nowhere else. The answer
   * is read back from the browser afterwards: the browser is the one who
   * decides.
   */
  async function askForNotifications(): Promise<void> {
    setAsking(true);
    try {
      setPermission(await requestNotificationPermission(browserNotifications()));
    } finally {
      setAsking(false);
    }
  }

  async function toggle(next: boolean): Promise<void> {
    setSwitching(true);
    setNotice('');
    try {
      await setReminderSwitch(token, next);
      await load();
    } catch (error) {
      setNotice(hubErrorText(error));
    } finally {
      setSwitching(false);
    }
  }

  return (
    <section className="todo-center" data-testid="todo-center">
      <header className="content-header">
        <h1>待办中心</h1>
        <label className="reminder-switch">
          <input
            type="checkbox"
            checked={answer?.enabled ?? true}
            disabled={switching || answer === null}
            onChange={(event) => void toggle(event.target.checked)}
            data-testid="reminder-switch"
          />
          提醒总开关
        </label>
      </header>
      <p className="hint">
        这里集中列出所有等着你的事：等你下一步的会话、等你批准的权限请求，以及失败或退出没有确认的会话。
        点一条会跳到对应的会话或会话墙。会话跑完、失败、退出没有确认时会弹一次桌面通知，关掉之后就不再提醒。
      </p>

      {permission !== 'granted' && (
        <section className="todo-notice" data-testid="todo-notification">
          <div className="todo-notice-row">
            <span className="todo-kind">{hint.title}</span>
            <span className="muted">{hint.body}</span>
          </div>
          {hint.canAsk && (
            <button
              className="button"
              type="button"
              disabled={asking}
              onClick={() => void askForNotifications()}
              data-testid="notification-permission-button"
            >
              {asking ? '正在询问…' : '开启桌面通知'}
            </button>
          )}
          <p className="muted">{NOTIFICATION_SWITCH_HINT}</p>
        </section>
      )}

      {notice && <p className="error">{notice}</p>}
      {!loaded && <p className="muted">读取中…</p>}

      {loaded && answer !== null && (
        <>
          {answer.enabled === false && (
            <p className="muted" data-testid="reminder-switched-off">
              提醒已经关掉。期间发生的事被记下来了，打开之后不会一次性补发。
            </p>
          )}

          <section className="todo-block" data-testid="todo-input">
            <header className="content-header">
              <h2>等待输入</h2>
              <span className="muted">{entries.input.length} 条</span>
            </header>
            {entries.input.length === 0 ? (
              <p className="muted">现在没有会话在等你下一步。</p>
            ) : (
              <ul className="todo-list">
                {entries.input.map((entry) => (
                  <TodoRow key={entry.key} entry={entry} />
                ))}
              </ul>
            )}
          </section>

          <section className="todo-block" data-testid="todo-approval">
            <header className="content-header">
              <h2>等待批准</h2>
              <span className="muted">
                {waitingApprovals} 条等你回答 · 共 {approvals.length} 条请求
              </span>
            </header>
            <div className="permission-filters">
              <div className="field">
                <label htmlFor="todo-session">会话</label>
                <select
                  id="todo-session"
                  value={sessionFilter}
                  onChange={(event) => setSessionFilter(event.target.value)}
                >
                  <option value="">全部会话</option>
                  {(answer.sessions ?? []).map((session) => (
                    <option key={session.id} value={session.id}>
                      {session.title || session.id}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="todo-decision">决定</label>
                <select
                  id="todo-decision"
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
            {approvals.length === 0 ? (
              <p className="muted">现在没有权限请求。中枢默认一次性放行；宿主把权限交给你决定时，等待的请求会出现在这里。</p>
            ) : (
              <ul className="todo-list">
                {approvals.map((entry) => (
                  <TodoRow key={entry.key} entry={entry} />
                ))}
              </ul>
            )}
          </section>

          {confirmations !== null && (
            <ConfirmationsPanel token={token} list={confirmations} onChanged={() => void load()} />
          )}

          <section className="todo-block" data-testid="todo-failure">
            <header className="content-header">
              <h2>失败或退出未确认</h2>
              <span className="muted">{entries.failure.length} 条</span>
            </header>
            {entries.failure.length === 0 ? (
              <p className="muted">没有失败的会话，退出也都确认了。</p>
            ) : (
              <ul className="todo-list">
                {entries.failure.map((entry) => (
                  <TodoRow key={entry.key} entry={entry} />
                ))}
              </ul>
            )}
          </section>

          <section className="todo-block" data-testid="todo-raised">
            <header className="content-header">
              <h2>已经提醒过</h2>
              <span className="muted">{raised.length} 条</span>
            </header>
            {raised.length === 0 ? (
              <p className="muted">还没有提醒过。</p>
            ) : (
              <ul className="todo-list">
                {raised.map((entry) => (
                  <li key={entry.key} className="todo-item" data-testid="todo-raised-item">
                    <div className="todo-row">
                      <span className="todo-kind">{entry.title}</span>
                      <Link className="session-title" to={entry.target}>
                        {entry.sessionTitle}
                      </Link>
                      <span className="muted">{entry.notifiedAt ?? entry.occurredAt}</span>
                    </div>
                    <p className="todo-body">{entry.body}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </section>
  );
}

/** One thing that waits, as it is rendered. */
function TodoRow({ entry }: { readonly entry: TodoEntry }) {
  const request = entry.request;
  return (
    <li className="todo-item" data-testid="todo-item">
      <div className="todo-row">
        <span className="todo-kind">{todoCategoryText(entry.category)}</span>
        <Link className="session-title" to={entry.target}>
          {entry.sessionTitle}
        </Link>
        {entry.waiting && entry.category === 'approval' && (
          <span className="todo-waiting" data-testid="todo-waiting">
            等你回答
          </span>
        )}
        <span className="muted">{entry.occurredAt}</span>
      </div>
      <p className="todo-body">{entry.body}</p>
      {request !== null && (
        <>
          <div className="permission-tool">{toolTitle(request)}</div>
          {request.detail !== '' && <div className="session-path">{request.detail}</div>}
          {request.options.length > 0 && (
            <div className="muted">执行代理给出的选项：{optionsText(request.options)}</div>
          )}
          <div className="permission-decision">{decisionText(request.decision)}</div>
        </>
      )}
    </li>
  );
}

/** The notifications of the browser, as they are right now. */
function permissionOfBrowser(): NotificationPermission {
  if (typeof window === 'undefined') return 'unsupported';
  return notificationPermissionOf(window);
}

/** The part of the browser that answers the request for the notifications. */
function browserNotifications(): NotificationSource {
  if (typeof window === 'undefined') return {};
  return window;
}

/** The kind of the decision of a request, as it may be filtered by. */
function decisionKindOf(entry: TodoEntry): string {
  if (entry.request === null) return 'pending';
  return decisionKind(entry.request.decision);
}
