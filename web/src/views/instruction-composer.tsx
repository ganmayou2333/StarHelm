import { useState, type FormEvent } from 'react';
import { hubErrorText, promptSession } from '../api';

/**
 * The place where an instruction is given to a session (#106).
 *
 * One component serves both places an instruction is given: the wall, where
 * the session is picked first, and the detail page of a session, where it is
 * already known. Both go through the same endpoint of the hub, so the phone
 * and the desktop send instructions the same way.
 *
 * The composer says what happened: while the instruction is on its way, and
 * when the hub refused it. A person who taps send on a phone has to be able
 * to see that the instruction did not arrive.
 */

export interface InstructionComposerProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** The session the instruction goes to; without it the person picks one. */
  readonly sessionId?: string;
  /** The sessions the instruction may go to. */
  readonly sessions?: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  /** Called when the hub accepted the instruction. */
  readonly onSent?: () => void;
  /** The hint under the field. */
  readonly hint?: string;
}

export function InstructionComposer({
  token,
  sessionId,
  sessions,
  onSent,
  hint,
}: InstructionComposerProps) {
  const [picked, setPicked] = useState(sessionId ?? '');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  const [sent, setSent] = useState('');

  // The session of a detail page never changes; the one of the wall is the
  // one the person picked.
  const target = sessionId ?? picked;
  const empty = sessions !== undefined && sessions.length === 0;

  async function send(event: FormEvent): Promise<void> {
    event.preventDefault();
    const message = text.trim();
    if (message === '' || target === '') return;
    setSending(true);
    setNotice('');
    setSent('');
    try {
      await promptSession(token, target, message);
      setText('');
      setSent('指令已发出。这一轮的结果会出现在会话的事件流里。');
      onSent?.();
    } catch (error) {
      setNotice(hubErrorText(error));
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="prompt-form instruction-form" onSubmit={(event) => void send(event)}>
      {sessions !== undefined && (
        <div className="field">
          <label htmlFor="instruction-session">会话</label>
          <select
            id="instruction-session"
            value={target}
            onChange={(event) => setPicked(event.target.value)}
            disabled={sending || empty}
          >
            <option value="">选一个会话</option>
            {sessions.map((session) => (
              <option key={session.id} value={session.id}>
                {session.title || session.id}
              </option>
            ))}
          </select>
        </div>
      )}

      <textarea
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder="给这个会话发一句话"
        rows={3}
        spellCheck={false}
        disabled={sending}
        aria-label="指令"
      />
      <div className="form-actions">
        <button
          className="button"
          type="submit"
          disabled={sending || text.trim() === '' || target === '' || empty}
        >
          {sending ? '发送中…' : '发送'}
        </button>
        {hint !== undefined && <span className="muted">{hint}</span>}
      </div>
      {notice !== '' && (
        <p className="error" data-testid="instruction-error">
          {notice}
        </p>
      )}
      {sent !== '' && (
        <p className="ok" data-testid="instruction-sent">
          {sent}
        </p>
      )}
    </form>
  );
}
