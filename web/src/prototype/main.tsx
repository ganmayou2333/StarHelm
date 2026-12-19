import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  isValidElement,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import './styles.css';
import {
  ACCENT_PRESETS,
  accentTokens,
  normalizeHex,
  presetColor,
  type AccentPreset,
  type ThemeMode,
} from './accent';
import {
  STATUS_TEXT,
  changeTotals,
  fixtureFor,
  type ChatMessage,
  type DataMode,
  type ExecutionStep,
  type ProjectData,
  type ReminderData,
  type SessionChange,
  type SessionData,
} from './data';
import {
  ArrowUpIcon,
  BellIcon,
  BranchIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  DetailsIcon,
  FolderIcon,
  MenuIcon,
  MoonIcon,
  MoreIcon,
  PanelRightIcon,
  PlusIcon,
  SlidersIcon,
  StarMark,
  StopIcon,
  SunIcon,
} from './icons';

type ThemePref = 'system' | 'light' | 'dark';
type AccentChoice = { kind: 'preset'; id: string } | { kind: 'custom'; color: string };
type MobilePanel = 'sessions' | 'workspace' | null;

const STORAGE_THEME = 'starhelm.prototype.theme';
const STORAGE_ACCENT = 'starhelm.prototype.accent';
const STORAGE_REDUCE = 'starhelm.prototype.reduce-transparency';

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

function readStored(key: string, fallback: string): string {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A browser without storage still works for this tab.
  }
}

function readThemePref(): ThemePref {
  const value = readStored(STORAGE_THEME, 'system');
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

function readAccentChoice(): AccentChoice {
  const raw = readStored(STORAGE_ACCENT, '');
  if (raw !== '') {
    try {
      const parsed = JSON.parse(raw) as Partial<AccentChoice> & { id?: string };
      if (parsed.kind === 'preset' && typeof parsed.id === 'string' && ACCENT_PRESETS.some((item) => item.id === parsed.id)) {
        return { kind: 'preset', id: parsed.id };
      }
      if (parsed.kind === 'custom') {
        const hex = normalizeHex(String(parsed.color ?? ''));
        if (hex) return { kind: 'custom', color: hex };
      }
    } catch {
      // Fall through to the default accent.
    }
  }
  return { kind: 'preset', id: 'graphite' };
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(value);
}

function currentTime(): string {
  const now = new Date();
  return String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
}

function buildReply(prompt: string): string {
  const excerpt = prompt.replace(/\s+/g, ' ').trim().slice(0, 72);
  return [
    '### 已按你的要求继续更新',
    '',
    '收到：「' + excerpt + '」。这一轮我在当前工作区里补完了两处改动：',
    '',
    '- 调整 `web/src/styles.css` 里输入栏与工具栏的玻璃层透明度，滚动内容经过时文字仍然清楚。',
    '- 在文件改动里追加一条记录，并保留上一次修改的行数统计。',
    '',
    '```ts',
    'const followUp = ' + JSON.stringify(excerpt) + ';',
    'await verifyWorkbench(followUp);',
    '```',
    '',
    '右侧「文件改动」已经同步更新。你可以继续追问，或切换到其他会话查看。',
  ].join('\n');
}

function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    return navigator.clipboard.writeText(text).catch(() => {
      fallbackCopy(text);
    });
  }
  fallbackCopy(text);
  return Promise.resolve();
}

function fallbackCopy(text: string): void {
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand('copy');
  } catch {
    // The prototype keeps working even when the clipboard is blocked.
  }
  area.remove();
}

function CopyButton({ text, label = '复制', className }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy(): Promise<void> {
    await copyToClipboard(text);
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  }
  return (
    <button
      type="button"
      className={cx('copy-button', className)}
      onClick={() => void copy()}
      aria-label={copied ? label + '（已复制）' : label}
    >
      <span aria-live="polite">{copied ? '已复制' : label}</span>
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
    </button>
  );
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children;
  const className = isValidElement<{ className?: string }>(child) ? child.props.className ?? '' : '';
  const match = /language-([a-zA-Z0-9-]+)/.exec(className);
  const language = match ? match[1] : 'text';
  const code = textOf(child).replace(/\n$/, '');
  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{language}</span>
        <CopyButton text={code} label="复制代码" />
      </div>
      <pre className="code-pre">{children}</pre>
    </div>
  );
}

const markdownComponents: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  a: ({ children, href }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
};

function AgentMarkdown({ children }: { children: string }) {
  return (
    <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
      {children}
    </Markdown>
  );
}

function ExecutionDisclosure({ steps, label }: { steps: readonly ExecutionStep[]; label?: string }) {
  const rawLabel = label ?? '执行过程 · ' + steps.length + ' 步';
  const meta = rawLabel.replace(/^执行过程\s*·\s*/, '');
  return (
    <details className="execution">
      <summary className="execution-summary">
        <span className="execution-chevron" aria-hidden="true">
          <ChevronRightIcon size={13} />
        </span>
        <span className="execution-title">执行过程</span>
        <span className="execution-meta">{meta}</span>
      </summary>
      <ol className="execution-steps">
        {steps.map((step, index) => (
          <li key={step.label + '-' + index} className={'execution-step step-' + step.state}>
            <span className="step-indicator" aria-hidden="true">
              {step.state === 'done' ? <CheckIcon size={11} /> : step.state === 'failed' ? <CloseIcon size={11} /> : null}
            </span>
            <div className="step-copy">
              <span className="step-label">{step.label}</span>
              <code className="step-detail">{step.detail}</code>
            </div>
            <span className="sr-only">
              {step.state === 'done' ? '已完成' : step.state === 'failed' ? '失败' : '进行中'}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

function MoreMenu({
  session,
  onStart,
  onOpenWorkspace,
  onDelete,
}: {
  session: SessionData;
  onStart: () => void;
  onOpenWorkspace: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    setConfirming(false);
    if (returnFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const handler = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        close(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open, close]);

  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() => {
      if (confirming) {
        panelRef.current?.querySelector<HTMLButtonElement>('[data-confirm-cancel]')?.focus();
        return;
      }
      const buttons = panelRef.current
        ? Array.from(panelRef.current.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        : [];
      buttons[0]?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [open, confirming]);

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === 'Tab') {
      const focusables = panelRef.current
        ? Array.from(panelRef.current.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        : [];
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!event.shiftKey && active === last) {
        close(false);
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        close(true);
      }
    }
  }

  return (
    <div className="more-wrap" ref={wrapRef} onKeyDown={handleKeyDown}>
      <button
        ref={triggerRef}
        className="toolbar-button glass-chip more-trigger"
        type="button"
        aria-label="更多…"
        aria-expanded={open}
        aria-controls="more-menu-panel"
        onClick={() => {
          setOpen((value) => !value);
          setConfirming(false);
        }}
      >
        <MoreIcon size={15} />
        <span>更多…</span>
      </button>
      {open && (
        <div id="more-menu-panel" ref={panelRef} className="more-panel glass-strong" role="group" aria-label="更多操作">
          {!confirming ? (
            <>
              <button
                className="menu-item"
                type="button"
                disabled={session.status === 'running'}
                onClick={() => {
                  onStart();
                  close(true);
                }}
              >
                <span>仅启动 Agent</span>
                <span className="menu-item-note">{session.status === 'running' ? '正在运行' : '不发送消息'}</span>
              </button>
              <button
                className="menu-item"
                type="button"
                onClick={() => {
                  onOpenWorkspace();
                  close(true);
                }}
              >
                <span>打开工作区</span>
                <span className="menu-item-note">文件管理器</span>
              </button>
              <div className="menu-divider" role="separator" />
              <button className="menu-item menu-danger" type="button" onClick={() => setConfirming(true)}>
                <span>删除会话</span>
              </button>
            </>
          ) : (
            <div className="menu-confirm">
              <p className="confirm-title">删除这个会话？</p>
              <p className="confirm-copy">工作树里的文件会保留，会话记录会从列表中移除。</p>
              <div className="confirm-actions">
                <button
                  className="menu-item"
                  type="button"
                  data-confirm-cancel
                  onClick={() => {
                    setConfirming(false);
                    requestAnimationFrame(() =>
                      panelRef.current?.querySelector<HTMLButtonElement>('.menu-danger')?.focus(),
                    );
                  }}
                >
                  <span>取消</span>
                </button>
                <button
                  className="menu-item menu-danger"
                  type="button"
                  onClick={() => {
                    onDelete();
                    close(false);
                  }}
                >
                  <span>确认删除</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AppearanceControl({
  themePref,
  onThemePref,
  accentChoice,
  onAccentChoice,
  resolvedAccent,
  resolvedTheme,
  reducedTransparency,
  onReducedTransparency,
}: {
  themePref: ThemePref;
  onThemePref: (value: ThemePref) => void;
  accentChoice: AccentChoice;
  onAccentChoice: (choice: AccentChoice) => void;
  resolvedAccent: string;
  resolvedTheme: ThemeMode;
  reducedTransparency: boolean;
  onReducedTransparency: (value: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [hexDraft, setHexDraft] = useState(resolvedAccent);
  const [hexError, setHexError] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  useEffect(() => {
    setHexDraft(resolvedAccent);
    setHexError('');
  }, [resolvedAccent]);

  useEffect(() => {
    if (!open) return;
    const handler = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) close(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open, close]);

  function applyCustom(value: string): void {
    const hex = normalizeHex(value);
    if (!hex) {
      setHexError('请输入 #RGB 或 #RRGGBB');
      return;
    }
    setHexError('');
    setHexDraft(hex);
    onAccentChoice({ kind: 'custom', color: hex });
  }

  return (
    <div className="appearance-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="foot-button"
        aria-expanded={open}
        aria-controls="appearance-panel"
        onClick={() => setOpen((value) => !value)}
      >
        <SlidersIcon size={14} />
        <span>外观</span>
      </button>
      {open && (
        <div
          id="appearance-panel"
          className="appearance-panel glass-strong"
          role="dialog"
          aria-label="外观设置"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              close(true);
            }
          }}
        >
          <p className="panel-label">外观</p>
          <fieldset className="appearance-group">
            <legend>主题</legend>
            <div className="segmented" role="group" aria-label="主题">
              {([
                ['system', '跟随系统', <DetailsIcon key="s" size={13} />],
                ['light', '浅色', <SunIcon key="l" size={13} />],
                ['dark', '深色', <MoonIcon key="d" size={13} />],
              ] as const).map(([value, label, icon]) => (
                <button
                  key={value}
                  type="button"
                  className="segment"
                  aria-pressed={themePref === value}
                  onClick={() => onThemePref(value)}
                >
                  {icon}
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className="appearance-group">
            <legend>强调色</legend>
            <div className="swatches">
              {ACCENT_PRESETS.map((preset: AccentPreset) => {
                const color = presetColor(preset, resolvedTheme);
                const selected = accentChoice.kind === 'preset' && accentChoice.id === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className="swatch"
                    aria-label={'强调色：' + preset.name}
                    aria-pressed={selected}
                    title={preset.name}
                    onClick={() => onAccentChoice({ kind: 'preset', id: preset.id })}
                  >
                    <span className="swatch-dot" style={{ '--swatch': color } as CSSProperties} />
                    <span className="swatch-name">{preset.name}</span>
                  </button>
                );
              })}
            </div>
            <div className="custom-color-row">
              <label htmlFor="custom-accent">自定义</label>
              <input
                type="color"
                className="color-input"
                aria-label="选择自定义颜色"
                value={normalizeHex(hexDraft) ?? resolvedAccent}
                onChange={(event) => applyCustom(event.target.value)}
              />
              <input
                id="custom-accent"
                className="hex-input"
                aria-label="自定义强调色 HEX"
                value={hexDraft}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  setHexDraft(event.target.value);
                  const hex = normalizeHex(event.target.value);
                  if (hex) {
                    setHexError('');
                    onAccentChoice({ kind: 'custom', color: hex });
                  } else {
                    setHexError('请输入 #RGB 或 #RRGGBB');
                  }
                }}
                onBlur={() => {
                  if (!normalizeHex(hexDraft)) {
                    setHexDraft(resolvedAccent);
                    setHexError('');
                  }
                }}
              />
            </div>
            {hexError !== '' && (
              <p className="field-error" role="alert">
                {hexError}
              </p>
            )}
            <p className="contrast-note">发送、选中与焦点使用强调色；运行、等待、失败保留语义色。</p>
          </fieldset>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={reducedTransparency}
              onChange={(event) => onReducedTransparency(event.target.checked)}
            />
            <span className="toggle-copy">
              <span>减少透明度</span>
              <span className="toggle-hint">玻璃工具栏、输入栏与菜单改用实底</span>
            </span>
          </label>
        </div>
      )}
    </div>
  );
}

function DataToggle({ mode, onChange }: { mode: DataMode; onChange: (mode: DataMode) => void }) {
  return (
    <div className="data-toggle" role="group" aria-label="原型数据">
      <span className="data-toggle-label">原型数据</span>
      <div className="segmented segmented-small">
        <button type="button" className="segment" aria-pressed={mode === 'demo'} onClick={() => onChange('demo')}>
          示例
        </button>
        <button type="button" className="segment" aria-pressed={mode === 'worst'} onClick={() => onChange('worst')}>
          极限
        </button>
      </div>
    </div>
  );
}

function Sidebar({
  projects,
  sessions,
  activeSessionId,
  activeProjectId,
  themePref,
  onThemePref,
  accentChoice,
  onAccentChoice,
  resolvedAccent,
  resolvedTheme,
  reducedTransparency,
  onReducedTransparency,
  onSelectSession,
  onNewSession,
  onShowReminders,
  onNotice,
  mode,
  onModeChange,
  mobileOpen,
  onClose,
}: {
  projects: readonly ProjectData[];
  sessions: readonly SessionData[];
  activeSessionId: string;
  activeProjectId: string;
  themePref: ThemePref;
  onThemePref: (value: ThemePref) => void;
  accentChoice: AccentChoice;
  onAccentChoice: (choice: AccentChoice) => void;
  resolvedAccent: string;
  resolvedTheme: ThemeMode;
  reducedTransparency: boolean;
  onReducedTransparency: (value: boolean) => void;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onShowReminders: () => void;
  onNotice: (message: string) => void;
  mode: DataMode;
  onModeChange: (mode: DataMode) => void;
  mobileOpen: boolean;
  onClose: () => void;
}) {
  const byId = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  return (
    <aside className="sidebar" id="project-sidebar" aria-label="项目与会话" data-open={mobileOpen}>
      <div className="sidebar-head">
        <div className="brand">
          <StarMark size={21} />
          <span className="brand-name">星枢</span>
          <span className="brand-latin">StarHelm</span>
        </div>
        <button type="button" className="icon-button mobile-only" aria-label="关闭项目会话" onClick={onClose}>
          <CloseIcon size={17} />
        </button>
      </div>

      <button type="button" className="new-session-button" onClick={onNewSession}>
        <PlusIcon size={15} />
        <span>新建会话</span>
      </button>

      <nav className="side-nav" aria-label="工作台导航">
        <button type="button" className="side-nav-item" aria-current="page">
          会话
        </button>
        <button
          type="button"
          className="side-nav-item"
          onClick={() => onNotice('原型聚焦会话工作台；待办中心与提醒预览在左下角。')}
        >
          待办中心
        </button>
        <button
          type="button"
          className="side-nav-item"
          onClick={() => onNotice('原型聚焦会话工作台；额度与用量沿用现有 Hub 页面。')}
        >
          额度与用量
        </button>
      </nav>

      <div className="projects-scroll">
        <p className="section-label">项目</p>
        {projects.map((project) => {
          const projectSessions = project.sessionIds
            .map((id) => byId.get(id))
            .filter((session): session is SessionData => session !== undefined);
          return (
            <section
              key={project.id}
              className="project-group"
              data-active={project.id === activeProjectId}
              aria-label={project.name}
            >
              <div className="project-head" title={project.path}>
                <span className="project-icon" aria-hidden="true">
                  <FolderIcon size={14} />
                </span>
                <span className="project-name">{project.name}</span>
                <span className="project-count">{projectSessions.length}</span>
              </div>
              <ul className="session-list">
                {projectSessions.map((session) => (
                  <li key={session.id}>
                    <button
                      type="button"
                      className="session-row"
                      aria-current={session.id === activeSessionId ? 'page' : undefined}
                      title={session.title}
                      onClick={() => onSelectSession(session.id)}
                    >
                      <span className={'status-dot status-' + session.status} aria-hidden="true" />
                      <span className="session-row-title">{session.title}</span>
                      <span className="session-row-time">{session.updatedAt}</span>
                      <span className="sr-only">{STATUS_TEXT[session.status]}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>

      <div className="sidebar-foot">
        <p className="hub-line">
          <span className="status-dot" aria-hidden="true" />
          原型 · 模拟会话
        </p>
        <div className="foot-actions">
          <AppearanceControl
            themePref={themePref}
            onThemePref={onThemePref}
            accentChoice={accentChoice}
            onAccentChoice={onAccentChoice}
            resolvedAccent={resolvedAccent}
            resolvedTheme={resolvedTheme}
            reducedTransparency={reducedTransparency}
            onReducedTransparency={onReducedTransparency}
          />
          <button type="button" className="foot-button" onClick={onShowReminders}>
            <BellIcon size={14} />
            <span>演示提醒</span>
          </button>
        </div>
        <DataToggle mode={mode} onChange={onModeChange} />
      </div>
    </aside>
  );
}

function Toolbar({
  session,
  projectName,
  draftOpen,
  onStop,
  onStart,
  onOpenWorkspace,
  onDelete,
  onOpenSessions,
  onOpenWorkspacePanel,
}: {
  session: SessionData | null;
  projectName: string;
  draftOpen: boolean;
  onStop: () => void;
  onStart: () => void;
  onOpenWorkspace: () => void;
  onDelete: () => void;
  onOpenSessions: () => void;
  onOpenWorkspacePanel: () => void;
}) {
  const changeCount = session ? session.changes.length : 0;
  return (
    <header className="toolbar glass" data-testid="session-toolbar">
      <div className="toolbar-left">
        <button type="button" className="icon-button mobile-only" aria-label="查看项目会话" onClick={onOpenSessions}>
          <MenuIcon size={18} />
        </button>
        <div className="toolbar-title">
          <div className="title-line">
            <h1 tabIndex={-1} title={draftOpen ? '新建会话' : session ? session.title : '会话'}>
              {draftOpen ? '新建会话' : session ? session.title : '会话'}
            </h1>
            {!draftOpen && session && (
              <span className={'status-pill status-' + session.status}>
                <span className="status-dot" aria-hidden="true" />
                {STATUS_TEXT[session.status]}
              </span>
            )}
          </div>
          <p className="toolbar-activity">
            <span className="toolbar-project">{draftOpen ? '选择项目' : projectName}</span>
            <span className="dot-sep" aria-hidden="true">·</span>
            <span className="toolbar-activity-text">
              {draftOpen ? '描述任务后创建会话，回复与文件改动会出现在这里' : session ? session.activity : '暂无会话'}
            </span>
          </p>
        </div>
      </div>
      <div className="toolbar-actions">
        {!draftOpen && session && (
          <button
            type="button"
            className="icon-button workspace-trigger"
            aria-label="查看工作区"
            onClick={onOpenWorkspacePanel}
          >
            <PanelRightIcon size={17} />
            {changeCount > 0 && <span className="count-badge">{changeCount}</span>}
          </button>
        )}
        {!draftOpen && session && (
          <>
            <button
              type="button"
              className="toolbar-button glass-chip stop-button"
              aria-label="停止"
              onClick={onStop}
              disabled={session.status !== 'running'}
            >
              <StopIcon size={11} />
              <span>停止</span>
            </button>
            <MoreMenu session={session} onStart={onStart} onOpenWorkspace={onOpenWorkspace} onDelete={onDelete} />
          </>
        )}
      </div>
    </header>
  );
}

function MessageList({ session }: { session: SessionData }) {
  return (
    <ol className="message-list" aria-label="对话记录">
      {session.messages.map((message) => (
        <li key={message.id} className={message.role === 'user' ? 'message-item message-user' : 'message-item message-agent'}>
          {message.role === 'user' ? (
            <div className="user-message">
              <div className="user-bubble">{message.text}</div>
              <span className="message-time">{message.time}</span>
            </div>
          ) : (
            <article className="agent-message">
              <header className="agent-meta">
                <span className="agent-mark" aria-hidden="true">
                  <StarMark size={16} />
                </span>
                <span className="agent-name">执行代理</span>
                <span className="agent-provider">Claude Code</span>
                <span className="message-time">{message.time}</span>
              </header>
              {message.steps && message.steps.length > 0 && (
                <ExecutionDisclosure steps={message.steps} label={message.stepsLabel} />
              )}
              {message.markdown && (
                <div className="agent-doc markdown">
                  <AgentMarkdown>{message.markdown}</AgentMarkdown>
                </div>
              )}
            </article>
          )}
        </li>
      ))}
      {session.status === 'running' && (
        <li className="thinking-row" role="status" aria-live="polite">
          <span className="thinking-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>Agent 正在处理…</span>
        </li>
      )}
    </ol>
  );
}

function Composer({
  value,
  onChange,
  onSend,
  disabled,
  running,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  disabled: boolean;
  running: boolean;
}) {
  function submit(event: FormEvent): void {
    event.preventDefault();
    if (!disabled && value.trim() !== '') onSend();
  }
  return (
    <div className="composer-dock">
      <form className="composer glass" onSubmit={submit}>
        <label className="sr-only" htmlFor="composer-input">
          发送给 Agent 的消息
        </label>
        <textarea
          id="composer-input"
          className="composer-input"
          rows={2}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder="描述下一步，或继续追问…"
          spellCheck={false}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              if (!disabled && value.trim() !== '') onSend();
            }
          }}
        />
        <div className="composer-foot">
          <span className="composer-hint">
            {running ? <span className="composer-running">Agent 正在处理…</span> : 'Ctrl + Enter 发送'}
          </span>
          <button type="submit" className="send-button" disabled={disabled || value.trim() === ''}>
            <span>发送</span>
            <ArrowUpIcon size={15} />
          </button>
        </div>
      </form>
    </div>
  );
}

function WorkspacePanel({
  session,
  projectName,
  draftOpen,
  mobileOpen,
  onClose,
}: {
  session: SessionData | null;
  projectName: string;
  draftOpen: boolean;
  mobileOpen: boolean;
  onClose: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [selectedChangePath, setSelectedChangePath] = useState('');
  useEffect(() => {
    setDetailsOpen(false);
    setSelectedChangePath(session?.changes[0]?.path ?? '');
  }, [session?.id]);
  const totals = session ? changeTotals(session.changes) : { additions: 0, deletions: 0, files: 0 };
  const selectedChange = session
    ? session.changes.find((change) => change.path === selectedChangePath) ?? session.changes[0] ?? null
    : null;
  return (
    <aside className="workspace-panel" id="workspace-panel" aria-label="工作区" data-open={mobileOpen}>
      <div className="workspace-inner">
        <header className="workspace-head">
          <div className="workspace-head-row">
            <h2>工作区</h2>
            <button type="button" className="icon-button mobile-only" aria-label="关闭工作区" onClick={onClose}>
              <CloseIcon size={17} />
            </button>
          </div>
          {!draftOpen && session ? (
            <>
              <div className="workspace-project" title={session.repoPath}>
                <FolderIcon size={15} />
                <span>{projectName}</span>
              </div>
              <div className="branch-row">
                <BranchIcon size={14} />
                <code className="branch-name" title={session.branch}>
                  {session.branch}
                </code>
              </div>
            </>
          ) : (
            <p className="muted workspace-empty">尚未创建会话。填写左侧任务并创建后，这里会显示分支与文件改动。</p>
          )}
        </header>

        {!draftOpen && session && (
          <>
            <section className="changes-section" aria-label="文件改动">
              <div className="section-head">
                <h3>文件改动</h3>
                <span className="changes-summary">
                  {totals.files} 个文件
                  <span className="add"> +{formatNumber(totals.additions)}</span>
                  <span className="del"> −{formatNumber(totals.deletions)}</span>
                </span>
              </div>
              {session.changes.length === 0 ? (
                <p className="empty-note">暂无改动</p>
              ) : (
                <ul className="change-list">
                  {session.changes.map((change: SessionChange) => (
                    <li key={change.status + '-' + change.path}>
                      <button
                        type="button"
                        className="change-row"
                        aria-pressed={selectedChange?.path === change.path}
                        onClick={() => setSelectedChangePath(change.path)}
                      >
                        <span className={'change-status change-' + change.status} title={change.status}>
                          {change.status}
                        </span>
                        <span className="change-path" title={change.path}>
                          {change.path}
                        </span>
                        <span className="change-stat" aria-label={'新增 ' + change.additions + ' 行，删除 ' + change.deletions + ' 行'}>
                          <span className="add">+{formatNumber(change.additions)}</span>
                          <span className="del">−{formatNumber(change.deletions)}</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {selectedChange?.preview && (
                <div className="change-preview" aria-label="改动预览">
                  <div className="change-preview-head">
                    <span>改动预览</span>
                    <CopyButton text={selectedChange.preview} label="复制差异" />
                  </div>
                  <pre className="change-preview-pre">{selectedChange.preview}</pre>
                </div>
              )}
            </section>

            <section className="workspace-details" aria-label="工作区详情">
              <button
                type="button"
                className="details-toggle"
                aria-expanded={detailsOpen}
                aria-controls="workspace-path-details"
                onClick={() => setDetailsOpen((value) => !value)}
              >
                <span>详情</span>
                <span className="details-action">{detailsOpen ? '收起完整路径' : '查看完整路径'}</span>
                <ChevronDownIcon size={14} className={detailsOpen ? 'chevron rotated' : 'chevron'} />
              </button>
              {detailsOpen && (
                <dl className="details-body" id="workspace-path-details">
                  <div>
                    <dt>完整工作区路径</dt>
                    <dd>
                      <code className="full-path">{session.workspacePath}</code>
                      <CopyButton text={session.workspacePath} label="复制路径" />
                    </dd>
                  </div>
                  <div>
                    <dt>仓库路径</dt>
                    <dd>
                      <code className="full-path">{session.repoPath}</code>
                    </dd>
                  </div>
                  <div className="details-pair">
                    <div>
                      <dt>工作区模式</dt>
                      <dd>{session.workspaceMode}</dd>
                    </div>
                    <div>
                      <dt>基础分支</dt>
                      <dd>
                        <code>{session.baseBranch}</code>
                      </dd>
                    </div>
                  </div>
                </dl>
              )}
            </section>
          </>
        )}
      </div>
    </aside>
  );
}

function ReminderStack({
  reminders,
  onGo,
  onDismiss,
}: {
  reminders: readonly ReminderData[];
  onGo: (reminder: ReminderData) => void;
  onDismiss: (key: string) => void;
}) {
  if (reminders.length === 0) return null;
  return (
    <section className="reminder-stack" data-testid="reminder-cards" aria-label="会话提醒">
      {reminders.map((reminder) => (
        <article key={reminder.key} className="reminder-card" data-testid="reminder-card">
          <div className="reminder-copy">
            <p className="reminder-title">{reminder.title}</p>
            <p className="reminder-body">{reminder.body}</p>
          </div>
          <div className="reminder-actions">
            <button type="button" className="reminder-primary" onClick={() => onGo(reminder)}>
              去看看
            </button>
            <button type="button" className="reminder-quiet" onClick={() => onDismiss(reminder.key)}>
              知道了
            </button>
          </div>
        </article>
      ))}
    </section>
  );
}

function NewSession({
  projects,
  defaultProjectId,
  onCreate,
  onCancel,
}: {
  projects: readonly ProjectData[];
  defaultProjectId: string;
  onCreate: (input: { projectId: string; title: string; task: string; workspaceMode: 'worktree' | 'directory' }) => void;
  onCancel: () => void;
}) {
  const [projectId, setProjectId] = useState(defaultProjectId);
  const [title, setTitle] = useState('');
  const [task, setTask] = useState('');
  const [workspaceMode, setWorkspaceMode] = useState<'worktree' | 'directory'>('worktree');
  function submit(event: FormEvent): void {
    event.preventDefault();
    if (task.trim() === '') return;
    onCreate({ projectId, title, task, workspaceMode });
  }
  return (
    <div className="new-session-wrap">
      <form className="new-session-card" onSubmit={submit}>
        <div className="new-session-head">
          <p className="panel-label">新建会话</p>
          <h2>描述这一步想让 Agent 完成什么</h2>
          <p className="new-session-copy">选择项目并描述任务，创建后立即发送；回复、文件改动和工作区会一起出现。</p>
        </div>
        <div className="form-field">
          <label htmlFor="ns-project">项目</label>
          <select id="ns-project" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label htmlFor="ns-title">会话名称</label>
          <input
            id="ns-title"
            value={title}
            placeholder="例如：修复登录页样式"
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        <fieldset className="form-field">
          <legend>工作区模式</legend>
          <div className="segmented" role="group" aria-label="工作区模式">
            <button
              type="button"
              className="segment"
              aria-pressed={workspaceMode === 'worktree'}
              onClick={() => setWorkspaceMode('worktree')}
            >
              独立工作树
            </button>
            <button
              type="button"
              className="segment"
              aria-pressed={workspaceMode === 'directory'}
              onClick={() => setWorkspaceMode('directory')}
            >
              普通目录
            </button>
          </div>
        </fieldset>
        <div className="form-field">
          <label htmlFor="ns-task">任务</label>
          <textarea
            id="ns-task"
            rows={4}
            value={task}
            placeholder="描述你想让 Agent 完成的事…"
            onChange={(event) => setTask(event.target.value)}
          />
        </div>
        <div className="form-actions">
          <button type="submit" className="primary-button" disabled={task.trim() === ''}>
            <ArrowUpIcon size={15} />
            <span>创建会话</span>
          </button>
          <button type="button" className="ghost-button" onClick={onCancel}>
            取消
          </button>
        </div>
      </form>
    </div>
  );
}

function App() {
  const initialParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const initialMode: DataMode = initialParams.get('data') === 'worst' ? 'worst' : 'demo';
  const initialFixture = fixtureFor(initialMode);

  const [mode, setMode] = useState<DataMode>(initialMode);
  const [projects, setProjects] = useState<ProjectData[]>(() => [...initialFixture.projects]);
  const [sessions, setSessions] = useState<SessionData[]>(() => [...initialFixture.sessions]);
  const [activeSessionId, setActiveSessionId] = useState<string>(initialFixture.defaultSessionId);
  const [draftOpen, setDraftOpen] = useState(false);
  const [reminders, setReminders] = useState<ReminderData[]>(() =>
    initialParams.get('reminders') === '1' ? [...initialFixture.reminders] : [],
  );
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>(null);
  const [hostBadge, setHostBadge] = useState(false);
  const [notice, setNotice] = useState('');
  const [prompt, setPrompt] = useState('');

  const [themePref, setThemePref] = useState<ThemePref>(readThemePref);
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {
      return false;
    }
  });
  const [accentChoice, setAccentChoice] = useState<AccentChoice>(readAccentChoice);
  const [reducedTransparency, setReducedTransparency] = useState<boolean>(() => readStored(STORAGE_REDUCE, '0') === '1');

  const resolvedTheme: ThemeMode = themePref === 'system' ? (systemDark ? 'dark' : 'light') : themePref;
  const activePreset = accentChoice.kind === 'preset' ? ACCENT_PRESETS.find((item) => item.id === accentChoice.id) : undefined;
  const resolvedAccent = accentChoice.kind === 'custom'
    ? accentChoice.color
    : activePreset
      ? presetColor(activePreset, resolvedTheme)
      : presetColor(ACCENT_PRESETS[0], resolvedTheme);
  const tokens = useMemo(() => accentTokens(resolvedAccent, resolvedTheme), [resolvedAccent, resolvedTheme]);

  const workbenchRef = useRef<HTMLDivElement>(null);
  const mobileOpenerRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastActiveRef = useRef('');
  const lastCountRef = useRef(0);
  const timers = useRef<Set<number>>(new Set());
  const noticeTimer = useRef<number | undefined>(undefined);

  // The static preview host injects a floating badge at the bottom-right; on a
  // 390px screen it sits on top of the send button, so reserve clearance there.
  useEffect(() => {
    const detect = (): void => setHostBadge(document.getElementById('minimax-floating-ball') !== null);
    detect();
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    const observer = new MutationObserver(detect);
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let media: MediaQueryList | null = null;
    try {
      media = window.matchMedia('(prefers-color-scheme: dark)');
    } catch {
      media = null;
    }
    if (!media) return;
    const listener = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = resolvedTheme;
    root.style.colorScheme = resolvedTheme;
    root.style.setProperty('--accent', tokens.accent);
    root.style.setProperty('--accent-ink', tokens.ink);
    root.style.setProperty('--accent-ring', tokens.ring);
    root.style.setProperty('--accent-tint', tokens.tint);
    root.style.setProperty('--accent-edge', tokens.edge);
  }, [resolvedTheme, tokens]);

  useEffect(() => {
    writeStored(STORAGE_THEME, themePref);
  }, [themePref]);

  useEffect(() => {
    writeStored(STORAGE_ACCENT, JSON.stringify(accentChoice));
  }, [accentChoice]);

  useEffect(() => {
    writeStored(STORAGE_REDUCE, reducedTransparency ? '1' : '0');
  }, [reducedTransparency]);

  useEffect(
    () => () => {
      for (const id of timers.current) window.clearTimeout(id);
      window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  const later = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.current.delete(id);
      fn();
    }, ms);
    timers.current.add(id);
  }, []);

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(''), 2600);
  }, []);

  const updateSession = useCallback((id: string, updater: (session: SessionData) => SessionData) => {
    setSessions((current) => current.map((session) => (session.id === id ? updater(session) : session)));
  }, []);

  const activeSession = useMemo(
    () => sessions.find((session) => session.id === activeSessionId) ?? sessions[0] ?? null,
    [sessions, activeSessionId],
  );
  const activeProject = useMemo(
    () => projects.find((project) => project.id === activeSession?.projectId) ?? projects[0] ?? null,
    [projects, activeSession],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || draftOpen) return;
    const activeId = activeSession?.id ?? '';
    const count = activeSession?.messages.length ?? 0;
    if (activeId !== lastActiveRef.current) {
      lastActiveRef.current = activeId;
      lastCountRef.current = count;
      el.scrollTop = 0;
      return;
    }
    if (count > lastCountRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    lastCountRef.current = count;
  }, [activeSession?.id, activeSession?.messages.length, draftOpen]);

  // Keep floating reminders above the composer at every width and text zoom.
  useEffect(() => {
    const root = workbenchRef.current;
    if (!root) return;
    const dock = root.querySelector<HTMLElement>('.composer-dock');
    if (!dock) {
      root.style.removeProperty('--composer-clearance');
      return;
    }
    const update = (): void => {
      const height = Math.round(dock.getBoundingClientRect().height);
      root.style.setProperty('--composer-clearance', height + 12 + 'px');
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(dock);
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [draftOpen, activeSession?.id, activeSession?.status]);

  // Pattern adapted from LibreChat Artifacts (MIT): remember the trigger before
  // a drawer opens and return focus to it on close.
  const openMobilePanel = useCallback((panel: MobilePanel) => {
    mobileOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMobilePanel(panel);
  }, []);

  const closeMobilePanel = useCallback((restoreFocus = true) => {
    setMobilePanel(null);
    if (!restoreFocus) return;
    const opener = mobileOpenerRef.current;
    requestAnimationFrame(() => {
      if (opener && document.contains(opener)) opener.focus();
      else document.querySelector<HTMLElement>('.toolbar h1')?.focus();
    });
  }, []);

  const selectSession = useCallback((id: string) => {
    const fromMobile = mobilePanel !== null;
    setDraftOpen(false);
    setActiveSessionId(id);
    setMobilePanel(null);
    setPrompt('');
    if (fromMobile) requestAnimationFrame(() => document.querySelector<HTMLElement>('.toolbar h1')?.focus());
  }, [mobilePanel]);

  const startDraft = useCallback(() => {
    const fromMobile = mobilePanel !== null;
    setDraftOpen(true);
    setMobilePanel(null);
    setPrompt('');
    if (fromMobile) requestAnimationFrame(() => document.getElementById('ns-title')?.focus());
  }, [mobilePanel]);

  useEffect(() => {
    if (mobilePanel === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMobilePanel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobilePanel, closeMobilePanel]);

  const sendPrompt = useCallback(() => {
    const text = prompt.trim();
    if (!activeSession || text === '' || activeSession.status === 'running') return;
    const sessionId = activeSession.id;
    const userMessage: ChatMessage = {
      id: 'u-' + Date.now(),
      role: 'user',
      time: currentTime(),
      text,
    };
    setPrompt('');
    updateSession(sessionId, (session) => ({
      ...session,
      status: 'running',
      activity: 'Agent 正在处理你的请求，完成后会更新回复与文件改动',
      messages: [...session.messages, userMessage],
    }));
    later(() => {
      updateSession(sessionId, (session) => {
        const additions = 12;
        const deletions = 3;
        const preview = [
          '@@ -1030,6 +1030,10 @@ .composer {',
          '  backdrop-filter: blur(26px) saturate(165%);',
          '+  background: color-mix(in srgb, var(--glass-bg) 94%, transparent);',
          '+  border-color: var(--line-strong);',
          '}',
        ].join('\n');
        const existing = session.changes.findIndex((change) => change.path === 'web/src/prototype/styles.css');
        const changes: SessionChange[] =
          existing >= 0
            ? session.changes.map((change, index) =>
                index === existing
                  ? {
                      ...change,
                      additions: change.additions + additions,
                      deletions: change.deletions + deletions,
                      preview,
                    }
                  : change,
              )
            : [...session.changes, { status: 'M', path: 'web/src/prototype/styles.css', additions, deletions, preview }];
        const reply: ChatMessage = {
          id: 'a-' + Date.now(),
          role: 'agent',
          time: currentTime(),
          stepsLabel: '执行过程 · 2 步 · 刚刚',
          steps: [
            { label: '读取会话上下文', detail: 'web/src/prototype/main.tsx', state: 'done' },
            { label: '更新工作区文件', detail: 'web/src/prototype/styles.css', state: 'done' },
          ],
          markdown: buildReply(text),
        };
        return {
          ...session,
          status: 'done',
          activity: '回复完成，文件改动已更新，等待你的下一步',
          updatedAt: '刚刚',
          changes,
          messages: [...session.messages, reply],
        };
      });
    }, 1300);
  }, [activeSession, later, prompt, updateSession]);

  const createSession = useCallback(
    (input: { projectId: string; title: string; task: string; workspaceMode: 'worktree' | 'directory' }) => {
      const project = projects.find((item) => item.id === input.projectId) ?? projects[0];
      if (!project) return;
      const id = 's-' + Date.now();
      const task = input.task.trim();
      const title = input.title.trim() || task.slice(0, 22) || '未命名会话';
      const slug = 'session-' + Math.random().toString(36).slice(2, 8);
      const prefix = project.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'starhelm';
      const workspaceMode = input.workspaceMode === 'directory' ? '普通目录' : '独立工作树';
      const workspacePath = workspaceMode === '普通目录'
        ? project.path
        : project.path + '\\.worktrees\\' + slug;
      const created: SessionData = {
        id,
        projectId: project.id,
        title,
        status: 'running',
        activity: 'Agent 正在准备独立工作树并处理任务…',
        updatedAt: '刚刚',
        branch: prefix + '/' + slug,
        workspaceMode,
        repoPath: project.path,
        workspacePath,
        baseBranch: 'main',
        changes: [],
        messages: [{ id: 'u-' + Date.now(), role: 'user', time: currentTime(), text: task }],
      };
      setSessions((current) => [created, ...current]);
      setProjects((current) =>
        current.map((item) =>
          item.id === project.id ? { ...item, sessionIds: [id, ...item.sessionIds] } : item,
        ),
      );
      setActiveSessionId(id);
      setDraftOpen(false);
      setMobilePanel(null);
      later(() => {
        updateSession(id, (session) => ({
          ...session,
          status: 'done',
          activity: '首轮任务已完成，工作区已更新',
          updatedAt: '刚刚',
          changes: [
            {
              status: 'M',
              path: 'README.md',
              additions: 6,
              deletions: 1,
              preview: [
                '@@ -18,6 +18,10 @@ npm --prefix web run build',
                '+## 会话工作台',
                '+',
                '+左栏按项目组织会话，中间是对话与输入，右栏显示文件改动。',
              ].join('\n'),
            },
          ],
          messages: [
            ...session.messages,
            {
              id: 'a-' + Date.now(),
              role: 'agent',
              time: currentTime(),
              stepsLabel: '执行过程 · 2 步 · 4 秒',
              steps: [
                { label: '创建独立工作树', detail: workspacePath, state: 'done' },
                { label: '完成首轮任务', detail: 'README.md', state: 'done' },
              ],
              markdown: buildReply(task),
            },
          ],
        }));
      }, 1400);
    },
    [later, projects, updateSession],
  );

  const deleteSession = useCallback(
    (id: string) => {
      const remaining = sessions.filter((session) => session.id !== id);
      setSessions(remaining);
      setProjects((current) =>
        current.map((project) => ({ ...project, sessionIds: project.sessionIds.filter((item) => item !== id) })),
      );
      if (activeSessionId === id) {
        setActiveSessionId(remaining[0]?.id ?? '');
      }
      showNotice('会话已从原型列表中移除');
    },
    [activeSessionId, sessions, showNotice],
  );

  const startOnly = useCallback(() => {
    if (!activeSession) return;
    updateSession(activeSession.id, (session) => ({
      ...session,
      status: 'running',
      activity: 'Agent 已启动，等待你的任务；直接发送消息即可',
    }));
    showNotice('已在原型中启动 Agent');
  }, [activeSession, showNotice, updateSession]);

  const stopActive = useCallback(() => {
    if (!activeSession) return;
    updateSession(activeSession.id, (session) => ({
      ...session,
      status: 'stopped',
      activity: '已停止，等待你的下一步',
    }));
  }, [activeSession, updateSession]);

  const showDemoReminders = useCallback(() => {
    const current = fixtureFor(mode);
    setReminders(current.reminders.map((reminder) => ({ ...reminder })));
  }, [mode]);

  const applyMode = useCallback((next: DataMode) => {
    const fixture = fixtureFor(next);
    setMode(next);
    setProjects([...fixture.projects]);
    setSessions([...fixture.sessions]);
    setActiveSessionId(fixture.defaultSessionId);
    setDraftOpen(false);
    setPrompt('');
    setMobilePanel(null);
    setReminders(initialParams.get('reminders') === '1' ? [...fixture.reminders] : []);
    const url = new URL(window.location.href);
    if (next === 'worst') url.searchParams.set('data', 'worst');
    else url.searchParams.delete('data');
    window.history.replaceState(null, '', url);
  }, [initialParams]);

  const goToReminder = useCallback(
    (reminder: ReminderData) => {
      setMobilePanel(null);
      setDraftOpen(false);
      if (sessions.some((session) => session.id === reminder.sessionId)) {
        setActiveSessionId(reminder.sessionId);
        setPrompt('');
      } else {
        showNotice('这条提醒对应的会话已不在列表中');
      }
      setReminders((current) => current.filter((item) => item.key !== reminder.key));
    },
    [sessions, showNotice],
  );

  const dismissReminder = useCallback((key: string) => {
    setReminders((current) => current.filter((item) => item.key !== key));
  }, []);

  const activeProjectId = activeSession?.projectId ?? activeProject?.id ?? '';
  const draftProject = activeProject ?? projects[0];

  return (
    <div className="workbench" ref={workbenchRef} data-draft={draftOpen ? 'true' : 'false'} data-host-badge={hostBadge ? 'true' : 'false'} data-reduced-transparency={reducedTransparency ? 'true' : 'false'}>
      <Sidebar
        projects={projects}
        sessions={sessions}
        activeSessionId={activeProjectId === '' ? '' : activeSession?.id ?? ''}
        activeProjectId={activeProjectId}
        themePref={themePref}
        onThemePref={setThemePref}
        accentChoice={accentChoice}
        onAccentChoice={setAccentChoice}
        resolvedAccent={resolvedAccent}
        resolvedTheme={resolvedTheme}
        reducedTransparency={reducedTransparency}
        onReducedTransparency={setReducedTransparency}
        onSelectSession={selectSession}
        onNewSession={startDraft}
        onShowReminders={showDemoReminders}
        onNotice={showNotice}
        mode={mode}
        onModeChange={applyMode}
        mobileOpen={mobilePanel === 'sessions'}
        onClose={() => closeMobilePanel()}
      />

      {mobilePanel !== null && (
        <button
          type="button"
          className="drawer-scrim"
          aria-label="关闭抽屉"
          onClick={() => closeMobilePanel()}
        />
      )}

      <main className="center">
        <Toolbar
          session={activeSession}
          projectName={activeProject?.name ?? ''}
          draftOpen={draftOpen}
          onStop={stopActive}
          onStart={startOnly}
          onOpenWorkspace={() => {
            if (activeSession) showNotice('已在原型中打开工作区：' + activeSession.workspacePath);
          }}
          onDelete={() => {
            if (activeSession) deleteSession(activeSession.id);
          }}
          onOpenSessions={() => openMobilePanel('sessions')}
          onOpenWorkspacePanel={() => openMobilePanel('workspace')}
        />

        {draftOpen ? (
          <div className="conversation-scroll">
            <NewSession
              projects={projects}
              defaultProjectId={draftProject ? draftProject.id : ''}
              onCreate={createSession}
              onCancel={() => setDraftOpen(false)}
            />
          </div>
        ) : activeSession ? (
          <>
            <div className="conversation-scroll" ref={scrollRef} data-testid="conversation-scroll">
              <div className="conversation">
                <MessageList session={activeSession} />
              </div>
            </div>
            <Composer
              value={prompt}
              onChange={setPrompt}
              onSend={sendPrompt}
              disabled={activeSession.status === 'running'}
              running={activeSession.status === 'running'}
            />
          </>
        ) : (
          <div className="empty-center">
            <StarMark size={28} />
            <h2>还没有会话</h2>
            <p>选择一个项目，新建会话后开始工作。</p>
            <button type="button" className="primary-button" onClick={startDraft}>
              <PlusIcon size={15} />
              <span>新建会话</span>
            </button>
          </div>
        )}

        {notice !== '' && (
          <div className="prototype-toast glass-strong" role="status" aria-live="polite">
            {notice}
          </div>
        )}
      </main>

      <WorkspacePanel
        session={draftOpen ? null : activeSession}
        projectName={activeProject?.name ?? ''}
        draftOpen={draftOpen}
        mobileOpen={mobilePanel === 'workspace'}
        onClose={() => closeMobilePanel()}
      />

      <ReminderStack reminders={reminders} onGo={goToReminder} onDismiss={dismissReminder} />
    </div>
  );
}

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<App />);
}
