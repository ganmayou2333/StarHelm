import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { FakeHelm, StarHelm } from '../src/index.js';
import { baseConfig, createApprovedTask, createWorkspace, executorWriting, openInstance, rejectsWith, waitUntil } from './helpers.js';
import { WindowsTaskFixture } from './support/windows-task-fixture.js';
import { NodeProcessControl } from '../src/processes.js';

const published = process.env.STARHELM_WINDOWS_TEST_PUBLISH;
for (const scenario of ['pass', 'fail', 'timeout', 'cancel', 'refuse'] as const) {
  test(`Windows Job in a StarHelm task: ${scenario}`, { skip: !published, timeout: 40_000 }, async (t) => {
    assert.equal(process.platform, 'win32');
    assert.ok(path.isAbsolute(published!));
    const workspace = createWorkspace();
    t.after(() => workspace.cleanup());
    stage(workspace.root);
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
    assert.equal(readdirSync(path.join(workspace.dataDir, 'check-completions')).length, 1);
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
    stage(workspace.root);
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
    // Pre-arm EOF may leave a no-start diagnostic receipt, but cannot report a check exit.
    const receipts = path.join(workspace.dataDir, 'check-completions');
    for (const name of readdirSync(receipts)) {
      const receipt = JSON.parse(readFileSync(path.join(receipts, name), 'utf8'));
      assert.equal(receipt.disposition, 'Cancelled');
      assert.equal(receipt.exitCode, null);
    }
  });

function stage(root: string): string {
  const bin = path.join(root, 'bin');
  cpSync(published!, bin, { recursive: true, errorOnExist: true, force: false });
  copyFileSync(process.execPath, path.join(bin, 'node.exe'));
  return bin;
}

for (const crash of ['host', 'launcher'] as const) {
  test(`Windows Job recovery after ${crash} termination never adopts an unfinished log`,
    { skip: !published, timeout: 40_000 }, async (t) => {
      const workspace = createWorkspace();
      t.after(() => workspace.cleanup());
      const bin = stage(workspace.root);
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
      const registration = /fixture launcher (\d+) ([a-f0-9]{32})/.exec(output);
      assert.ok(registration);
      const launcher = Number(registration[1]);
      const completionId = registration[2];
      const descendant = Number(/child ready (\d+)/.exec(output)?.[1]);
      const control = new NodeProcessControl();
      assert.ok(task && control.isAlive(launcher) && control.isAlive(descendant));
      if (crash === 'host') assert.ok(host.kill(), 'terminate only the StarHelm host');
      else process.kill(launcher, 'SIGKILL');
      await closed;
      await waitUntil(() => !control.isAlive(launcher) && !control.isAlive(descendant), 7000);

      const receiptPath = path.join(workspace.dataDir, 'check-completions', `${completionId}.json`);
      let actual: string | undefined;
      if (crash === 'host') {
        await waitUntil(() => existsSync(receiptPath), 7000);
        actual = readFileSync(receiptPath, 'utf8');
        // Simulate a stale/misbound completion at the right path. PID absence must not override it.
        writeFileSync(receiptPath, JSON.stringify({ ...JSON.parse(actual), launcherPid: 0 }));
      } else {
        assert.equal(existsSync(receiptPath), false);
        execFileSync(path.join(bin, 'IsolationProbe.exe'), ['cleanup-task-fixture-profile', completionId], { windowsHide: true });
        // Fault injection: terminal task and open registration survived, but its derived barrier did not.
        const db = new DatabaseSync(path.join(workspace.dataDir, 'starhelm.db'));
        try { db.prepare('DELETE FROM meta WHERE key = ?').run('process_barrier'); }
        finally { db.close(); }
      }
      const executor = executorWriting();
      const revived = await openInstance(workspace, { executor });
      try {
        const recovered = revived.getTask(task);
        assert.equal(recovered?.status, crash === 'host' ? 'interrupted' : 'unverified');
        if (crash === 'launcher') assert.equal(recovered.failure?.code, 'PROCESS_UNCONFIRMED');
        const check = recovered.checks[0].latestRun;
        assert.equal(check?.status, 'error', 'an interrupted check is no longer running');
        assert.equal(check?.log_sha256, null);
        assert.ok(check?.finished_at);
        assert.ok(check.log_path);
        assert.match(readFileSync(check.log_path, 'utf8'), /child ready \d+/);
        assert.match(readFileSync(path.join(recovered.worktreePath, 'src', 'app.ts'), 'utf8'), /value = 2/);
        assert.equal((await revived.readReport(task)).json?.checks[0].evidenceOk, false);
        assert.equal(executor.starts, 0);
        await rejectsWith(revived.resolveInterruption(task, { confirmProcessesStopped: true }), 'PROCESS_UNCONFIRMED');
        await rejectsWith(revived.cleanupTask(task, { confirm: true }), 'PROCESS_UNCONFIRMED');
        await rejectsWith(revived.createTask({ goal: 'after unconfirmed Job' }), 'PROCESS_UNCONFIRMED');
        if (actual !== undefined) {
          writeFileSync(receiptPath, actual);
          const resolved = await revived.resolveInterruption(task, { confirmProcessesStopped: true });
          assert.equal(resolved.status, 'interrupted', 'exit confirmation does not rewrite the task outcome');
          assert.equal(resolved.checks[0].latestRun?.log_sha256, null);
          assert.equal((await revived.createTask({ goal: 'after interrupted Job was drained' })).status, 'awaiting_approval');
        }
      } finally {
        revived.close();
      }
    });
}
