import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  CodexCliHelm,
  NodeProcessControl,
  PermissionGate,
  FakeCheckExecutor,
} from '../src/index.js';
import { loadWindowsLauncherEnforcement } from '../src/windows-launcher.js';
import { readLaunchEvidence } from '../src/windows-launcher.js';
import { baseConfig, createApprovedTask, createWorkspace, executorWriting } from './helpers.js';
import { StarHelm } from '../src/index.js';

// Issue #5: two independent, constrained real Codex read-only calls drive the
// draft and the acceptance on a real Windows host. Requires:
//   STARHELM_CODEX_READONLY_LAUNCHER / _MANIFEST / _CONFIG  (purpose codex-readonly install)
//   STARHELM_CODEX_CLI                                      (codex.exe absolute path)
//   STARHELM_CODEX_SNAPSHOT_ROOT                            (inside the launcher allowedRoots)
const launcher = process.env.STARHELM_CODEX_READONLY_LAUNCHER;
const manifestPath = process.env.STARHELM_CODEX_READONLY_MANIFEST;
const configPath = process.env.STARHELM_CODEX_READONLY_CONFIG;
const codexExe = process.env.STARHELM_CODEX_CLI;
const snapshotRoot = process.env.STARHELM_CODEX_SNAPSHOT_ROOT;
const skip = !launcher || !manifestPath || !configPath || !codexExe || !snapshotRoot;

test('real codex draft and acceptance are two independent constrained read-only calls', { skip, timeout: 600_000 }, async (t) => {
  const workspace = createWorkspace({
    checks: [{
      id: 'unit', title: 'unit tests', command: 'node', args: ['-e', '0'], cwd: '.', required: true, timeoutMs: 15_000,
    }],
    files: {
      'README.md': '# demo repository\n',
      'src/app.ts': 'export const value = 1;\n',
      'canary.txt': 'the read-only boundary must not touch this file\n',
    },
  });
  t.after(() => workspace.cleanup());

  const readonlyEnforcement = await loadWindowsLauncherEnforcement({
    launcherPath: launcher!,
    manifestPath: manifestPath!,
    configPath: configPath!,
    purpose: 'codex-readonly',
    timeoutMs: 300_000,
  });

  // The operator attests the measured launcher snapshot; the gate only accepts
  // an attestation whose fields match the enforcement exactly.
  const launcherConfig = JSON.parse(readFileSync(configPath!, 'utf8')) as {
    measuredAt: string;
    evidencePath: string;
  };
  const digest = createHash('sha256').update(`${path.resolve(launcher!)}\0${path.resolve(configPath!)}`).digest('hex');
  const enforcementId = `windows-appcontainer-codex-readonly-${digest.slice(0, 12)}`;
  const helmGate = new PermissionGate({
    mechanism: 'windows-appcontainer-token',
    verifiedAt: launcherConfig.measuredAt,
    verifiedBy: 'starhelm-codex-readonly-snapshot',
    evidencePath: launcherConfig.evidencePath,
    enforcementId,
  }, { enforcement: readonlyEnforcement });
  const helm = new CodexCliHelm({
    gate: helmGate,
    control: new NodeProcessControl(),
    cli: { executable: codexExe!, model: 'gpt-6.1-terra', snapshotRoot: snapshotRoot! },
  });

  const porcelainBefore = workspace.git(['status', '--porcelain']);
  const headBefore = workspace.head;
  const canaryBefore = readFileSync(path.join(workspace.repoPath, 'canary.txt'), 'utf8');

  const instance = await StarHelm.open({
    config: baseConfig(workspace, {
      isolation: {
        mechanism: 'windows-appcontainer-token',
        verifiedAt: launcherConfig.measuredAt,
        verifiedBy: 'starhelm-codex-readonly-snapshot',
        evidencePath: launcherConfig.evidencePath,
        enforcementId,
      },
    }),
    helm,
    executor: executorWriting({ 'src/app.ts': 'export const value = 2;\n' }),
    checkExecutor: new FakeCheckExecutor(),
    isolationEnforcement: readonlyEnforcement,
  });
  t.after(() => instance.close());

  // 1. 拟单：真实只读调用（快照副本上的 codex）。
  const task = await instance.createTask({ goal: '把 src/app.ts 中的 value 从 1 改为 2，并新增 src/extra.ts 导出 added = true' });
  assert.ok(task.planHash, 'the real draft produced a plan hash');
  assert.ok(task.plan, 'the real draft produced a structured task brief');
  assert.ok(task.plan!.scope.allowedPaths.length >= 1, 'the draft proposes a scope');

  // 拟单输出不能注入正式检查：检查清单仍来自本地配置。
  const configured = workspace.checks.map((check) => check.id);
  assert.deepEqual(task.checks.map((check) => check.id), configured);

  const approved = await createApprovedTask(instance, '把 src/app.ts 中的 value 从 1 改为 2，并新增 src/extra.ts 导出 added = true');
  assert.equal(approved.status, 'approved');

  // 2. 执行（模拟代理）+ 正式检查（模拟）+ 3. 验收：第二次真实只读调用。
  const finished = await instance.runTask(approved.id);
  assert.equal(finished.status, 'ready_for_review', JSON.stringify(finished.failure));
  assert.equal(finished.outcome, 'passed');

  const report = workspace.readReportJson(finished) as {
    acceptance: { approved: boolean; reviewedDiffSha256: string; reasons: string[] } | null;
    changes: { diffSha256: string } | null;
  };
  assert.ok(report.acceptance?.approved, 'the real acceptance approved with evidence');
  assert.equal(
    report.acceptance.reviewedDiffSha256,
    report.changes?.diffSha256,
    'the acceptance is bound to the final diff SHA-256',
  );

  // 两次独立启动：拟单与验收各一次真实启动器调用，不复用会话。
  const auditDir = readonlyEnforcement.auditDir!;
  const evidence = readLaunchEvidence([auditDir]);
  assert.equal(evidence.length, 2, `expected exactly two launch receipts, got ${evidence.length}`);
  for (const item of evidence) {
    assert.equal(item.status, 'confirmed', item.reason);
    assert.equal(item.receipt?.purpose, 'codex-readonly');
  }

  // 只读边界：仓库 HEAD、工作区状态与金丝雀文件在两次真实调用前后不变。
  assert.equal(workspace.git(['rev-parse', 'HEAD']).trim(), headBefore);
  assert.deepEqual(workspace.git(['status', '--porcelain']), porcelainBefore);
  assert.equal(readFileSync(path.join(workspace.repoPath, 'canary.txt'), 'utf8'), canaryBefore);

  // 快照用后即删：scratch 根目录无遗留。
  const leftovers = readdirSync(snapshotRoot!).filter((name) => name.startsWith('helm-'));
  assert.deepEqual(leftovers, [], 'the snapshot scratch is cleaned after each call');
});
