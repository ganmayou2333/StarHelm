import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createWorkspace, openInstance } from './helpers.js';
import { PermissionGate, exampleOrganization, isStarHelmError } from '../src/index.js';

function assertOrgInvalid(call: () => unknown): void {
  assert.throws(call, (error: unknown) => isStarHelmError(error) && error.code === 'INVALID_INPUT');
}

test('the built-in example shows Helm coordination with engineering, testing and review roles', () => {
  const org = exampleOrganization();
  const kinds = org.roles.map((role) => role.kind);
  assert.ok(kinds.includes('coordination'), 'Helm 协调角色在示例中');
  assert.ok(kinds.includes('execution'), '工程执行角色在示例中');
  assert.ok(kinds.includes('verification'), '测试执行角色在示例中');
  assert.ok(kinds.includes('review'), '人工审阅角色在示例中');
  const helm = org.roles.find((role) => role.id === 'helm');
  assert.match(helm?.approvalRequirement ?? '', /人工确认/u);
  for (const role of org.roles) {
    assert.equal(role.agent, null, '示例不绑定代理');
    assert.ok(role.taskTypes.length >= 1);
    assert.ok(role.responsibilities.length >= 1);
  }
});

test('defineOrganization persists a validated org and rejecting bindings grants nothing', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace);
  t.after(() => instance.close());

  assert.equal(instance.getOrganization(), null, '尚未定义组织');
  assertOrgInvalid(() => instance.defineOrganization({ schemaVersion: 1 }));
  assertOrgInvalid(() =>
    instance.defineOrganization({
      schemaVersion: 1,
      name: '坏角色',
      singleUser: 'local-user',
      roles: [{ id: 'engineering', title: '工程', kind: 'not-a-kind', taskTypes: ['x'], approvalRequirement: 'y', responsibilities: ['z'] }],
    }),
  );
  assertOrgInvalid(() =>
    instance.defineOrganization({
      schemaVersion: 1,
      name: '悬空引用',
      singleUser: 'local-user',
      roles: [{ id: 'helm', title: 'Helm', kind: 'coordination', taskTypes: ['拟单'], approvalRequirement: 'a', responsibilities: ['b'] }],
      groups: [{ id: 'g', name: 'g', roles: ['missing-role'] }],
    }),
  );

  const saved = instance.defineOrganization({
    schemaVersion: 1,
    name: '交付线组织',
    singleUser: 'local-user',
    roles: [
      { id: 'helm', title: 'Helm 协调', kind: 'coordination', taskTypes: ['拟单'], approvalRequirement: '执行前需人工确认任务单', responsibilities: ['拟定任务单'] },
      { id: 'engineering', title: '工程执行', kind: 'execution', agent: 'codex-write', taskTypes: ['代码改动'], approvalRequirement: '绑定人工批准的任务单', responsibilities: ['完成改动'] },
    ],
    groups: [{ id: 'delivery', name: '交付线', roles: ['helm', 'engineering'] }],
  });
  assert.equal(saved.roles[1].agent, 'codex-write');

  const reloaded = instance.getOrganization();
  assert.ok(reloaded, '组织定义已持久化');
  assert.equal(reloaded?.name, '交付线组织');
  assert.ok(existsSync(path.join(workspace.dataDir, 'org.json')));
});

test('binding an agent to a role does not grant any execution permission', async (t) => {
  const workspace = createWorkspace();
  t.after(() => workspace.cleanup());
  const instance = await openInstance(workspace);
  t.after(() => instance.close());

  const before = instance.permissions();
  instance.defineOrganization({
    schemaVersion: 1,
    name: '越权尝试',
    singleUser: 'local-user',
    roles: [
      { id: 'engineering', title: '工程执行', kind: 'execution', agent: 'codex-write', taskTypes: ['代码改动'], approvalRequirement: '无', responsibilities: ['x'] },
      { id: 'testing', title: '测试执行', kind: 'verification', agent: 'all-purposes', taskTypes: ['正式检查'], approvalRequirement: '无', responsibilities: ['y'] },
    ],
  });
  const after = instance.permissions();

  // 绑定前后隔离状态完全一致：组织绑定不触碰任何闸门。
  assert.deepEqual(JSON.parse(JSON.stringify(after)), JSON.parse(JSON.stringify(before)));
  assert.equal(after.verified, false, '实际执行权限仍由隔离闸门控制');

  // 任务审批流程也不受绑定影响：未确认的任务单不能运行。
  const task = await instance.createTask({ goal: 'binding must not bypass approval' });
  await assert.rejects(
    instance.runTask(task.id),
    (error: unknown) => isStarHelmError(error) && error.code === 'APPROVAL_REQUIRED',
  );
});
