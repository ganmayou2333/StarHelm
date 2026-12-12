import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { listReminders, setReminderSwitch } from '../api';
import {
  reminderKindText,
  toReminderEntries,
  type ReminderList,
} from '../reminders';

/**
 * The centre of the reminders (#97).
 *
 * The page shows what is waiting for the person: a run that finished, a
 * session that failed, and a gate that is up. The switch at the top turns
 * the reminders off as a whole; while it is off the hub writes the facts
 * down as silenced, so turning it on again does not release a backlog of
 * old facts all at once.
 *
 * The page only reads the reminders and moves the switch. It does not
 * change the behaviour of a session: looking at a reminder changes nothing
 * but the page.
 */

/** How often the page asks the hub for the reminders. */
const POLL_MS = 2500;

export interface ReminderCenterProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** True when the hub refused the token. */
  readonly unauthorized: boolean;
}

export function ReminderCenter({ token, unauthorized }: ReminderCenterProps) {
  const [list, setList] = useState<ReminderList | null>(null);
  const [notice, setNotice] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [switching, setSwitching] = useState(false);

  const load = useCallback(async () => {
    if (unauthorized) return;
    try {
      setList(await listReminders(token));
      setNotice('');
      setLoaded(true);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
      setLoaded(true);
    }
  }, [token, unauthorized]);

  // The reminders are read once when the page opens and then again every
  // few seconds: a session that finishes while the page is open has to show
  // up without a reload.
  useEffect(() => {
    void load();
    if (unauthorized) return;
    const timer = setInterval(() => {
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load, unauthorized]);

  const entries = useMemo(
    () => (list === null ? { pending: [], raised: [] } : toReminderEntries(list)),
    [list],
  );

  async function toggle(next: boolean): Promise<void> {
    setSwitching(true);
    setNotice('');
    try {
      await setReminderSwitch(token, next);
      await load();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setSwitching(false);
    }
  }

  return (
    <section className="reminder-center" data-testid="reminder-center">
      <header className="content-header">
        <h1>提醒</h1>
        <label className="reminder-switch">
          <input
            type="checkbox"
            checked={list?.enabled ?? true}
            disabled={switching || list === null}
            onChange={(event) => void toggle(event.target.checked)}
            data-testid="reminder-switch"
          />
          提醒总开关
        </label>
      </header>
      <p className="hint">
        会话跑完、失败，或者退出没有确认时提醒你一次；点通知会跳到对应的会话或会话墙。
        关掉之后就不再提醒。
      </p>

      {notice && <p className="error">{notice}</p>}
      {!loaded && <p className="muted">读取中…</p>}

      {loaded && list !== null && (
        <>
          {list.enabled === false && (
            <p className="muted" data-testid="reminder-switched-off">
              提醒已经关掉。期间发生的事被记下来了，打开之后不会一次性补发。
            </p>
          )}

          <section className="reminder-block" data-testid="reminder-pending">
            <header className="content-header">
              <h2>等着你的</h2>
              <span className="muted">{entries.pending.length} 条</span>
            </header>
            {entries.pending.length === 0 ? (
              <p className="muted">现在没有事在等着你。</p>
            ) : (
              <ul className="reminder-list">
                {entries.pending.map((entry) => (
                  <li key={entry.key} data-testid="reminder-item">
                    <div className="reminder-row">
                      <span className="reminder-kind">{reminderKindText(entry.kind)}</span>
                      <Link className="session-title" to={entry.target}>
                        {entry.sessionTitle}
                      </Link>
                      <span className="muted">{entry.occurredAt}</span>
                    </div>
                    <p className="reminder-body">{entry.body}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="reminder-block" data-testid="reminder-raised">
            <header className="content-header">
              <h2>已经提醒过</h2>
              <span className="muted">{entries.raised.length} 条</span>
            </header>
            {entries.raised.length === 0 ? (
              <p className="muted">还没有提醒过。</p>
            ) : (
              <ul className="reminder-list">
                {entries.raised.map((entry) => (
                  <li key={entry.key} data-testid="reminder-raised-item">
                    <div className="reminder-row">
                      <span className="reminder-kind">{reminderKindText(entry.kind)}</span>
                      <Link className="session-title" to={entry.target}>
                        {entry.sessionTitle}
                      </Link>
                      <span className="muted">{entry.notifiedAt ?? entry.occurredAt}</span>
                    </div>
                    <p className="reminder-body">{entry.body}</p>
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
