export type DataMode = 'demo' | 'worst';
export type SessionStatus = 'done' | 'running' | 'waiting' | 'failed' | 'stopped';

export interface SessionChange {
  readonly status: 'M' | 'A' | 'D' | 'R';
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly preview?: string;
}

export interface ExecutionStep {
  readonly label: string;
  readonly detail: string;
  readonly state: 'done' | 'running' | 'failed';
}

export interface ChatMessage {
  readonly id: string;
  readonly role: 'user' | 'agent';
  readonly time: string;
  readonly text?: string;
  readonly markdown?: string;
  readonly steps?: readonly ExecutionStep[];
  readonly stepsLabel?: string;
}

export interface SessionData {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: SessionStatus;
  readonly activity: string;
  readonly updatedAt: string;
  readonly branch: string;
  readonly workspaceMode: '独立工作树' | '普通目录';
  readonly repoPath: string;
  readonly workspacePath: string;
  readonly baseBranch: string;
  readonly changes: readonly SessionChange[];
  readonly messages: readonly ChatMessage[];
}

export interface ProjectData {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly sessionIds: readonly string[];
}

export interface ReminderData {
  readonly key: string;
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly title: string;
  readonly body: string;
}

export interface PrototypeFixture {
  readonly projects: readonly ProjectData[];
  readonly sessions: readonly SessionData[];
  readonly reminders: readonly ReminderData[];
  readonly defaultProjectId: string;
  readonly defaultSessionId: string;
}

export const STATUS_TEXT: Record<SessionStatus, string> = {
  done: '已完成',
  running: '运行中',
  waiting: '等待确认',
  failed: '失败',
  stopped: '已停止',
};

const demoWorkbenchMarkdown = [
  '### 会话工作台三栏已对齐',
  '',
  '我把三栏的比例和阅读层级重新收了一版：左栏 **248px** 按项目收拢会话，中间保留约 **720px** 的阅读列，右栏 **320px** 把文件改动提到最前。工具栏、输入栏和「更多」菜单改用轻量玻璃材质，正文与文件列表保持实底，浅色和深色使用同一套层级。',
  '',
  '- **左栏**：项目标题固定一行，过长时省略；会话行 36px，状态只保留小圆点和文字。',
  '- **中间**：用户消息用简洁气泡，Agent 回复按文档排版；执行过程默认折叠，需要时再展开。',
  '- **右栏**：项目与分支放在头部，完整工作区路径收进「详情」。',
  '',
  '验证脚本补上了 390px 下的两条提醒检查，核心断言如下：',
  '',
  '```ts',
  "const cards = mobile.getByTestId('reminder-card');",
  'await cards.nth(1).scrollIntoViewIfNeeded();',
  "await cards.nth(1).getByRole('button', { name: '去看看' }).tap();",
  "await expect(mobile.locator('h1')).toContainText('修复 Windows 启动脚本');",
  '```',
  '',
  '如果第二张卡片的操作按钮在 390px 下仍被裁切，我会把卡片栈改成可滚动容器，并让输入栏固定在它下方。当前版本在 390 × 844 与 390 × 600 下都能滚动到第二张卡片并点按「去看看」。',
].join('\n');

const demoWinScriptMarkdown = [
  '启动脚本在 PowerShell 5.1 下的问题已经复现：`npx` 失败时 `$LASTEXITCODE` 被后面的管道吞掉，脚本以 0 退出。',
  '',
  '我在启动入口补了显式退出码检查，并把错误输出保留到日志里：',
  '',
  '```powershell',
  'npm --prefix web run build',
  'if ($LASTEXITCODE -ne 0) {',
  "  throw 'web build failed with exit code ' + $LASTEXITCODE",
  '}',
  '```',
  '',
  '同时在 `README.md` 里补了 PowerShell 5.1 与 PowerShell 7 的对照说明。',
].join('\n');

const demoAcpMarkdown = [
  '桥接进程退出时目前只留下了一条原始错误，我整理了三条路径：',
  '',
  '1. 握手前退出：返回 `AdapterLaunchFailed`，附带命令来源与退出码。',
  '2. 握手后退出：写入 `session.exited`，并把退出证据展示在会话页。',
  '3. 登录状态未知：不直接拒绝会话，等 `_auth/status_update` 推送。',
  '',
  '第二次运行在 **anchor 校验** 步骤失败，原因是本机没有配置测试账户；代码改动已经留在工作树里，等待补齐环境后继续。',
].join('\n');

const demoReleaseMarkdown = [
  '发布前检查清单先整理成了 6 组，等你确认后再运行检查脚本：',
  '',
  '- 构建与产物：`npm run build`、`npm --prefix web run build`',
  '- 静态检查：`npm --prefix web run typecheck`、`git diff --check`',
  '- 测试：会话 API、Hub Web 渲染、390px 提醒交互',
  '- 打包：安装器横幅、许可证与未签名提示',
  '- 发布：变更日志、版本号、回滚说明',
  '- 收尾：关闭 Draft、附远端 SHA 与验证结果',
  '',
  '需要我现在开始跑第一组吗？',
].join('\n');

const demoHomepageMarkdown = [
  '首页排版改成了 12 列栅格，首屏标题与目录之间留出 96px 呼吸空间。',
  '',
  '- 正文字号从 15px 提到 16px，行高 1.7',
  '- 目录固定在左侧 200px，文章区最大宽度 720px',
  '- 长标题改为两行内平衡换行',
  '',
  '深浅两版都已截图，可以在工作区里对照查看。',
].join('\n');

const demoTopicsMarkdown = [
  '十月选题先收了 4 个方向：',
  '',
  '1. 本地 Agent 的权限边界',
  '2. 工作树与隔离目录的取舍',
  '3. 为什么状态颜色要克制',
  '4. 一条会话的完整生命周期',
  '',
  '每篇先写 120 字摘要，确认后再展开。',
].join('\n');

const demoInstallerMarkdown = [
  '安装包横幅确认使用 Inno Setup 默认样式，许可证页展示 Apache-2.0 与「未签名」提示。',
  '',
  '签名检查会在构建后单独运行，不会阻断本地打包。',
].join('\n');

const demoProjects: readonly ProjectData[] = [
  {
    id: 'starhelm',
    name: 'StarHelm',
    path: 'C:\\Users\\demo\\Projects\\StarHelm',
    sessionIds: ['s-workbench', 's-win-script', 's-acp-errors', 's-release-check'],
  },
  {
    id: 'bimonthly',
    name: '半月刊站点',
    path: 'C:\\Users\\demo\\Projects\\bimonthly-site',
    sessionIds: ['s-homepage', 's-topics'],
  },
  {
    id: 'long-project',
    name: 'StarHelm 桌面端升级与发布自动化流水线（Windows 安装器与签名）',
    path: 'C:\\Users\\demo\\Projects\\StarHelm-Desktop-Release-Automation',
    sessionIds: ['s-installer-banner'],
  },
];

const demoStarhelm = 'C:\\Users\\demo\\Projects\\StarHelm';

const demoSessionList: readonly SessionData[] = [
  {
    id: 's-workbench',
    projectId: 'starhelm',
    title: '完善会话工作台样式',
    status: 'done',
    activity: '刚刚更新了 3 个文件，等待你的下一步',
    updatedAt: '2 分钟前',
    branch: 'starhelm/session-workbench',
    workspaceMode: '独立工作树',
    repoPath: demoStarhelm,
    workspacePath: 'C:\\Users\\demo\\Projects\\StarHelm\\.worktrees\\session-workbench',
    baseBranch: 'main',
    changes: [
      {
        status: 'M',
        path: 'web/src/styles.css',
        additions: 42,
        deletions: 8,
        preview: [
          '@@ -1018,9 +1018,17 @@ .toolbar {',
          '  height: 60px;',
          '  padding: 0 16px;',
          '}',
          '+.composer {',
          '+  background: var(--glass-bg);',
          '+  backdrop-filter: blur(26px) saturate(165%);',
          '+  border-radius: 20px;',
          '+}',
        ].join('\n'),
      },
      {
        status: 'M',
        path: 'web/src/views/session-detail.tsx',
        additions: 27,
        deletions: 6,
        preview: [
          '@@ -414,7 +414,12 @@ export function SessionConversation(',
          '  return (',
          '    <section className="detail" data-testid="session-detail">',
          '-      <header className="detail-header">',
          '+      <header className="detail-header glass">',
          '        <div className="detail-title">',
          '+          <span className="status-pill">{statusText(status)}</span>',
        ].join('\n'),
      },
      {
        status: 'M',
        path: 'web/src/views/session-wall.tsx',
        additions: 18,
        deletions: 4,
        preview: [
          '@@ -158,6 +158,10 @@ export function SessionWall(',
          '  <h2 id="agent-create-title">新建会话</h2>',
          '+  <p className="muted">',
          '+    选择项目后创建独立工作树会话。',
          '+  </p>',
        ].join('\n'),
      },
    ],
    messages: [
      {
        id: 'm1',
        role: 'user',
        time: '14:28',
        text: '把会话详情页整理成三栏工作台：左栏按项目收会话，中间是对话和输入，右栏放工作区改动。工具栏、输入栏和「更多」菜单想试试轻量的 Liquid Glass，正文保持实底。',
      },
      {
        id: 'm2',
        role: 'agent',
        time: '14:32',
        stepsLabel: '执行过程 · 4 步 · 18 秒',
        steps: [
          { label: '读取现有布局', detail: 'web/src/views/session-detail.tsx · web/src/styles.css', state: 'done' },
          { label: '调整三栏比例与玻璃控件', detail: '248px / minmax(0, 1fr) / 320px', state: 'done' },
          { label: '运行类型检查', detail: 'npm --prefix web run typecheck', state: 'done' },
          { label: '运行前端构建', detail: 'npm --prefix web run build', state: 'done' },
        ],
        markdown: demoWorkbenchMarkdown,
      },
    ],
  },
  {
    id: 's-win-script',
    projectId: 'starhelm',
    title: '修复 Windows 启动脚本',
    status: 'done',
    activity: '已修复启动脚本并验证 PowerShell 5.1 退出码',
    updatedAt: '18 分钟前',
    branch: 'starhelm/fix-windows-start-script',
    workspaceMode: '独立工作树',
    repoPath: demoStarhelm,
    workspacePath: 'C:\\Users\\demo\\Projects\\StarHelm\\.worktrees\\fix-windows-start-script',
    baseBranch: 'main',
    changes: [
      {
        status: 'M',
        path: 'scripts/start-hub.ps1',
        additions: 16,
        deletions: 5,
        preview: [
          '@@ -12,6 +12,10 @@ npm --prefix web run build',
          '+if ($LASTEXITCODE -ne 0) {',
          "+  throw 'web build failed with exit code ' + $LASTEXITCODE",
          '+}',
        ].join('\n'),
      },
      { status: 'M', path: 'README.md', additions: 4, deletions: 1 },
    ],
    messages: [
      {
        id: 'w1',
        role: 'user',
        time: '13:42',
        text: '启动脚本在 PowerShell 5.1 下会吞掉错误码，帮我补一个复现和修复。',
      },
      {
        id: 'w2',
        role: 'agent',
        time: '13:51',
        stepsLabel: '执行过程 · 3 步 · 12 秒',
        steps: [
          { label: '复现退出码丢失', detail: 'powershell.exe -NoProfile -File scripts/start-hub.ps1', state: 'done' },
          { label: '补上退出码检查', detail: 'scripts/start-hub.ps1', state: 'done' },
          { label: '在 PowerShell 5.1 下重跑', detail: '退出码 0 / 1 两条路径均符合预期', state: 'done' },
        ],
        markdown: demoWinScriptMarkdown,
      },
    ],
  },
  {
    id: 's-acp-errors',
    projectId: 'starhelm',
    title: '补齐 ACP 桥接错误处理',
    status: 'failed',
    activity: '桥接进程在 anchor 校验步骤失败：退出码 1',
    updatedAt: '1 小时前',
    branch: 'starhelm/acp-bridge-errors',
    workspaceMode: '独立工作树',
    repoPath: demoStarhelm,
    workspacePath: 'C:\\Users\\demo\\Projects\\StarHelm\\.worktrees\\acp-bridge-errors',
    baseBranch: 'main',
    changes: [
      {
        status: 'M',
        path: 'src/hub/adapters/acp/client.ts',
        additions: 31,
        deletions: 7,
        preview: [
          '@@ -84,7 +84,12 @@ export class AcpClient {',
          '-  if (!this.client) throw new Error(\'client missing\');',
          '+  if (!this.client) {',
          '+    fail(ErrorCode.AdapterLaunchFailed, \'桥接进程不可用\');',
          '+  }',
        ].join('\n'),
      },
    ],
    messages: [
      {
        id: 'a1',
        role: 'user',
        time: '12:36',
        text: '把桥接进程异常退出的路径整理成可读错误。',
      },
      {
        id: 'a2',
        role: 'agent',
        time: '12:58',
        stepsLabel: '执行过程 · 3 步 · 失败于第 3 步',
        steps: [
          { label: '梳理退出路径', detail: 'src/hub/adapters/acp/client.ts', state: 'done' },
          { label: '补上错误映射', detail: 'AdapterLaunchFailed / AdapterAuthRequired', state: 'done' },
          { label: '运行桥接测试', detail: '本机没有配置测试账户，退出码 1', state: 'failed' },
        ],
        markdown: demoAcpMarkdown,
      },
    ],
  },
  {
    id: 's-release-check',
    projectId: 'starhelm',
    title: '整理发布前检查清单',
    status: 'waiting',
    activity: '等待确认：运行发布前检查脚本',
    updatedAt: '2 小时前',
    branch: 'starhelm/release-checklist',
    workspaceMode: '独立工作树',
    repoPath: demoStarhelm,
    workspacePath: 'C:\\Users\\demo\\Projects\\StarHelm\\.worktrees\\release-checklist',
    baseBranch: 'main',
    changes: [{ status: 'A', path: 'docs/release-checklist.md', additions: 58, deletions: 0 }],
    messages: [
      {
        id: 'r1',
        role: 'user',
        time: '11:20',
        text: '整理一份发布前检查清单，先列出步骤，不要直接运行检查。',
      },
      {
        id: 'r2',
        role: 'agent',
        time: '11:24',
        markdown: demoReleaseMarkdown,
      },
    ],
  },
  {
    id: 's-homepage',
    projectId: 'bimonthly',
    title: '重构首页排版',
    status: 'done',
    activity: '已更新首页栅格与字号，等待你查看截图',
    updatedAt: '昨天',
    branch: 'bimonthly/homepage-layout',
    workspaceMode: '独立工作树',
    repoPath: 'C:\\Users\\demo\\Projects\\bimonthly-site',
    workspacePath: 'C:\\Users\\demo\\Projects\\bimonthly-site\\.worktrees\\homepage-layout',
    baseBranch: 'main',
    changes: [
      { status: 'M', path: 'src/pages/index.astro', additions: 64, deletions: 22 },
      { status: 'A', path: 'src/styles/type.css', additions: 38, deletions: 0 },
    ],
    messages: [
      {
        id: 'h1',
        role: 'user',
        time: '昨天 16:08',
        text: '把首页排版重新收一下：目录固定在左边，正文更宽一点，长标题别断得太碎。',
      },
      {
        id: 'h2',
        role: 'agent',
        time: '昨天 16:19',
        stepsLabel: '执行过程 · 3 步 · 21 秒',
        steps: [
          { label: '查看现有栅格', detail: 'src/pages/index.astro', state: 'done' },
          { label: '调整字号与行高', detail: 'src/styles/type.css', state: 'done' },
          { label: '截图对照浅色与深色', detail: '1440px / 390px', state: 'done' },
        ],
        markdown: demoHomepageMarkdown,
      },
    ],
  },
  {
    id: 's-topics',
    projectId: 'bimonthly',
    title: '十月选题与摘要',
    status: 'done',
    activity: '4 个选题已收齐，等你挑选',
    updatedAt: '3 天前',
    branch: 'bimonthly/october-topics',
    workspaceMode: '独立工作树',
    repoPath: 'C:\\Users\\demo\\Projects\\bimonthly-site',
    workspacePath: 'C:\\Users\\demo\\Projects\\bimonthly-site\\.worktrees\\october-topics',
    baseBranch: 'main',
    changes: [{ status: 'M', path: 'content/2026-10.md', additions: 24, deletions: 2 }],
    messages: [
      { id: 't1', role: 'user', time: '10:02', text: '先给十月准备四个选题，每个写一句摘要。' },
      { id: 't2', role: 'agent', time: '10:09', markdown: demoTopicsMarkdown },
    ],
  },
  {
    id: 's-installer-banner',
    projectId: 'long-project',
    title: '检查安装包横幅与许可证',
    status: 'done',
    activity: '已核对安装器横幅与许可证页',
    updatedAt: '上周',
    branch: 'starhelm-installer/banner-and-license',
    workspaceMode: '独立工作树',
    repoPath: 'C:\\Users\\demo\\Projects\\StarHelm-Desktop-Release-Automation',
    workspacePath: 'C:\\Users\\demo\\Projects\\StarHelm-Desktop-Release-Automation\\.worktrees\\banner-and-license',
    baseBranch: 'main',
    changes: [{ status: 'M', path: 'installer/setup.iss', additions: 12, deletions: 3 }],
    messages: [
      { id: 'i1', role: 'user', time: '上周五', text: '检查安装包横幅和许可证页，不要改签名流程。' },
      { id: 'i2', role: 'agent', time: '上周五', markdown: demoInstallerMarkdown },
    ],
  },
];

export const demoFixture: PrototypeFixture = {
  projects: demoProjects,
  sessions: demoSessionList,
  reminders: [
    {
      key: 'finished:s-win-script#12',
      sessionId: 's-win-script',
      sessionTitle: '修复 Windows 启动脚本',
      title: '会话跑完了',
      body: '「修复 Windows 启动脚本」这一轮跑完了，等你下一步。',
    },
    {
      key: 'finished:s-homepage#7',
      sessionId: 's-homepage',
      sessionTitle: '重构首页排版',
      title: '会话跑完了',
      body: '「重构首页排版」这一轮跑完了，等你下一步。',
    },
  ],
  defaultProjectId: 'starhelm',
  defaultSessionId: 's-workbench',
};

const longToken = '0123456789abcdef'.repeat(28);
const longWorkspacePath =
  'C:\\Users\\alexandra.wisniewska-kowalczyk\\AppData\\Local\\Temp\\starhelm-worktrees\\session-2026-12-19-7f3688a5d425628bccb035c571d8ee8ff088f01a\\enterprise-compliance-audit-and-cross-border-data-transfer-license-application-2026-Q3\\workspaces\\a-very-long-unbroken-directory-name-' +
  longToken;

const worstMarkdown = [
  '### 排查结论：长目录名会让签名校验脚本把路径截断到 260 个字符',
  '',
  '我在临时工作树里复现了 **0x80070005**：安装器把工作区路径交给 PowerShell 脚本时没有加引号，路径里的空格和中文目录名被拆成了多个参数，随后 `Get-AuthenticodeSignature` 读到的其实是一个被截断的路径。下面是我实际执行的排查记录与修复建议，内容比较长，用来检查阅读页在长回复下的行宽、滚动和折叠层级。',
  '',
  '#### 复现步骤',
  '',
  '1. 在包含中文目录名的临时工作区里创建安装器项目，路径长度超过 260 个字符。',
  '2. 执行签名校验脚本，把 `TargetPath` 作为未加引号的参数传入 PowerShell。',
  '3. 观察脚本输出：`Access is denied (0x80070005)`，但文件本身存在且当前账户可读。',
  '4. 用 `-File` 调用改成传递 `-TargetPath` 命名参数后，错误消失。',
  '',
  '#### 关键证据',
  '',
  '完整的路径与时间戳令牌如下，单行很长，代码块应当在自身容器内横向滚动，不能把页面撑宽：',
  '',
  '```powershell',
  '$evidence = "C:\\Users\\alexandra.wisniewska-kowalczyk\\AppData\\Local\\Temp\\starhelm-worktrees\\session-2026-12-19-7f3688a5d425628bccb035c571d8ee8ff088f01a\\enterprise-compliance-audit-and-cross-border-data-transfer-license-application-2026-Q3\\workspaces\\' + longToken + '"',
  'Get-AuthenticodeSignature -LiteralPath $evidence | Format-List Status, StatusMessage, SignerCertificate',
  'Get-ChildItem -LiteralPath (Split-Path -Parent $evidence) -Filter *.ps1 | ForEach-Object { $_.FullName.Length }',
  '```',
  '',
  '我还检查了另外两份脚本和两份文档，确认问题集中在参数引用方式而不是权限本身：',
  '',
  '- `installer/scripts/verify-signature-and-extract-authenticode-timestamp-chain-for-long-unicode-paths.ps1`：未加引号地拼接路径。',
  '- `installer/setup.iss`：`[Run]` 段把 `{app}` 与脚本路径直接拼接，缺少引号。',
  '- `docs/acceptance/issue-117-windows-environment.md`：记录了类似的中文路径案例，但没有覆盖超过 260 个字符的情况。',
  '- `README.md`：安装说明里仍然写着“路径尽量简短”，这会让使用者误以为是自己的问题。',
  '',
  '#### 建议修复',
  '',
  '第一，把脚本调用改成命名参数，并用 `-LiteralPath` 接收路径；第二，在 `setup.iss` 的 `[Run]` 段给参数加引号；第三，补一个针对长目录名的回归用例，断言脚本返回码为 0 且日志里包含完整的 `evidence` 路径。',
  '',
  '#### 为什么不是权限问题',
  '',
  '我对比了同一目录下用资源管理器手动读取文件的权限，当前账户对文件拥有完全控制权限。错误码 `0x80070005` 只是 `Get-AuthenticodeSignature` 在路径不存在时的误导性提示，真正的根因是被截断后的路径指向了一个不存在的位置。把路径加引号之后，同一个账户、同一个文件、同一个签名链都能正常读取。',
  '',
  '这条回复故意写得比较长，用来确认长文档在 1440px 与 390px 下都能保持舒适的阅读宽度；执行过程默认折叠，展开后可以看到每一步的命令和结果；右侧文件改动列表也会出现很长的相对路径，路径需要在栏内换行而不是产生横向滚动。',
].join('\n');

const worstProjects: readonly ProjectData[] = [
  {
    id: 'enterprise-long',
    name: '华东区域多租户数据合规审计与跨境传输许可申请项目（2026 年度第三季度复审）',
    path: 'C:\\Users\\alexandra.wisniewska-kowalczyk\\Documents\\Workspaces\\enterprise-compliance-audit-and-cross-border-data-transfer-license-application-2026-Q3',
    sessionIds: ['s-worst-long', 's-worst-second'],
  },
  {
    id: 'starhelm',
    name: 'StarHelm',
    path: 'C:\\Users\\demo\\Projects\\StarHelm',
    sessionIds: ['s-worst-win'],
  },
];

const worstSessions: readonly SessionData[] = [
  {
    id: 's-worst-long',
    projectId: 'enterprise-long',
    title: '排查 Windows 安装器在超长中文目录下的签名校验失败（错误码 0x80070005）并补充回归测试',
    status: 'failed',
    activity: '上次运行在签名校验步骤失败：Access is denied (0x80070005)，工作区仍保留 3 个未提交改动',
    updatedAt: '2026 年 12 月 19 日 16:43',
    branch:
      'starhelm/session-2026-12-19-fix-windows-installer-signature-validation-in-long-unicode-directory-names-0x80070005-regression',
    workspaceMode: '独立工作树',
    repoPath: worstProjects[0].path,
    workspacePath: longWorkspacePath,
    baseBranch: 'main',
    changes: [
      {
        status: 'M',
        path: 'installer/scripts/verify-signature-and-extract-authenticode-timestamp-chain-for-long-unicode-paths.ps1',
        additions: 1284,
        deletions: 386,
        preview: [
          '@@ -1,4 +1,6 @@ param(',
          '-  [string]$TargetPath,',
          '+  [Parameter(Mandatory)][string]$TargetPath,',
          '+  [string]$TimestampToken = "' + longToken + '"',
          ' )',
        ].join('\n'),
      },
      { status: 'A', path: 'docs/acceptance/2026-12-19-long-path-regression-evidence-with-' + longToken.slice(0, 96) + '.md', additions: 2048, deletions: 0 },
      { status: 'D', path: 'installer/legacy/short-path-workaround.ps1', additions: 0, deletions: 1284 },
      { status: 'R', path: 'installer/setup.iss -> installer/inno/setup.iss', additions: 92, deletions: 14 },
    ],
    messages: [
      {
        id: 'wl1',
        role: 'user',
        time: '16:12',
        text:
          '安装器在长中文路径下一直报 0x80070005，参考链接：https://example.invalid/knowledge-base/windows-installer/authenticode/verification-troubleshooting/reference/' +
          longToken +
          ' 请帮我把复现步骤、证据和修复建议都整理出来，不要省略日志。',
      },
      {
        id: 'wl2',
        role: 'agent',
        time: '16:41',
        stepsLabel: '执行过程 · 5 步 · 失败于第 4 步',
        steps: [
          { label: '读取安装器脚本与说明', detail: 'installer/setup.iss · installer/scripts/verify-signature…ps1', state: 'done' },
          { label: '在临时工作树复现', detail: '0x80070005 · 路径长度 318', state: 'done' },
          { label: '修改参数引用方式', detail: '3 个文件已修改', state: 'done' },
          { label: '运行回归脚本', detail: '签名校验环境缺少证书，退出码 1', state: 'failed' },
          { label: '整理证据与建议', detail: 'docs/acceptance/2026-12-19-long-path-regression-evidence.md', state: 'done' },
        ],
        markdown: worstMarkdown,
      },
    ],
  },
  {
    id: 's-worst-second',
    projectId: 'enterprise-long',
    title: '为超长会话标题准备截断与完整提示能力验证用例（包含 unicode 与 emoji 🚀 以及一个非常非常长的后缀）',
    status: 'done',
    activity: '已完成，等待下一步',
    updatedAt: '昨天',
    branch: 'starhelm/session-' + longToken.slice(0, 48),
    workspaceMode: '独立工作树',
    repoPath: worstProjects[0].path,
    workspacePath: longWorkspacePath + '\\second',
    baseBranch: 'main',
    changes: [{ status: 'M', path: 'README.md', additions: 1, deletions: 0 }],
    messages: [
      { id: 'ws1', role: 'user', time: '昨天', text: '给超长标题加一个完整提示，别把行撑开。' },
      { id: 'ws2', role: 'agent', time: '昨天', markdown: '已经在会话列表为长标题加了 `title` 提示，并在详情页保留完整标题。' },
    ],
  },
  {
    id: 's-worst-win',
    projectId: 'starhelm',
    title: '修复 Windows 启动脚本',
    status: 'done',
    activity: '已完成',
    updatedAt: '18 分钟前',
    branch: 'starhelm/fix-windows-start-script',
    workspaceMode: '独立工作树',
    repoPath: 'C:\\Users\\demo\\Projects\\StarHelm',
    workspacePath: 'C:\\Users\\demo\\Projects\\StarHelm\\.worktrees\\fix-windows-start-script',
    baseBranch: 'main',
    changes: [{ status: 'M', path: 'scripts/start-hub.ps1', additions: 16, deletions: 5 }],
    messages: [
      { id: 'ww1', role: 'user', time: '13:42', text: '启动脚本会吞掉错误码。' },
      { id: 'ww2', role: 'agent', time: '13:51', markdown: demoWinScriptMarkdown },
    ],
  },
];

export const worstFixture: PrototypeFixture = {
  projects: worstProjects,
  sessions: worstSessions,
  reminders: [
    {
      key: 'finished:s-worst-long#41',
      sessionId: 's-worst-long',
      sessionTitle: '排查 Windows 安装器在超长中文目录下的签名校验失败（错误码 0x80070005）并补充回归测试',
      title: '会话跑完了',
      body: '「排查 Windows 安装器在超长中文目录下的签名校验失败（错误码 0x80070005）并补充回归测试」这一轮跑完了，等你下一步。',
    },
    {
      key: 'finished:s-worst-second#9',
      sessionId: 's-worst-second',
      sessionTitle: '为超长会话标题准备截断与完整提示能力验证用例（包含 unicode 与 emoji 🚀 以及一个非常非常长的后缀）',
      title: '会话跑完了',
      body: '「为超长会话标题准备截断与完整提示能力验证用例（包含 unicode 与 emoji 🚀 以及一个非常非常长的后缀）」这一轮跑完了，等你下一步。',
    },
  ],
  defaultProjectId: 'enterprise-long',
  defaultSessionId: 's-worst-long',
};

export function fixtureFor(mode: DataMode): PrototypeFixture {
  return mode === 'worst' ? worstFixture : demoFixture;
}

export function changeTotals(changes: readonly SessionChange[]): { additions: number; deletions: number; files: number } {
  let additions = 0;
  let deletions = 0;
  for (const change of changes) {
    additions += change.additions;
    deletions += change.deletions;
  }
  return { additions, deletions, files: changes.length };
}
