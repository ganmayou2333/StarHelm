import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { getHistoryConversation, listHistory } from '../api';
import {
  historyLocatorText,
  historyRefText,
  historyRoleText,
  historySourceLabel,
  historyStatusText,
  historyTimeText,
  type HistoryConversation,
  type HistoryConversationDetail,
  type HistoryReport,
  type HistorySourceReport,
} from '../history';

/**
 * The history page of the hub (#120).
 *
 * It lists the conversations of the current Git repository from two local
 * sources: the sessions of the hub and the Claude Code records on the
 * machine. The page is read-only: the list carries metadata and states only,
 * and the messages of a conversation are read when the person selects it
 * with "读取内容". Nothing is started and nothing is sent to a model.
 */

export interface HistoryViewProps {
  /** The bearer token of the local hub. */
  readonly token: string;
  /** True when the hub refused the token. */
  readonly unauthorized: boolean;
  /** The repository the hub is configured for, when it has one. */
  readonly defaultRepo?: string;
}

type SeenConversation = Pick<HistoryConversation, 'source' | 'conversationId'>;

function keyOf(conversation: SeenConversation): string {
  return conversation.source + ':' + conversation.conversationId;
}

export function HistoryView({ token, unauthorized, defaultRepo = '' }: HistoryViewProps) {
  const [repoInput, setRepoInput] = useState(defaultRepo);
  const [report, setReport] = useState<HistoryReport | null>(null);
  const [notice, setNotice] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedKey, setSelectedKey] = useState('');
  const [detail, setDetail] = useState<HistoryConversationDetail | null>(null);
  const [detailNotice, setDetailNotice] = useState('');
  const [detailLoading, setDetailLoading] = useState(false);
  const appliedRepoRef = useRef('');
  const loadSeq = useRef(0);
  const selectSeq = useRef(0);

  // The default repository of the hub may arrive after the first render;
  // the input follows it until the person edits it.
  useEffect(() => {
    if (defaultRepo !== '' && repoInput === '') setRepoInput(defaultRepo);
  }, [defaultRepo, repoInput]);

  const load = useCallback(
    async (repo: string) => {
      if (unauthorized) return;
      const seq = loadSeq.current + 1;
      loadSeq.current = seq;
      setLoading(true);
      setNotice('');
      try {
        const next = await listHistory(token, repo);
        if (loadSeq.current !== seq) return;
        setReport(next);
        appliedRepoRef.current = repo;
      } catch (error) {
        if (loadSeq.current !== seq) return;
        setNotice(error instanceof Error ? error.message : String(error));
      } finally {
        if (loadSeq.current === seq) {
          setLoaded(true);
          setLoading(false);
        }
      }
    },
    [token, unauthorized],
  );

  useEffect(() => {
    void load('');
  }, [load]);

  async function submitRepo(event: FormEvent) {
    event.preventDefault();
    const repo = repoInput.trim();
    setSelectedKey('');
    setDetail(null);
    setDetailNotice('');
    // Submitting the form always refreshes the report, even for the same path.
    await load(repo);
  }

  async function openConversation(conversation: SeenConversation) {
    const key = keyOf(conversation);
    const seq = selectSeq.current + 1;
    selectSeq.current = seq;
    setSelectedKey(key);
    setDetail(null);
    setDetailNotice('');
    setDetailLoading(true);
    try {
      const next = await getHistoryConversation(
        token,
        conversation.source,
        conversation.conversationId,
        appliedRepoRef.current,
      );
      if (selectSeq.current === seq) setDetail(next);
    } catch (error) {
      if (selectSeq.current === seq) {
        setDetailNotice(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (selectSeq.current === seq) setDetailLoading(false);
    }
  }

  function closeDetail() {
    selectSeq.current += 1;
    setSelectedKey('');
    setDetail(null);
    setDetailNotice('');
    setDetailLoading(false);
  }

  const repoState = report?.repo;
  const repoOk = repoState?.state === 'ok';

  return (
    <section className="history-page" data-testid="history-page">
      <header className="content-header">
        <h1>对话历史</h1>
        <span className="muted">{report ? '读于 ' + historyTimeText(report.generatedAt) : ''}</span>
      </header>
      <p className="hint">
        这里只读。列出当前 Git 仓库可读的 Hub 会话和本机 Claude Code 记录；只有选中后才会读取消息内容，不会启动会话或向模型发消息。
      </p>

      <form className="history-repo-form" onSubmit={(event) => void submitRepo(event)}>
        <label htmlFor="history-repo">仓库路径</label>
        <input
          id="history-repo"
          type="text"
          value={repoInput}
          onChange={(event) => setRepoInput(event.target.value)}
          placeholder="留空使用 Hub 配置的默认仓库"
          spellCheck={false}
        />
        <button className="button button-primary" type="submit" disabled={loading}>
          {loading ? '读取中…' : '读取历史'}
        </button>
      </form>

      {notice !== '' && <p className="error">{notice}</p>}
      {!loaded && <p className="muted">读取中…</p>}
      {loaded && report !== null && repoState !== undefined && !repoOk && (
        <p className="error" data-testid="history-repo-unavailable">
          无法确定当前仓库：{repoState.reason || '没有可用的仓库上下文。'}
        </p>
      )}
      {loaded && report !== null && repoOk && repoState !== undefined && (
        <p className="source-note" data-testid="history-repo">
          当前仓库：<code>{repoState.resolved}</code>
          {repoState.requested !== null ? '（请求路径：' + repoState.requested + '）' : ''}
        </p>
      )}

      {loaded && report !== null && repoOk && (
        <div className="history-sources">
          <HistorySourceSection
            source={report.hub}
            selectedKey={selectedKey}
            onOpen={(conversation) => void openConversation(conversation)}
          />
          <HistorySourceSection
            source={report.claudeCode}
            selectedKey={selectedKey}
            onOpen={(conversation) => void openConversation(conversation)}
          />
        </div>
      )}

      {selectedKey !== '' && (
        <section className="history-detail" data-testid="history-detail">
          <header className="content-header">
            <h2>{detail ? detail.title : '读取对话内容'}</h2>
            <button className="button" type="button" onClick={closeDetail}>
              关闭
            </button>
          </header>
          {detailLoading && <p className="muted">正在读取所选对话的内容…</p>}
          {detailNotice !== '' && <p className="error">{detailNotice}</p>}
          {detail !== null && (
            <>
              <p className="source-note">
                出处：{historySourceLabel(detail.source)} · <code>{detail.conversationId}</code>
                {detail.repository.path ? ' · 仓库 ' + detail.repository.path : ''}
                {detail.workspacePath ? ' · 工作区 ' + detail.workspacePath : ''}
              </p>
              <p className={detail.available ? 'history-status' : 'history-status history-status-unavailable'}>
                状态：{historyStatusText(detail.status)}
                {detail.note !== '' ? ' · ' + detail.note : ''}
                {detail.skippedLines > 0 ? ' · 跳过 ' + detail.skippedLines + ' 行' : ''}
              </p>
              {detail.messages.length === 0 && detail.available && (
                <p className="muted">这个对话没有可显示的消息。</p>
              )}
              <div className="history-messages">
                {detail.messages.map((message) => (
                  <article
                    className="history-message"
                    data-role={message.role}
                    key={message.ref.source + ':' + message.ref.messageId}
                  >
                    <header>
                      <strong>{historyRoleText(message.role)}</strong>
                      <span className="muted">
                        {historyTimeText(message.createdAt)} · {historyLocatorText(message.locator)} ·{' '}
                        {historyRefText(message.ref)}
                      </span>
                    </header>
                    <pre className="history-message-text">{message.text}</pre>
                  </article>
                ))}
              </div>
            </>
          )}
        </section>
      )}
    </section>
  );
}

function HistorySourceSection({
  source,
  selectedKey,
  onOpen,
}: {
  readonly source: HistorySourceReport;
  readonly selectedKey: string;
  readonly onOpen: (conversation: HistoryConversation) => void;
}) {
  const available = source.conversations.filter((conversation) => conversation.available);
  const unavailable = source.conversations.filter((conversation) => !conversation.available);
  return (
    <section className="history-source" data-testid={'history-source-' + source.source}>
      <header className="content-header">
        <h2>{historySourceLabel(source.source)}</h2>
        <span className="muted">{available.length} 个可读对话</span>
      </header>
      <p className="source-note">
        当前仓库上下文：{source.source === 'hub' ? 'Hub 会话事件回放' : '本机 ~/.claude/projects 下的记录'}。
        列表只含元数据与状态；消息内容在选中后读取。
      </p>
      {source.state === 'unavailable' && <p className="error">{source.reason}</p>}
      {source.state === 'ok' && source.reason !== '' && <p className="muted">{source.reason}</p>}
      {source.excluded.otherRepository > 0 && (
        <p className="muted">已排除 {source.excluded.otherRepository} 个属于其他仓库的记录，未混入当前列表。</p>
      )}
      {available.length === 0 && source.state === 'ok' && !source.truncated && (
        <p className="muted">当前仓库下没有可读记录。</p>
      )}
      {available.map((conversation) => {
        const selected = selectedKey === keyOf(conversation);
        return (
          <article
            className={'history-conversation' + (selected ? ' history-conversation-selected' : '')}
            data-testid="history-conversation"
            key={keyOf(conversation)}
          >
            <div className="history-conversation-head">
              <h3>{conversation.title}</h3>
              <button className="button" type="button" onClick={() => onOpen(conversation)}>
                {selected ? '重新读取' : '读取内容'}
              </button>
            </div>
            <p className="muted">
              {source.source} · <code>{conversation.conversationId}</code> ·{' '}
              {historyTimeText(conversation.updatedAt)} · {historyStatusText(conversation.status)}
              {conversation.note !== '' ? ' · ' + conversation.note : ''}
            </p>
            {conversation.workspacePath && (
              <p className="muted">工作区：{conversation.workspacePath}</p>
            )}
          </article>
        );
      })}
      {unavailable.length > 0 && (
        <div className="history-unavailable" data-testid="history-unavailable">
          <h3>不可用记录</h3>
          <ul>
            {unavailable.map((conversation) => (
              <li key={keyOf(conversation)}>
                <strong>{conversation.title}</strong> · <code>{conversation.conversationId}</code> ·{' '}
                {historyStatusText(conversation.status)}
                {conversation.note !== '' ? ' · ' + conversation.note : ''}
                {conversation.workspacePath ? ' · 工作区：' + conversation.workspacePath : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
