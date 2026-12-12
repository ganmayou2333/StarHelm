import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { listReminders, raiseReminders } from './api';
import { notificationPermissionOf, planDelivery } from './notifications';
import { notificationText, remindersToRaise, type ReminderView } from './reminders';

/**
 * The desktop notification of the reminders (#97).
 *
 * The component watches the reminders of the hub and shows every reminder
 * that waits and was not announced yet. It shows it twice: as a
 * notification of the desktop, and as a small card in the corner of the
 * page. The card is there because a browser may refuse the notifications
 * of the desktop, and a person in front of the screen has to see the
 * thing that waits for them either way.
 *
 * Three rules hold here:
 *
 * - the same reminder is raised once. The keys of the reminders that were
 *   announced are kept in the browser and are written down in the hub, so a
 *   poll that runs again does not raise the same thing twice;
 * - a fact that was not announced stays waiting. A browser that does not
 *   show notifications yet is asked for the permission by the person, in
 *   the todo centre. Until then the fact is not written into the record of
 *   the hub, so the notification is still owed once the permission is
 *   given;
 * - the notification carries nothing but what the hub wrote. The title and
 *   the body come from the hub, and the browser is never told the body of
 *   an event.
 */

/** How often the hub is asked for the reminders. */
const POLL_MS = 2500;

/** How long a card stays in the corner before it goes away by itself. */
const CARD_TTL_MS = 30_000;

export interface ReminderWatcherProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** True when the hub refused the token. */
  readonly unauthorized: boolean;
}

export function ReminderWatcher({ token, unauthorized }: ReminderWatcherProps) {
  const navigate = useNavigate();
  const [cards, setCards] = useState<ReminderView[]>([]);
  // The keys of the reminders that were announced on the desktop, and the
  // keys of the ones that were shown as a card. A ref and not a state: the
  // watcher does not re-render for them, and an announcement must not
  // trigger a render of the page around it.
  const notified = useRef<Set<string>>(new Set());
  const carded = useRef<Set<string>>(new Set());

  const dismiss = useCallback((key: string) => {
    setCards((current) => current.filter((card) => card.key !== key));
  }, []);

  const deliver = useCallback(
    async (reminders: readonly ReminderView[]) => {
      if (reminders.length === 0) return;
      const permission = permissionOfBrowser();
      const plan = planDelivery(
        reminders,
        { notified: notified.current, carded: carded.current },
        permission,
      );

      // The hub is only told about the reminders whose notification was
      // really shown: a reminder that the browser refused to show has to
      // stay waiting, so the person still gets it once the permission of
      // the browser is given.
      const announced: string[] = [];
      for (const reminder of plan.notify) {
        const shown = showNotification(reminder, () => {
          navigate(reminder.target);
        });
        if (!shown) continue;
        notified.current.add(reminder.key);
        announced.push(reminder.key);
      }

      if (plan.card.length > 0) {
        for (const reminder of plan.card) carded.current.add(reminder.key);
        setCards((current) => [...plan.card, ...current]);
      }

      if (announced.length === 0) return;
      try {
        await raiseReminders(token, announced);
      } catch {
        // A hub that could not be told keeps the reminder pending. The
        // browser already showed it, and the guard of this tab keeps it
        // from being shown twice here.
      }
    },
    [navigate, token],
  );

  useEffect(() => {
    if (token === '' || unauthorized) return;
    let stopped = false;

    const poll = async (): Promise<void> => {
      try {
        const list = await listReminders(token);
        if (stopped) return;
        // The permission of the browser is read on every poll: the person
        // may give it while the page is open, and the reminders that are
        // still waiting are announced then.
        const candidates = remindersToRaise(list, notified.current);
        if (candidates.length > 0) await deliver(candidates);
      } catch {
        // A hub that is not reachable is not a reason to stop watching: the
        // next poll tries again.
      }
    };

    void poll();
    const timer = setInterval(() => {
      void poll();
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [deliver, token, unauthorized]);

  // A card that nobody looked at goes away by itself: the reminder is
  // already written down in the hub, and the centre of the reminders keeps
  // the record of it.
  useEffect(() => {
    if (cards.length === 0) return;
    const timer = setTimeout(() => {
      setCards((current) => current.slice(0, Math.max(0, current.length - 1)));
    }, CARD_TTL_MS);
    return () => clearTimeout(timer);
  }, [cards]);

  if (cards.length === 0) return null;
  return (
    <div className="reminder-cards" data-testid="reminder-cards">
      {cards.map((card) => (
        <article className="reminder-card" key={card.key} data-testid="reminder-card">
          <p className="reminder-card-title">{card.title}</p>
          <p className="reminder-card-body">{card.body}</p>
          <div className="reminder-card-actions">
            <button
              className="button"
              type="button"
              onClick={() => {
                navigate(card.target);
                dismiss(card.key);
              }}
            >
              去看看
            </button>
            <button className="button button-quiet" type="button" onClick={() => dismiss(card.key)}>
              知道了
            </button>
          </div>
        </article>
      ))}
    </div>
  );
}

/**
 * Shows one desktop notification.
 *
 * The browser decides whether it shows it: without the permission it shows
 * nothing, and that is fine - the card in the corner of the page is there
 * for that case, and the fact stays waiting in the hub. A click brings the
 * page to the place the reminder leads to.
 *
 * The answer says whether the notification was really shown: only a shown
 * notification is written down in the hub.
 */
function showNotification(reminder: ReminderView, onClick: () => void): boolean {
  if (typeof window === 'undefined' || typeof window.Notification !== 'function') return false;
  if (window.Notification.permission !== 'granted') return false;
  const text = notificationText(reminder);
  try {
    const notification = new window.Notification(text.title, {
      body: text.body,
      // The key is the tag: the browser replaces the notification of a key
      // that is shown again, so a fact never stands there twice.
      tag: reminder.key,
    });
    notification.onclick = () => {
      window.focus();
      onClick();
      notification.close();
    };
    return true;
  } catch {
    // A browser that refuses to show a notification must not break the
    // page: the reminder is still in the centre of the reminders.
    return false;
  }
}

/** The permission of the browser, as it is right now. */
function permissionOfBrowser(): 'granted' | 'denied' | 'default' | 'unsupported' {
  if (typeof window === 'undefined') return 'unsupported';
  return notificationPermissionOf(window);
}
