import { useState } from 'react';
import { approveTask, hubErrorText, rejectTask } from '../api';
import type { ConfirmationList, ConfirmationView } from '../confirmations';

/**
 * The task plans that wait for a person, and the two answers they can get
 * (#106).
 *
 * The panel shows what the plan says - the objective, the paths it may
 * change, the conditions it has to meet and the formal checks - and the
 * hash of the plan. The hash is what the confirmation is bound to: the
 * request that goes to the hub carries the whole hash, so a confirmation of
 * a plan that is not the one on the screen is refused by the hub.
 *
 * A narrow screen does not get a smaller contract: the identity of the
 * person and the hash of the plan are both sent, exactly like the desktop
 * sends them.
 */

/** The identity that is written into the record when the person leaves it empty. */
const DEFAULT_IDENTITY = 'human:ui';

export interface ConfirmationsPanelProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** The plans that wait, as the hub handed them out. */
  readonly list: ConfirmationList;
  /** Called when a plan was answered and the list has to be read again. */
  readonly onChanged: () => void;
}

export function ConfirmationsPanel({ token, list, onChanged }: ConfirmationsPanelProps) {
  // What the person has answered stays on the page: the plan leaves the list
  // as soon as it is answered, and the answer itself must not vanish with it.
  const [answered, setAnswered] = useState<readonly { readonly taskId: string; readonly text: string }[]>([]);

  if (list.state === 'unavailable') {
    return (
      <section className="todo-block" data-testid="todo-confirmation">
        <header className="content-header">
          <h2>等待人工确认</h2>
          <span className="muted">0 条</span>
        </header>
        <p className="muted" data-testid="todo-confirmation-unavailable">
          {list.reason}
        </p>
      </section>
    );
  }

  return (
    <section className="todo-block" data-testid="todo-confirmation">
      <header className="content-header">
        <h2>等待人工确认</h2>
        <span className="muted">{list.confirmations.length} 条</span>
      </header>
      {answered.length > 0 && (
        <ul className="todo-list">
          {answered.map((entry) => (
            <li key={entry.taskId} className="todo-item" data-testid="confirmation-answered">
              <p className="ok">{entry.text}</p>
            </li>
          ))}
        </ul>
      )}
      {list.confirmations.length === 0 ? (
        <p className="muted">现在没有等待确认的任务单。</p>
      ) : (
        <ul className="todo-list">
          {list.confirmations.map((view) => (
            <ConfirmationCard
              key={view.taskId}
              token={token}
              view={view}
              onAnswered={(text) => {
                setAnswered((current) => [...current.filter((entry) => entry.taskId !== view.taskId), { taskId: view.taskId, text }]);
                onChanged();
              }}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** One plan, with the two answers it can get. */
function ConfirmationCard({
  token,
  view,
  onAnswered,
}: {
  readonly token: string;
  readonly view: ConfirmationView;
  readonly onAnswered: (text: string) => void;
}) {
  const [identity, setIdentity] = useState(DEFAULT_IDENTITY);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [done, setDone] = useState('');

  async function approve(): Promise<void> {
    setBusy('approve');
    setNotice('');
    setDone('');
    try {
      // The whole hash goes with the request: the hub binds the confirmation
      // to the plan that was shown, and refuses it when it is another one.
      await approveTask(token, view.taskId, {
        approvedBy: identity.trim(),
        planHash: view.planHash,
      });
      setDone('已确认。执行代理可以按这份任务单开始。');
      onAnswered('已确认「' + (view.objective || view.goal) + '」。执行代理可以按这份任务单开始。');
    } catch (error) {
      setNotice(hubErrorText(error));
    } finally {
      setBusy('');
    }
  }

  async function reject(): Promise<void> {
    setBusy('reject');
    setNotice('');
    setDone('');
    try {
      await rejectTask(token, view.taskId, {
        rejectedBy: identity.trim(),
        reason: reason.trim(),
      });
      setDone('已拒绝。拒绝的理由已经写进任务单。');
      setReason('');
      onAnswered('已拒绝「' + (view.objective || view.goal) + '」。拒绝的理由已经写进任务单。');
    } catch (error) {
      setNotice(hubErrorText(error));
    } finally {
      setBusy('');
    }
  }

  return (
    <li className="todo-item confirmation-item" data-testid="confirmation-item">
      <div className="todo-row">
        <span className="todo-kind">人工确认</span>
        <span className="session-title">{view.objective || view.goal}</span>
        <span className="muted">{view.createdAt}</span>
      </div>
      <p className="todo-body">目标：{view.goal}</p>
      {view.allowedPaths.length > 0 && (
        <p className="todo-body">允许修改：{view.allowedPaths.join('、')}</p>
      )}
      {view.acceptanceCriteria.length > 0 && (
        <ul className="confirmation-list">
          {view.acceptanceCriteria.map((criterion) => (
            <li key={criterion.id || criterion.description}>
              {criterion.id !== '' ? criterion.id + ' ' : ''}
              {criterion.description}
            </li>
          ))}
        </ul>
      )}
      {view.checks.length > 0 && (
        <div className="muted">
          正式检查：
          {view.checks
            .map((check) => (check.required ? '必需 ' : '可选 ') + (check.title || check.id))
            .join('、')}
        </div>
      )}
      <div className="confirmation-hash">
        <span className="muted">计划指纹</span>
        <code>{view.planHash}</code>
      </div>

      <div className="field">
        <label htmlFor={'identity-' + view.taskId}>确认人</label>
        <input
          id={'identity-' + view.taskId}
          value={identity}
          onChange={(event) => setIdentity(event.target.value)}
          placeholder={DEFAULT_IDENTITY}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <div className="field">
        <label htmlFor={'reason-' + view.taskId}>拒绝理由</label>
        <input
          id={'reason-' + view.taskId}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="拒绝时必填"
          autoComplete="off"
        />
      </div>
      <div className="form-actions">
        <button
          className="button"
          type="button"
          disabled={busy !== ''}
          onClick={() => void approve()}
          data-testid="confirm-task"
        >
          {busy === 'approve' ? '确认中…' : '确认'}
        </button>
        <button
          className="button button-danger"
          type="button"
          disabled={busy !== ''}
          onClick={() => void reject()}
          data-testid="reject-task"
        >
          {busy === 'reject' ? '拒绝中…' : '拒绝'}
        </button>
      </div>
      {notice !== '' && (
        <p className="error" data-testid="confirmation-error">
          {notice}
        </p>
      )}
      {done !== '' && (
        <p className="ok" data-testid="confirmation-done">
          {done}
        </p>
      )}
    </li>
  );
}
