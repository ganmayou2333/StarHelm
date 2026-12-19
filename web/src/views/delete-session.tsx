import { useEffect, useRef, useState } from 'react';
import { ApiError, deleteSession, getSession, type RecyclePolicy } from '../api';
import { describeUnconfirmedExit } from '../session-events';

/**
 * The delete of a session (M1-5).
 *
 * The api asks for two things before it removes a session: the confirmation
 * and the fate of the work tree. Both are asked for here, in the ui, so the
 * choice is made by the person in front of the screen and not by a default
 * that nobody sees.
 *
 * A work tree that holds work that was not committed refuses the delete. The
 * files that are in the way are then listed, because the person has to know
 * what would be lost.
 */

export interface DeleteSessionProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** The session to delete. */
  readonly sessionId: string;
  /** Called when the session is gone. */
  readonly onDeleted: () => void;
  /** The text of the button that opens the panel. */
  readonly label?: string;
  /**
   * When true the trigger renders as a plain quiet button (no danger styling)
   * for use inside a MoreMenu panel.
   */
  readonly menuItem?: boolean;
}

export function DeleteSession({ token, sessionId, onDeleted, label, menuItem }: DeleteSessionProps) {
  const [open, setOpen] = useState(false);
  const [policy, setPolicy] = useState<RecyclePolicy>('keep');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [changes, setChanges] = useState<ReadonlyArray<{ status: string; path: string }>>([]);
  // What the delete does to the gate of the hub.
  const [warning, setWarning] = useState('');
  // The confirm panel; focus moves here when it opens.
  const panelRef = useRef<HTMLDivElement>(null);
  // The trigger button; focus returns here on cancel.
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Move focus into the confirm panel as soon as it opens so keyboard users
  // don't have to Tab all the way through the panel to reach its first action.
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => {
      const first = panelRef.current?.querySelector<HTMLElement>(
        'button:not([disabled]), input, [tabindex]:not([tabindex="-1"])',
      );
      first?.focus();
    });
  }, [open]);

  // The evidence of the exit is read when the panel opens: the delete
  // does not lift the gate, and the person has to know that before the
  // session is gone.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void (async () => {
      try {
        const body = await getSession(token, sessionId);
        if (cancelled) return;
        setWarning(describeUnconfirmedExit(body.exit));
      } catch {
        // A session that cannot be read cannot warn about anything.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, token, sessionId]);

  async function remove(): Promise<void> {
    setBusy(true);
    setError('');
    setChanges([]);
    try {
      await deleteSession(token, sessionId, policy);
      setOpen(false);
      onDeleted();
    } catch (problem) {
      if (problem instanceof ApiError && problem.code === 'WORKTREE_DIRTY') {
        const entries = Array.isArray(problem.details.entries) ? problem.details.entries : [];
        setChanges(
          entries
            .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
            .map((entry) => ({ status: String(entry.status ?? ''), path: String(entry.path ?? '') })),
        );
        setError(problem.message);
      } else {
        setError(problem instanceof Error ? problem.message : String(problem));
      }
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button
        ref={triggerRef}
        className={menuItem ? 'button button-quiet more-menu-item' : 'button button-danger'}
        type="button"
        onClick={() => setOpen(true)}
      >
        {label ?? '删除'}
      </button>
    );
  }

  return (
    <div className="delete-panel" ref={panelRef} data-testid="delete-session-panel">
      <p className="delete-title">删除这个会话？</p>
      <p className="muted">工作树里有没提交的东西时，删除会被拒绝。</p>
      {warning && <p className="error">{warning}</p>}
      <label className="radio">
        <input
          type="radio"
          name={'starhelm-worktree-' + sessionId}
          checked={policy === 'keep'}
          onChange={() => setPolicy('keep')}
        />
        保留工作树
      </label>
      <label className="radio">
        <input
          type="radio"
          name={'starhelm-worktree-' + sessionId}
          checked={policy === 'remove'}
          onChange={() => setPolicy('remove')}
        />
        删除工作树
      </label>
      {changes.length > 0 && (
        <ul className="changes">
          {changes.map((entry) => (
            <li key={entry.path}>
              <code>{entry.status}</code> {entry.path}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error">{error}</p>}
      <div className="form-actions">
        <button className="button button-danger" type="button" disabled={busy} onClick={() => void remove()}>
          {busy ? '删除中…' : '确认删除'}
        </button>
        <button className="button button-quiet" type="button" disabled={busy} onClick={() => {
          setOpen(false);
          // Return focus to the trigger so keyboard users can continue navigating.
          requestAnimationFrame(() => triggerRef.current?.focus());
        }}>
          取消
        </button>
      </div>
    </div>
  );
}
