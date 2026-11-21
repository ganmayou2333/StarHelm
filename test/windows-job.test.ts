import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FakeHelm, StarHelm } from '../src/index.js';
import { baseConfig, createApprovedTask, createWorkspace, executorWriting, openInstance, waitUntil } from './helpers.js';
import { WindowsTaskFixture } from './support/windows-task-fixture.js';
import { NodeProcessControl } from '../src/processes.js';

const published = process.env.STARHELM_WINDOWS_TEST_PUBLISH;
for (const scenario of ['pass', 'fail', 'timeout', 'cancel', 'refuse'] as const) {
  test(`Windows Job in a StarHelm task: ${scenario}`, { skip: !published, timeout: 40_000 }, async (t) => {
    assert.equal(process.platform, 'win32');
    assert.ok(path.isAbsolute(published!));
    const workspace = createWorkspace();
    t.after(() => workspace.cleanup());
    const bin = stage(workspace.root);
    const mode = scenario === 'timeout' || scenario === 'cancel' ? 'hold' : scenario;
    workspace.checks[0] = { ...workspace.checks[0], command: 'starhelm-windows-fixture', args: [mode],
      timeoutMs: scenario === 'timeout' ? 4000 : 15_000 };
    let output = '';
    const helm = new FakeHelm();
    const instance = await StarHelm.open({
      config: baseConfig(workspace), helm, executor: executorWriting(),
      checkExecutor: new WindowsTaskFixture(workspace.root, (chunk) => { output += chunk.toString('utf8'); }),
      processControl: {
        isAlive: (pid) => new NodeProcessControl().isAlive(pid),
        killTree: async () => assert.fail('an owned Job must cancel via its live channel, not taskkill'),
      },
    });
    t.after(() => instance.close());
    const task = await createApprovedTask(instance, `Windows check ${scenario}`);
    const running = instance.runTask(task.id);
    if (scenario === 'cancel') {
      await waitUntil(() => /child ready \d+/.test(output), 9000);
      const verdict = await instance.cancelTask(task.id);
      assert.equal(verdict.status, 'cancelled');
    }
    const result = await running;
    const run = result.checks[0].latestRun;
    assert.ok(run);
    assert.equal(result.permissions.byPurpose['codex-readonly'].verified, false);
    assert.equal(result.permissions.byPurpose['codex-write'].verified, false);
    assert.equal(result.permissions.byPurpose.checks.verified, false, 'test adapter is not public authorization');
    assert.equal(workspace.git(['rev-parse', 'HEAD']).trim(), workspace.head);
    assert.equal(workspace.git(['status', '--porcelain']).trim(), '');
    assert.match(readFileSync(path.join(result.worktreePath, 'src', 'app.ts'), 'utf8'), /value = 2/);
    if (scenario === 'refuse') {
      assert.equal(result.status, 'unverified');
      assert.equal(result.failure?.code, 'PERMISSION_UNVERIFIED');
      assert.equal(run.log_sha256, null);
      assert.equal(output, '');
      assert.equal(helm.acceptCalls.length, 0);
      return;
    }
    const expected = scenario === 'pass' ? 'passed' : scenario === 'fail' ? 'failed' : scenario === 'cancel' ? 'cancelled' : 'timed_out';
    assert.equal(result.status, scenario === 'pass' ? 'ready_for_review' : scenario === 'cancel' ? 'cancelled' : 'failed', run.error ?? output);
    assert.equal(run.status, expected, run.error ?? output);
    assert.equal(run.exit_code, scenario === 'pass' ? 0 : scenario === 'fail' ? 42 : null);
    assert.equal(run.timed_out, scenario === 'timeout' ? 1 : 0);
    assert.ok(run.log_path);
    const log = readFileSync(run.log_path);
    assert.equal(run.log_sha256, createHash('sha256').update(log).digest('hex'));
    assert.match(log.toString(), new RegExp(`fixture stdout ${mode}`));
    assert.match(log.toString(), new RegExp(`fixture stderr ${mode}`));
    assert.match(log.toString(), /activeProcesses=0/);
    const report = await instance.readReport(result.id);
    assert.equal(report.json?.checks[0]?.logSha256, run.log_sha256);
    assert.equal(helm.acceptCalls.length, scenario === 'pass' ? 1 : 0);
    assert.ok(!readdirSync(bin).some((name) => name.endsWith('.receipt.json')));
    if (scenario === 'cancel' || scenario === 'timeout') {
      const match = /child ready (\d+)/.exec(output);
      assert.ok(match, 'descendant started before the stop');
      assert.equal(new NodeProcessControl().isAlive(Number(match[1])), false);
      assert.equal((await instance.createTask({ goal: 'after confirmed Job exit' })).status, 'awaiting_approval');
    }
  });
}

test('the Windows check launcher is not armed if durable registration throws',
  { skip: !published, timeout: 20_000 }, async (t) => {
    const workspace = createWorkspace();
    t.after(() => workspace.cleanup());
    const bin = stage(workspace.root);
    const check = { ...workspace.checks[0], command: 'starhelm-windows-fixture', args: ['pass'] };
    const instance = await openInstance(workspace);
    t.after(() => instance.close());
    const task = await createApprovedTask(instance, 'verify registration is required before arming');
    let registrations = 0;
    const logPath = path.join(task.artifactsDir, 'registration-refusal.log');
    const result = await new WindowsTaskFixture(workspace.root).run(check, {
      taskId: task.id, worktreePath: task.worktreePath, logPath, signal: new AbortController().signal,
      track: () => { registrations++; throw new Error('fixture registration refused'); },
    });
    assert.equal(registrations, 1);
    assert.equal(result.status, 'error');
    assert.match(result.error ?? '', /fixture registration refused/);
    assert.equal(result.logPath, undefined);
    assert.doesNotMatch(readFileSync(logPath, 'utf8'), /fixture stdout/);
    assert.ok(!readdirSync(bin).some((name) => name.endsWith('.receipt.json')));
  });

function stage(root: string): string {
  const bin = path.join(root, 'bin');
  cpSync(published!, bin, { recursive: true, errorOnExist: true, force: false });
  copyFileSync(process.execPath, path.join(bin, 'node.exe'));
  return bin;
}

test('a StarHelm host crash closes the Job control channel and recovery never adopts the log',
  { skip: !published, timeout: 40_000 }, async (t) => {
    const workspace = createWorkspace();
    t.after(() => workspace.cleanup());
    stage(workspace.root);
    const script = fileURLToPath(new URL('./support/windows-job-crash-child.js', import.meta.url));
    const host = spawn(process.execPath, [script, workspace.root], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(host, 'close');
    let output = '';
    host.stdout.on('data', (chunk) => { output += chunk.toString(); });
    host.stderr.on('data', (chunk) => { output += chunk.toString(); });
    t.after(async () => {
      if (host.exitCode === null && host.signalCode === null) host.kill();
      await closed;
    });
    try { await waitUntil(() => /child ready \d+/.test(output), 12_000); }
    catch (error) { throw new Error(`Job crash fixture did not arm: ${output}`, { cause: error }); }
    const task = /task (sh-[\w-]+)/.exec(output)?.[1];
    const launcher = Number(/fixture launcher (\d+)/.exec(output)?.[1]);
    const descendant = Number(/child ready (\d+)/.exec(output)?.[1]);
    const control = new NodeProcessControl();
    assert.ok(task && control.isAlive(launcher) && control.isAlive(descendant));
    assert.ok(host.kill(), 'kill only the owning StarHelm process');
    await closed;
    await waitUntil(() => !control.isAlive(launcher) && !control.isAlive(descendant), 7000);

    const executor = executorWriting();
    const revived = await openInstance(workspace, { executor });
    try {
      const recovered = revived.getTask(task);
      assert.equal(recovered?.status, 'interrupted');
      const check = recovered.checks[0].latestRun;
      assert.equal(check?.status, 'error', 'an interrupted check is no longer running');
      assert.equal(check?.log_sha256, null);
      assert.ok(check?.finished_at);
      assert.ok(check.log_path);
      assert.match(readFileSync(check.log_path, 'utf8'), /child ready \d+/);
      assert.match(readFileSync(path.join(recovered.worktreePath, 'src', 'app.ts'), 'utf8'), /value = 2/);
      assert.equal((await revived.readReport(task)).json?.checks[0].evidenceOk, false);
      assert.equal(executor.starts, 0);
      assert.equal((await revived.createTask({ goal: 'after interrupted Job was drained' })).status, 'awaiting_approval');
    } finally {
      revived.close();
    }
  });
