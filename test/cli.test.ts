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
