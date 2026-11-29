import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createApprovedTask,
  createWorkspace,
  executorWriting,
  openInstance,
  readJsonFile,
  rejectsWith,
  waitForFile,
  waitUntil,
} from './helpers.js';
import { FakeCheckExecutor, FakeHelm, NodeProcessControl } from '../src/index.js';
import type { RunGraphNode } from '../src/index.js';

const crashChild = fileURLToPath(new URL('./support/crash-child.js', import.meta.url));

function nodesOf(graph: { nodes: RunGraphNode[] }, kind: string): RunGraphNode[] {
  return graph.nodes.filter((node) => node.kind === kind);
}

test('the run graph draws draft, approval, execution, checks and acceptance from real events', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, {
    helm: new FakeHelm(),
    executor: executorWriting(),
    checkExecutor: new FakeCheckExecutor(),
  });
  t.after(() => instance.close());
  const approved = await createApprovedTask(instance);
  const finished = await instance.runTask(approved.id);
  assert.equal(finished.status, 'ready_for_review');

  const graph = instance.getTaskRunGraph(approved.id);
  assert.equal(graph.schemaVersion, 1);
  assert.ok(nodesOf(graph, 'draft').length >= 1, '拟单入图');
  assert.equal(nodesOf(graph, 'approval').length, 1, '人工审批入图');
  assert.ok(nodesOf(graph, 'execution').length >= 1, '执行入图');
  assert.ok(nodesOf(graph, 'check').length >= 2, '检查开始与结束入图');
  assert.ok(nodesOf(graph, 'acceptance').length >= 1, 'Helm 验收入图');
  assert.ok(nodesOf(graph, 'terminal').some((node) => node.label.includes('ready_for_review')), '终态入图');

  // 事件顺序严格递增，节点不早于其事件时间。
  const seqs = graph.nodes.map((node) => node.seq);
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs);

  // 证据可回链：检查节点带日志路径与哈希；验收节点带报告与受检 diff。
  const checkEnd = nodesOf(graph, 'check').at(-1)!;
  const logEvidence = checkEnd.evidence.find((item) => item.kind === 'check-log');
  assert.ok(logEvidence?.path && existsSync(logEvidence.path), '检查日志可打开');
  assert.equal(logEvidence.shaMatch, true);
  const acceptanceNode = nodesOf(graph, 'acceptance')[0];
  assert.ok(acceptanceNode.evidence.some((item) => item.path?.endsWith('report.json') && item.available));
  assert.ok(acceptanceNode.evidence.some((item) => item.path?.endsWith('diff.patch') && item.available));

  // 全部发生：没有"计划中未发生"的步骤。
  assert.deepEqual(graph.plannedButAbsent, []);
});

test('failure, unverified and missing evidence read as distinct outcomes', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const failing = await openInstance(workspace, {
    helm: new FakeHelm(),
    executor: executorWriting(),
    checkExecutor: new FakeCheckExecutor({ unit: { exitCode: 1 } }),
  });
  t.after(() => failing.close());
  const approved = await createApprovedTask(failing);
  const failed = await failing.runTask(approved.id);
  assert.equal(failed.status, 'failed');
  const failedGraph = failing.getTaskRunGraph(approved.id);
  assert.equal(failedGraph.outcome, 'failed');
  assert.ok(failedGraph.failure?.code === 'CHECK_FAILED');
  assert.ok(nodesOf(failedGraph, 'terminal').some((node) => node.label.includes('failed')));
  const failedCheck = nodesOf(failedGraph, 'check').at(-1)!;
  assert.equal(failedCheck.detail.status, 'failed');

  // 无日志证据 → unverified，且检查证据标明不可用，而不是凭空补齐。
  const unverified = await openInstance(workspace, {
    helm: new FakeHelm(),
    executor: executorWriting({ 'src/app.ts': 'export const value = 2;\n' }),
    checkExecutor: new FakeCheckExecutor({ unit: { skipLog: true } }),
  });
  t.after(() => unverified.close());
  const approved2 = await createApprovedTask(unverified);
  const finished = await unverified.runTask(approved2.id);
  assert.equal(finished.status, 'unverified');
  const graph = unverified.getTaskRunGraph(approved2.id);
  assert.equal(graph.outcome, 'unverified');
  assert.ok(nodesOf(graph, 'terminal').some((node) => node.label.includes('unverified')));
  const checkNode = nodesOf(graph, 'check').at(-1)!;
  const logEvidence = checkNode.evidence.find((item) => item.kind === 'check-log');
  assert.equal(logEvidence?.available, false, '缺失日志标明不可用');
});

test('a rejected plan never draws execution, checks or acceptance as executed', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace, {
    helm: new FakeHelm(),
    executor: executorWriting(),
    checkExecutor: new FakeCheckExecutor(),
  });
  t.after(() => instance.close());
  const task = await instance.createTask({ goal: 'rejected before approval' });
  await instance.rejectTask(task.id, { rejectedBy: 'human:tester', reason: '不需要执行' });

  const graph = instance.getTaskRunGraph(task.id);
  assert.deepEqual(nodesOf(graph, 'execution'), [], '未执行不画执行节点');
  assert.deepEqual(nodesOf(graph, 'check'), [], '未发生的检查不画节点');
  assert.deepEqual(nodesOf(graph, 'acceptance'), [], '未发生的验收不画节点');
  assert.ok(nodesOf(graph, 'rejection').length === 1);
  assert.ok(
    nodesOf(graph, 'terminal').some((node) => node.label.includes('rejected')),
    '拒绝也是终态，必须与 failed / cancelled 一样画出终态节点',
  );
  assert.ok(graph.plannedButAbsent.some((item) => item.kind === 'check' && item.label === 'unit'));
  assert.ok(graph.plannedButAbsent.some((item) => item.kind === 'approval'));
});

test('a really interrupted task draws the interruption and its terminal node', { timeout: 180_000 }, async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const markerDir = path.join(workspace.root, 'markers');
  mkdirSync(markerDir, { recursive: true });

  // A real crash, not a synthetic event: the fixture process runs a task, starts
  // execution and then gets killed, so recovery is what marks it interrupted.
  const child = spawn(process.execPath, [crashChild, workspace.dataDir, workspace.repoPath, markerDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let childStderr = '';
  child.stderr.on('data', (chunk: Buffer) => { childStderr += chunk.toString('utf8'); });
  t.after(() => { try { child.kill(); } catch { /* already gone */ } });

  const marker = path.join(markerDir, 'executor-started.json');
  try {
    await waitForFile(marker, 90_000);
  } catch (error) {
    throw new Error(`crash fixture did not start: ${String(error)}\n${childStderr}`);
  }
  const info = readJsonFile<{ taskId: string; sleeperPid?: number }>(marker);
  assert.ok(info.taskId);
  assert.ok(info.sleeperPid, 'executor registered a child process');

  child.kill();
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) resolve();
    else child.once('exit', () => resolve());
  });

  const control = new NodeProcessControl();
  const instance = await openInstance(workspace, { executor: executorWriting() });
  t.after(async () => {
    await control.killTree(info.sleeperPid!);
    instance.close();
  });

  const interrupted = instance.getTask(info.taskId);
  assert.ok(interrupted);
  assert.equal(interrupted.status, 'interrupted');

  const graph = instance.getTaskRunGraph(info.taskId);
  assert.equal(graph.status, 'interrupted');
  assert.equal(graph.failure?.code, 'INTERRUPTED');
  assert.ok(nodesOf(graph, 'interruption').length >= 1, '中断节点入图');
  assert.ok(
    nodesOf(graph, 'terminal').some((node) => node.label.includes('interrupted')),
    '中断是终态，必须画出终态节点，不能只留中断节点',
  );
  // 未发生的步骤仍然不画。
  assert.deepEqual(nodesOf(graph, 'check'), [], '检查从未开始，不画检查节点');
  assert.ok(graph.plannedButAbsent.some((item) => item.kind === 'check' && item.label === 'unit'));

  await control.killTree(info.sleeperPid!);
  await waitUntil(() => !control.isAlive(info.sleeperPid!), 15_000);
  await instance.resolveInterruption(info.taskId, { confirmProcessesStopped: true });
});
