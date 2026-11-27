import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { baseConfig, createWorkspace, writeJsonFile, type Workspace } from './helpers.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function invoke(config: string, args: string[], answer?: 'yes' | 'no') {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args, '--config', config], { timeout: 20_000 });
    let stdout = '';
    let stderr = '';
    let answered = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (!answered && answer && stdout.includes('[yes/no]')) {
        answered = true;
        child.stdin.end(`${answer}\n`);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    if (answer === undefined) child.stdin.end();
  });
}

function configure(workspace: Workspace): string {
  const config = path.join(workspace.root, 'starhelm.json');
  writeJsonFile(config, { ...baseConfig(workspace), checks: workspace.checks.map((check) => ({ ...check, command: 'starhelm-demo-must-not-execute' })) });
  return config;
}

function taskId(output: string): string {
  return /任务 ID：([^\r\n]+)/u.exec(output)?.[1] ?? assert.fail(output);
}

test('run shows a demo plan for approval and show reads its persisted review report', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const config = configure(workspace);
  const run = await invoke(config, ['run', '--demo', '--goal', '验证审批流程'], 'yes');
  assert.equal(run.code, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /模拟.*不会运行/);
  assert.match(run.stdout, /允许修改："starhelm-demo-/);
  assert.ok(run.stdout.indexOf('unit tests') < run.stdout.indexOf('[yes/no]'));
  assert.match(run.stdout, /ready_for_review/);
  const id = taskId(run.stdout);
  const list = await invoke(config, ['list']);
  assert.equal(list.code, 0, list.stderr);
  assert.ok(list.stdout.includes(id));
  const show = await invoke(config, ['show', id]);
  assert.equal(show.code, 0, show.stderr);
  assert.match(show.stdout, /fake-executor/);
  assert.match(show.stdout, /diff\.patch/);
  assert.equal(workspace.git(['rev-parse', 'HEAD']).trim(), workspace.head);
  assert.equal(workspace.git(['status', '--porcelain']), '');
});

test('run without --demo refuses before creating worktrees or writing task state', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const result = await invoke(configure(workspace), ['run', '--goal', '不可执行']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /真实执行尚未启用/);
  assert.ok(!existsSync(path.join(workspace.dataDir, 'starhelm.db')));
  assert.equal(workspace.git(['branch', '--list', 'starhelm/task-*']), '');
});

test('EOF is not approval; declined tasks never write demo changes', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const config = configure(workspace);
  for (const answer of [undefined, 'no'] as const) {
    const run = await invoke(config, ['run', '--demo', '--goal', '不批准'], answer);
    assert.equal(run.code, 1, run.stderr + run.stdout);
    assert.match(run.stdout, /状态：rejected/);
    assert.doesNotMatch(run.stdout, /启动模拟执行代理/);
    const id = taskId(run.stdout);
    const worktree = path.join(workspace.dataDir, 'worktrees', id);
    assert.ok(existsSync(worktree));
    assert.ok(!existsSync(path.join(worktree, `starhelm-demo-${id}.txt`)));
  }
});

test('clean requires confirmation, refuses dirty worktrees and retains reports and branches', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const config = configure(workspace);
  const run = await invoke(config, ['run', '--demo', '--goal', '验证清理'], 'yes');
  assert.equal(run.code, 0, run.stderr + run.stdout);
  const id = taskId(run.stdout);
  const worktree = path.join(workspace.dataDir, 'worktrees', id);
  const demo = path.join(worktree, `starhelm-demo-${id}.txt`);
  const report = path.join(workspace.dataDir, 'tasks', id, 'report.md');
  const contents = readFileSync(report, 'utf8');
  const refused = await invoke(config, ['clean', id], 'yes');
  assert.equal(refused.code, 1, refused.stderr + refused.stdout);
  assert.match(refused.stderr, /WORKTREE_DIRTY/);
  assert.ok(existsSync(demo));

  unlinkSync(demo);
  const declined = await invoke(config, ['clean', id], 'no');
  assert.equal(declined.code, 1);
  assert.ok(existsSync(worktree));
  const removed = await invoke(config, ['clean', id], 'yes');
  assert.equal(removed.code, 0, removed.stderr + removed.stdout);
  assert.ok(!existsSync(worktree));
  assert.equal(readFileSync(report, 'utf8'), contents);
  assert.ok(workspace.git(['branch', '--list', `starhelm/task-${id}`]).trim());
});

test('review renders a read-only view and leaves Git state untouched', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const config = configure(workspace);
  const run = await invoke(config, ['run', '--demo', '--goal', '验证只读审阅'], 'yes');
  assert.equal(run.code, 0, run.stderr + run.stdout);
  const id = taskId(run.stdout);
  const before = workspace.git(['status', '--porcelain']);

  const review = await invoke(config, ['review', id]);
  assert.equal(review.code, 0, review.stderr + review.stdout);
  assert.match(review.stdout, /任务审阅（只读）· /u);
  assert.match(review.stdout, /基线提交：/u);
  assert.match(review.stdout, /任务分支：/u);
  assert.match(review.stdout, /受检快照 diff/u);
  assert.match(review.stdout, /逐行 diff：/u);
  assert.match(review.stdout, /正式检查：/u);
  assert.match(review.stdout, /Helm 验收意见：/u);
  assert.match(review.stdout, /漂移检测：/u);
  assert.match(review.stdout, /一致/u);
  assert.doesNotMatch(review.stdout, /commit|push|merge|提交入口|推送入口/iu);

  assert.deepEqual(workspace.git(['status', '--porcelain']), before, 'the review view must not touch Git state');
});

test('graph renders the event trajectory without inventing unexecuted steps', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const config = configure(workspace);
  const run = await invoke(config, ['run', '--demo', '--goal', '验证运行轨迹'], 'yes');
  assert.equal(run.code, 0, run.stderr + run.stdout);
  const id = taskId(run.stdout);

  const graph = await invoke(config, ['graph', id]);
  assert.equal(graph.code, 0, graph.stderr + graph.stdout);
  assert.match(graph.stdout, /任务运行轨迹 · /u);
  assert.match(graph.stdout, /拟单（任务单）/u);
  assert.match(graph.stdout, /人工审批/u);
  assert.match(graph.stdout, /执行/u);
  assert.match(graph.stdout, /正式检查/u);
  assert.match(graph.stdout, /Helm 验收/u);
  assert.match(graph.stdout, /终态：ready_for_review/u);
  assert.match(graph.stdout, /证据 .*report\.json/u);
  assert.doesNotMatch(graph.stdout, /计划中未发生的步骤/u);

  const awaiting = await invoke(config, ['run', '--demo', '--goal', '未被确认的任务'], 'no');
  assert.equal(awaiting.code, 1, awaiting.stderr);
  const rejectedId = taskId(awaiting.stdout);
  const rejectedGraph = await invoke(config, ['graph', rejectedId]);
  assert.match(rejectedGraph.stdout, /计划中未发生的步骤/u);
  assert.match(rejectedGraph.stdout, /不画为已执行/u);
});

test('org shows the built-in example, saves a definition and keeps presentation separate', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const config = configure(workspace);

  const example = await invoke(config, ['org']);
  assert.equal(example.code, 0, example.stderr + example.stdout);
  assert.match(example.stdout, /内置示例/u);
  assert.match(example.stdout, /Helm 协调/u);
  assert.match(example.stdout, /工程执行/u);
  assert.match(example.stdout, /测试执行/u);
  assert.match(example.stdout, /人工审阅/u);
  assert.match(example.stdout, /不授予底层执行权限/u);
  assert.match(example.stdout, /实际执行仍由任务审批和隔离闸门控制/u);

  const orgFile = path.join(workspace.root, 'org.json');
  writeJsonFile(orgFile, {
    schemaVersion: 1,
    name: '交付线组织',
    singleUser: 'local-user',
    roles: [
      { id: 'helm', title: 'Helm 协调', kind: 'coordination', taskTypes: ['拟单'], approvalRequirement: '执行前需人工确认任务单', responsibilities: ['拟定任务单'] },
      { id: 'engineering', title: '工程执行', kind: 'execution', agent: 'codex-write', taskTypes: ['代码改动'], approvalRequirement: '绑定人工批准的任务单', responsibilities: ['完成改动'] },
    ],
    groups: [{ id: 'delivery', name: '交付线', roles: ['helm', 'engineering'] }],
  });
  const defined = await invoke(config, ['org', '--file', orgFile]);
  assert.equal(defined.code, 0, defined.stderr + defined.stdout);
  assert.match(defined.stdout, /当前定义/u);
  assert.match(defined.stdout, /交付线组织/u);
  assert.match(defined.stdout, /"codex-write"/u);

  const again = await invoke(config, ['org']);
  assert.match(again.stdout, /当前定义/u, 'the saved definition replaces the example');
  assert.doesNotMatch(again.stdout, /内置示例/u);
});
