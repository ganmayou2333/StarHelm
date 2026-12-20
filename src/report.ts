import type { AcceptanceCriterion, HelmScope, CriterionAssessment } from './agents.js';
import type { IsolationStatus } from './permissions.js';
import type { TaskStatus } from './state.js';

export interface ReportCheck {
  id: string;
  title: string;
  commandLine: string;
  required: boolean;
  status: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number | null;
  logPath: string | null;
  logSha256: string | null;
  evidenceOk: boolean;
}

export interface ReportChangeFile {
  status: string;
  path: string;
}

export interface ReportPlan {
  planHash: string;
  objective: string;
  scope: HelmScope;
  acceptanceCriteria: AcceptanceCriterion[];
  notes?: string;
  risk?: string;
}

export interface ReportModel {
  schemaVersion: 1;
  taskId: string;
  generatedAt: string;
  status: TaskStatus;
  /** passed | failed | unverified | cancelled | interrupted | rejected */
  outcome: string;
  failure: { code: string; reason: string } | null;
  goal: string;
  repo: {
    path: string;
    baseSha: string;
    branch: string;
    worktreePath: string;
    artifactsDir: string;
  };
  timeline: {
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    attempt: number;
  };
  plan: ReportPlan | null;
  approval: { approvedBy: string; at: string; planHash: string } | null;
  rejection: { rejectedBy: string; reason: string; at: string } | null;
  executor: {
    kind: string;
    exitCode: number | null;
    startedAt: string;
    finishedAt: string;
    summary?: string;
    claimedChecks?: string[];
    logPath?: string;
    error?: string;
    /** Self-reported results are never evidence. */
    trusted: false;
  } | null;
  checks: ReportCheck[];
  checkSummary: {
    total: number;
    required: number;
    requiredPassed: number;
    requiredFailed: number;
    requiredUnverified?: number;
    allRequiredPassed: boolean;
    evidenceComplete: boolean;
    requiredPresent: boolean;
  };
  changes: {
    diffPath: string | null;
    diffSha256: string | null;
    postCheckDiffSha256: string | null;
    files: ReportChangeFile[];
    shortStat: string;
    capturedAt: string | null;
  } | null;
  acceptance: {
    approved: boolean;
    reasons: string[];
    reviewedDiffSha256: string;
    criteria: CriterionAssessment[];
    notes?: string;
  } | null;
  evidenceChain: {
    baselineClean: boolean;
    headUnchanged: boolean;
    diffStable: boolean;
    acceptanceMatchesDiff: boolean;
    requiredChecksPresent: boolean;
  };
  outcomeReasons: string[];
  preserved: { worktreeExists: boolean; note: string };
  permissions: IsolationStatus;
  /**
   * Who actually enforces the write boundary for this task. StarHelm's own OS
   * restriction is one source; a payload that carries its own sandbox is
   * another, and a report must never blur the two.
   */
  boundary: {
    source: 'starhelm-isolation' | 'agent-sandbox';
    mechanism: string | null;
    writeEnforcedBy: string;
    note: string;
  };
  unverifiedReason?: string;
}

function yesNo(value: boolean): string {
  return value ? '通过' : '未通过';
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function section(title: string): string {
  return `\n## ${title}\n\n`;
}

/**
 * Renders the human-facing review report. The JSON model is written alongside;
 * the Markdown is only a view over it. Nothing here decides an outcome: it
 * records what StarHelm observed and which piece of evidence supports it.
 */
export function renderReportMarkdown(model: ReportModel): string {
  const lines: string[] = [];
  lines.push(`# StarHelm 任务报告 · ${model.taskId}`);
  lines.push('');
  lines.push(`- 状态：**${model.status}**（outcome: ${model.outcome}）`);
  lines.push(
    `- 边界归属：${model.boundary.source === 'starhelm-isolation' ? 'StarHelm 隔离' : '载荷自带沙箱（委派）'}；写入由 ${model.boundary.writeEnforcedBy} 保证`,
  );
  lines.push(`  - ${model.boundary.note}`);
  lines.push(`- 目标：${model.goal}`);
  lines.push(`- 仓库：${model.repo.path}`);
  lines.push(`- 基线提交：${model.repo.baseSha}`);
  lines.push(`- 任务分支：${model.repo.branch}`);
  lines.push(`- Worktree：${model.repo.worktreePath}`);
  lines.push(`- 生成时间：${model.generatedAt}`);
  if (model.failure) {
    lines.push(`- 失败原因：\`${model.failure.code}\` — ${model.failure.reason}`);
  }
  if (model.unverifiedReason) {
    lines.push(`- 未验证原因：${model.unverifiedReason}`);
  }

  lines.push(section('结论'));
  if (model.outcome === 'passed') {
    lines.push('所有必需检查通过，且验收证据与最终改动一致。任务可供人工审阅。');
  } else if (model.outcome === 'unverified') {
    lines.push('任务未达到“可供人工审阅”的条件：存在缺失或不足的证据。检查失败与未验证在此明确区分。');
  } else if (model.outcome === 'failed') {
    lines.push('任务失败。现场与证据均被保留，便于人工检查。');
  } else if (model.outcome === 'interrupted') {
    lines.push('任务在执行中被中断（进程崩溃或退出）。StarHelm 未自动续跑或重派，现场被保留。');
  } else if (model.outcome === 'cancelled') {
    lines.push('任务被显式取消。现场被保留。');
  } else if (model.outcome === 'rejected') {
    lines.push('任务在人工确认阶段被拒绝，未启动写入型执行代理。');
  }
  for (const reason of model.outcomeReasons) lines.push(`- ${reason}`);

  lines.push(section('任务单'));
  if (!model.plan) {
    lines.push('_尚无通过校验的任务单。_');
  } else {
    lines.push(`- planHash：\`${model.plan.planHash}\``);
    lines.push(`- 目标：${model.plan.objective}`);
    if (model.plan.risk) lines.push(`- 风险：${model.plan.risk}`);
    lines.push('');
    lines.push('### 修改范围');
    lines.push('');
    lines.push('允许：');
    for (const p of model.plan.scope.allowedPaths) lines.push(`- \`${p}\``);
    if (model.plan.scope.deniedPaths.length > 0) {
      lines.push('');
      lines.push('禁止：');
      for (const p of model.plan.scope.deniedPaths) lines.push(`- \`${p}\``);
    }
    lines.push('');
    lines.push('### 验收条件');
    lines.push('');
    for (const criterion of model.plan.acceptanceCriteria) {
      const assessment = model.acceptance?.criteria.find((item) => item.id === criterion.id);
      const mark = assessment ? (assessment.satisfied ? '✅' : '❌') : '—';
      lines.push(`- ${mark} \`${criterion.id}\` ${criterion.description}`);
      if (assessment?.note) lines.push(`  - 说明：${assessment.note}`);
    }
    if (model.plan.notes) {
      lines.push('');
      lines.push(`备注：${model.plan.notes}`);
    }
  }

  lines.push(section('人工确认'));
  if (model.approval) {
    lines.push(`- 批准人：${model.approval.approvedBy}`);
    lines.push(`- 批准时间：${model.approval.at}`);
    lines.push(`- 批准的计划：\`${model.approval.planHash}\``);
    lines.push('- 正式检查列表来自仓库外的本地配置，已在批准时快照。');
  } else if (model.rejection) {
    lines.push(`- 拒绝人：${model.rejection.rejectedBy}`);
    lines.push(`- 拒绝时间：${model.rejection.at}`);
    lines.push(`- 理由：${model.rejection.reason}`);
  } else {
    lines.push('_未收到显式人工确认，写入型执行代理未启动。_');
  }

  lines.push(section('正式检查（由 StarHelm 独立运行）'));
  if (model.checks.length === 0) {
    lines.push('_没有检查记录。_');
  } else {
    lines.push('| 检查 | 必需 | 结果 | 退出码 | 耗时 | 日志 SHA256 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const check of model.checks) {
      lines.push(
        `| ${escapeCell(check.id)} ${check.required ? '(必需)' : ''} | ${check.required ? '是' : '否'} | ${escapeCell(check.status)} | ${
          check.exitCode === null ? '—' : check.exitCode
        } | ${check.durationMs === null ? '—' : `${check.durationMs}ms`} | ${
          check.logSha256 ? `\`${check.logSha256.slice(0, 16)}…\`` : '缺失'
        } |`,
      );
    }
    lines.push('');
    lines.push(
      `必需检查：${model.checkSummary.requiredPassed}/${model.checkSummary.required} 通过；证据完整：${yesNo(
        model.checkSummary.evidenceComplete,
      )}。`,
    );
    if (model.checkSummary.requiredUnverified) {
      lines.push(`- ${model.checkSummary.requiredUnverified} 项必需检查没有可用于判定通过或失败的结果。`);
    }
    for (const check of model.checks) {
      if (check.logPath) lines.push(`- \`${check.id}\` 日志：${check.logPath}`);
    }
  }

  lines.push(section('实际改动（相对锁定基线）'));
  if (!model.changes) {
    lines.push('_未采集到改动证据。_');
  } else {
    lines.push(`- diff 文件：${model.changes.diffPath ?? '缺失'}`);
    lines.push(`- diff SHA256：${model.changes.diffSha256 ? `\`${model.changes.diffSha256}\`` : '缺失'}`);
    if (model.changes.postCheckDiffSha256) {
      lines.push(`- 检查后 diff SHA256：\`${model.changes.postCheckDiffSha256}\``);
    }
    lines.push(`- 统计：${model.changes.shortStat || '（无）'}`);
    lines.push('');
    if (model.changes.files.length === 0) {
      lines.push('_改动为空。_');
    } else {
      lines.push('| 状态 | 文件 |');
      lines.push('| --- | --- |');
      for (const file of model.changes.files) {
        lines.push(`| ${escapeCell(file.status)} | \`${escapeCell(file.path)}\` |`);
      }
    }
  }

  lines.push(section('执行代理'));
  if (!model.executor) {
    lines.push('_执行代理未启动。_');
  } else {
    lines.push(`- 类型：${model.executor.kind}`);
    lines.push(`- 退出码：${model.executor.exitCode === null ? '未知' : model.executor.exitCode}`);
    lines.push(`- 时间：${model.executor.startedAt} → ${model.executor.finishedAt}`);
    if (model.executor.logPath) lines.push(`- 日志：${model.executor.logPath}`);
    if (model.executor.summary) lines.push(`- 自述：${model.executor.summary}`);
    if (model.executor.error) lines.push(`- 错误：${model.executor.error}`);
    if (model.executor.claimedChecks && model.executor.claimedChecks.length > 0) {
      lines.push('');
      lines.push('执行代理自述的测试结果（**不作为证据**）：');
      for (const claim of model.executor.claimedChecks) lines.push(`- ${claim}`);
    }
  }

  lines.push(section('Helm 验收'));
  if (!model.acceptance) {
    lines.push('_未进入验收阶段。_');
  } else {
    lines.push(`- 是否认可：${model.acceptance.approved ? '是' : '否'}`);
    lines.push(`- 审阅的 diff SHA256：\`${model.acceptance.reviewedDiffSha256}\``);
    for (const reason of model.acceptance.reasons) lines.push(`- 理由：${reason}`);
    if (model.acceptance.notes) lines.push(`- 备注：${model.acceptance.notes}`);
  }

  lines.push(section('证据链'));
  lines.push(`- 基线工作区干净：${yesNo(model.evidenceChain.baselineClean)}`);
  lines.push(`- HEAD 未被改动：${yesNo(model.evidenceChain.headUnchanged)}`);
  lines.push(`- 检查前后 diff 一致：${yesNo(model.evidenceChain.diffStable)}`);
  lines.push(`- 验收与最终 diff 一致：${yesNo(model.evidenceChain.acceptanceMatchesDiff)}`);
  lines.push(`- 存在必需检查：${yesNo(model.evidenceChain.requiredChecksPresent)}`);

  lines.push(section('权限边界'));
  const permissionLabels = {
    checks: '正式检查',
    'codex-readonly': 'Codex 验收与拟单（只读）',
    'codex-write': 'Codex 执行（受限写入）',
    'claude-code-readonly': 'Claude Code 验收与拟单（只读）',
    'claude-code-write': 'Claude Code 执行（受限写入）',
  } as const;
  for (const purpose of Object.keys(permissionLabels) as (keyof typeof permissionLabels)[]) {
    const posture = model.permissions.byPurpose[purpose];
    lines.push(`- ${permissionLabels[purpose]}：${posture.verified ? '是' : '否'}（${posture.reason}）`);
  }
  lines.push(
    `- 验证记录：${model.permissions.attestation.present ? '已提供' : '未提供'}；格式与记录检查：${
      model.permissions.attestation.accepted ? '通过（仅供审计，不代表授权）' : '未通过'
    }`,
  );
  if (model.permissions.missing.length > 0) {
    lines.push(`- 缺失项：${model.permissions.missing.join(', ')}`);
  }

  lines.push(section('现场'));
  lines.push(
    model.preserved.worktreeExists
      ? `- Worktree 保留在 ${model.repo.worktreePath}`
      : `- Worktree 已不存在：${model.repo.worktreePath}`,
  );
  lines.push(`- 报告目录：${model.repo.artifactsDir}`);
  lines.push(`- ${model.preserved.note}`);
  lines.push('');

  lines.push('_本报告由 StarHelm 生成。StarHelm 不自动 commit、push 或 merge。_');
  lines.push('');
  return lines.join('\n');
}
