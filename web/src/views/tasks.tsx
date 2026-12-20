import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  approveHubTask,
  cancelHubTask,
  cleanupHubTask,
  createHubTask,
  getHubTask,
  getHubTaskReview,
  listHubTasks,
  rejectHubTask,
  resolveHubTaskInterruption,
  runHubTask,
} from '../api';
import {
  RefreshOrder,
  taskStatusIsRunning,
  taskStatusIsTerminal,
  taskStatusText,
  taskTimeText,
  type HubTask,
  type HubTaskReview,
} from '../tasks';

/**
 * The controlled task page of the hub (#119).
 *
 * The page is a view over the task core: create a task from a goal, read the
 * plan, baseline, worktree, allowed scope, acceptance criteria and formal
 * checks, approve with the actor and the full plan hash, reject with a
 * reason, start/cancel/resolve/clean up and read the review (diff, checks,
 * acceptance and drift). Real controlled execution is wired by #118; the
 * page never presents a test double as a real sandbox.
 */

export interface TasksViewProps {
  readonly token: string;
  readonly unauthorized: boolean;
}

function refreshAuthKey(token: string, unauthorized: boolean): string {
  return unauthorized ? 'unauthorized:' + token : 'token:' + token;
}

function newIdempotencyKey(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return 'task-' + String(Date.now()) + '-' + String(Math.random()).slice(2);
  }
}

export function TasksView({ token, unauthorized }: TasksViewProps) {
  const [tasks, setTasks] = useState<HubTask[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [task, setTask] = useState<HubTask | null>(null);
  const [review, setReview] = useState<HubTaskReview | null>(null);
  const [goal, setGoal] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [approvedBy, setApprovedBy] = useState('human:hub');
  const [planHashInput, setPlanHashInput] = useState('');
  const [rejectedBy, setRejectedBy] = useState('human:hub');
  const [rejectReason, setRejectReason] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const tokenRef = useRef(token);
  const unauthorizedRef = useRef(unauthorized);
  const selectedIdRef = useRef(selectedId);
  const listOrder = useRef(new RefreshOrder());
  const taskOrder = useRef(new RefreshOrder());
  // A response may update the list or the selected task only when it belongs
  // to the current token and selection and is newer than every applied
  // result. A slow poll therefore still advances the page, while an older
  // success, failure or 401 never overwrites a newer applied view.
  tokenRef.current = token;
  unauthorizedRef.current = unauthorized;
  selectedIdRef.current = selectedId;
  listOrder.current.sync(refreshAuthKey(token, unauthorized), '');
  taskOrder.current.sync(refreshAuthKey(token, unauthorized), selectedId);

  const refreshList = useCallback(async () => {
    const currentToken = tokenRef.current;
    const blocked = unauthorizedRef.current;
    listOrder.current.sync(refreshAuthKey(currentToken, blocked), '');
    if (blocked) return;
    const request = listOrder.current.begin();
    try {
      const next = await listHubTasks(currentToken);
      if (!listOrder.current.accept(request)) return;
      setTasks(next);
      setLoaded(true);
    } catch (error) {
      if (!listOrder.current.accept(request)) return;
      setNotice(error instanceof Error ? error.message : String(error));
      setLoaded(true);
    }
  }, []);

  const refreshTask = useCallback(async (taskId: string) => {
    const currentToken = tokenRef.current;
    const blocked = unauthorizedRef.current;
    const currentSelected = selectedIdRef.current;
    taskOrder.current.sync(refreshAuthKey(currentToken, blocked), currentSelected);
    if (blocked || taskId === '' || taskId !== currentSelected) return;
    const request = taskOrder.current.begin();
    try {
      const [nextTask, nextReview] = await Promise.all([
        getHubTask(currentToken, taskId),
        getHubTaskReview(currentToken, taskId),
      ]);
      if (!taskOrder.current.accept(request)) return;
      setTask(nextTask);
      // Bind the review evidence to the selected task by its existing taskId.
      setReview(nextReview.taskId === taskId ? nextReview : null);
    } catch (error) {
      if (!taskOrder.current.accept(request)) return;
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    void refreshList();
    if (unauthorized) return;
    const timer = setInterval(() => void refreshList(), 2500);
    return () => clearInterval(timer);
  }, [refreshList, token, unauthorized]);

  useEffect(() => {
    // A task scope change (selection, token or auth state) starts without the
    // previous scope's review evidence; the new evidence binds by taskId.
    setReview(null);
    if (selectedId === '') {
      setTask(null);
      return;
    }
    void refreshTask(selectedId);
    if (unauthorized) return;
    const timer = setInterval(() => void refreshTask(selectedId), 2500);
    return () => clearInterval(timer);
  }, [selectedId, refreshTask, token, unauthorized]);

  useEffect(() => {
    if (task?.planHash) setPlanHashInput(task.planHash);
  }, [task?.planHash]);

  function invalidateRefresh(): void {
    listOrder.current.invalidate();
    taskOrder.current.invalidate();
  }

  async function act(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setNotice('');
    const requestAuth = refreshAuthKey(tokenRef.current, unauthorizedRef.current);
    invalidateRefresh();
    try {
      await action();
      if (unauthorizedRef.current || refreshAuthKey(tokenRef.current, unauthorizedRef.current) !== requestAuth) return;
      // Polls started while the action ran must not replace its result.
      invalidateRefresh();
      await refreshList();
      const currentSelected = selectedIdRef.current;
      if (currentSelected !== '') await refreshTask(currentSelected);
    } catch (error) {
      if (unauthorizedRef.current || refreshAuthKey(tokenRef.current, unauthorizedRef.current) !== requestAuth) return;
      invalidateRefresh();
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function createTask(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (goal.trim() === '') {
      setNotice('请先填写任务目标。');
      return;
    }
    const key = idempotencyKey || newIdempotencyKey();
    setIdempotencyKey(key);
    setBusy(true);
    setNotice('');
    const requestToken = tokenRef.current;
    const requestAuth = refreshAuthKey(requestToken, unauthorizedRef.current);
    invalidateRefresh();
    try {
      const created = await createHubTask(requestToken, goal.trim(), key);
      if (unauthorizedRef.current || refreshAuthKey(tokenRef.current, unauthorizedRef.current) !== requestAuth) return;
      invalidateRefresh();
      setGoal('');
      setIdempotencyKey('');
      selectedIdRef.current = created.task.id;
      taskOrder.current.sync(requestAuth, created.task.id);
      setSelectedId(created.task.id);
      setTask(created.task);
      setReview(null);
      await refreshList();
      await refreshTask(created.task.id);
    } catch (error) {
      if (unauthorizedRef.current || refreshAuthKey(tokenRef.current, unauthorizedRef.current) !== requestAuth) return;
      invalidateRefresh();
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function selectTask(taskId: string): void {
    const changed = selectedIdRef.current !== taskId;
    selectedIdRef.current = taskId;
    taskOrder.current.sync(refreshAuthKey(tokenRef.current, unauthorizedRef.current), taskId);
    setSelectedId(taskId);
    // The previous task's review, diff and check evidence must not appear
    // under the new task's title while its own responses are pending.
    if (changed) setReview(null);
    const row = tasks.find((entry) => entry.id === taskId);
    if (row) setTask(row);
  }

  return (
    <section className="tasks-page" data-testid="tasks-page">
      <header className="content-header">
        <h1>受控任务</h1>
        <span className="muted">{tasks.length} 个任务</span>
      </header>
      <p className="hint">
        受控任务入口：创建任务单由人确认后才执行；批准携带确认人与完整计划指纹，拒绝不会启动写入。本页展示任务核心的真实持久化、检查日志、diff 与审阅证据；正式 Claude Code 受控执行由 #118 接通，测试替身不会被当作真实隔离。
      </p>

      <form className="task-create-form" data-testid="task-create-form" onSubmit={(event) => void createTask(event)}>
        <label htmlFor="task-goal">任务目标</label>
        <div className="task-create-row">
          <input
            id="task-goal"
            data-testid="task-goal"
            type="text"
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            placeholder="例如：修改 README 并给出说明"
            spellCheck={false}
          />
          <button className="button button-primary" data-testid="task-create-button" type="submit" disabled={busy}>
            {busy ? '处理中…' : '创建任务单'}
          </button>
        </div>
      </form>

      {notice !== '' && <p className="error" role="alert" data-testid="tasks-notice">{notice}</p>}
      {!loaded && <p className="muted">读取中…</p>}

      <div className="tasks-layout">
        <section className="task-list" aria-label="任务列表">
          {tasks.length === 0 && loaded && <p className="muted">还没有受控任务。</p>}
          {tasks.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={'task-card' + (entry.id === selectedId ? ' task-card-selected' : '')}
              data-testid="task-card"
              onClick={() => selectTask(entry.id)}
            >
              <strong>{entry.goal}</strong>
              <span className="muted">
                {taskStatusText(entry.status)} · {entry.id.slice(0, 8)} · {taskTimeText(entry.updatedAt)}
              </span>
              {entry.failure && (
                <span className="task-failure">{entry.failure.code}: {entry.failure.reason}</span>
              )}
            </button>
          ))}
        </section>

        <section className="task-detail" data-testid="task-detail">
          {task === null && <p className="muted">选择一个任务单查看计划、确认与审阅。</p>}
          {task !== null && (
            <>
              <header className="content-header">
                <h2>{task.goal}</h2>
                <span className="task-status" data-testid="task-status">{taskStatusText(task.status)}</span>
              </header>
              {task.failure && (
                <p className="error" data-testid="task-failure">
                  {task.failure.code}: {task.failure.reason}
                </p>
              )}
              <p className="source-note">
                任务 <code>{task.id}</code> · 基线 <code>{task.baseSha}</code> · 分支 <code>{task.branch}</code> · 计划指纹{' '}
                <code data-testid="task-plan-hash">{task.planHash ?? '无'}</code>
              </p>
              <p className="source-note">
                仓库 {task.repoPath} · 工作树 {task.worktreePath}
                {task.worktreeExists ? '（保留在磁盘上）' : '（已清理或不存在）'} · 产物 {task.artifactsDir}
              </p>
              <p className="source-note" data-testid="task-executor">
                执行器：{task.executor?.kind ?? '尚未运行'}
                {task.executor?.kind === 'fake-executor' ? '（测试替身；不代表真实隔离）' : ''}
              </p>

              {task.plan && (
                <section className="task-block" data-testid="task-plan">
                  <h3>计划与确认快照</h3>
                  <p><strong>目标：</strong>{task.plan.objective || task.goal}</p>
                  <p><strong>允许修改范围：</strong>{task.plan.scope.allowedPaths.join('、') || '（空）'}</p>
                  <p><strong>禁止修改范围：</strong>{task.plan.scope.deniedPaths.join('、') || '（无）'}</p>
                  <p><strong>验收条件：</strong></p>
                  <ul>
                    {task.plan.acceptanceCriteria.map((criterion) => (
                      <li key={criterion.id}>{criterion.id}: {criterion.description}</li>
                    ))}
                  </ul>
                </section>
              )}

              <section className="task-block" data-testid="task-checks">
                <h3>正式检查</h3>
                {task.checks.length === 0 && <p className="muted">没有配置正式检查。</p>}
                <ul>
                  {task.checks.map((check) => (
                    <li key={check.id}>
                      <strong>{check.title || check.id}</strong>（{check.required ? '必需' : '可选'}）·{' '}
                      <code>{check.commandLine}</code>
                      {check.latestRun
                        ? ' · 最近：' + check.latestRun.status +
                          (check.latestRun.exitCode === null ? '' : '（退出码 ' + check.latestRun.exitCode + '）') +
                          (check.latestRun.error ? ' · ' + check.latestRun.error : '')
                        : ' · 尚未运行'}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="task-block" data-testid="task-decision">
                <h3>人工确认与拒绝</h3>
                {task.approval && (
                  <p className="task-approved">已批准：{task.approval.approvedBy} @ {taskTimeText(task.approval.at)} · 指纹 <code>{task.approval.planHash}</code></p>
                )}
                {task.rejection && (
                  <p className="task-rejected">已拒绝：{task.rejection.rejectedBy} · {task.rejection.reason} @ {taskTimeText(task.rejection.at)}</p>
                )}
                {task.status === 'awaiting_approval' && (
                  <div className="task-decision-grid">
                    <form
                      className="task-decision-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void act(async () => {
                          await approveHubTask(token, task.id, { approvedBy, planHash: planHashInput });
                        });
                      }}
                    >
                      <h4>批准执行</h4>
                      <label htmlFor="approve-by">确认人</label>
                      <input id="approve-by" data-testid="approve-by" value={approvedBy} onChange={(e) => setApprovedBy(e.target.value)} />
                      <label htmlFor="approve-hash">完整计划指纹</label>
                      <input id="approve-hash" data-testid="approve-hash" value={planHashInput} onChange={(e) => setPlanHashInput(e.target.value)} spellCheck={false} />
                      <button className="button button-primary" data-testid="approve-button" type="submit" disabled={busy}>批准</button>
                    </form>
                    <form
                      className="task-decision-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void act(async () => {
                          await rejectHubTask(token, task.id, { rejectedBy, reason: rejectReason });
                        });
                      }}
                    >
                      <h4>拒绝</h4>
                      <label htmlFor="reject-by">拒绝人</label>
                      <input id="reject-by" data-testid="reject-by" value={rejectedBy} onChange={(e) => setRejectedBy(e.target.value)} />
                      <label htmlFor="reject-reason">理由</label>
                      <input id="reject-reason" data-testid="reject-reason" value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
                      <button className="button" data-testid="reject-button" type="submit" disabled={busy}>拒绝</button>
                    </form>
                  </div>
                )}
              </section>

              <section className="task-actions">
                {task.status === 'approved' && (
                  <button className="button button-primary" data-testid="run-button" type="button" disabled={busy}
                    onClick={() => void act(async () => { await runHubTask(token, task.id); })}>
                    运行任务
                  </button>
                )}
                {taskStatusIsRunning(task.status) && (
                  <button className="button" data-testid="cancel-button" type="button" disabled={busy}
                    onClick={() => void act(async () => { await cancelHubTask(token, task.id, 'cancelled from hub'); })}>
                    取消任务
                  </button>
                )}
                {task.status === 'interrupted' && (
                  <button className="button" data-testid="resolve-button" type="button" disabled={busy}
                    onClick={() => void act(async () => { await resolveHubTaskInterruption(token, task.id); })}>
                    确认进程已停止并处理中断
                  </button>
                )}
                {taskStatusIsTerminal(task.status) && task.worktreeExists && (
                  <button className="button" data-testid="cleanup-button" type="button" disabled={busy}
                    onClick={() => void act(async () => { await cleanupHubTask(token, task.id, { confirm: true }); })}>
                    清理工作树
                  </button>
                )}
                <button className="button" type="button" disabled={busy}
                  onClick={() => void act(async () => { await refreshTask(task.id); })}>
                  刷新
                </button>
              </section>

              {review !== null && review.taskId === task.id && (
                <section className="task-block task-review" data-testid="task-review">
                  <h3>审阅</h3>
                  <p className="source-note">
                    审阅状态：{review.reviewState.kind} · {review.reviewState.reasons.join('；')}
                  </p>
                  {review.unverifiedReason && <p className="error">未验证原因：{review.unverifiedReason}</p>}
                  {review.drift && <p className="source-note">漂移检测：{review.drift.note}</p>}
                  {review.acceptance && (
                    <p>验收：{review.acceptance.approved ? '通过' : '未通过'} · {review.acceptance.reasons.join('；')}</p>
                  )}
                  {review.changes && (
                    <div className="task-changes">
                      <p><strong>改动文件：</strong>{review.changes.files.map((file) => file.status + ' ' + file.path).join('、') || '（无）'}</p>
                      {review.changes.patch && <pre className="task-patch">{review.changes.patch}</pre>}
                    </div>
                  )}
                  {review.checks.map((check) => (
                    <article className="task-check-review" key={check.id}>
                      <p>
                        <strong>{check.title || check.id}</strong>：{check.status}
                        {check.exitCode === null ? '' : '（退出码 ' + check.exitCode + '）'} · 日志可用 {check.logAvailable ? '是' : '否'} · 哈希一致 {check.logShaMatch === null ? '未知' : check.logShaMatch ? '是' : '否'}
                      </p>
                      {check.logExcerpt && <pre className="task-log">{check.logExcerpt}</pre>}
                    </article>
                  ))}
                </section>
              )}
            </>
          )}
        </section>
      </div>
    </section>
  );
}
