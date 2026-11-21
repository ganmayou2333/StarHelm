import path from 'node:path';
import { FakeHelm, StarHelm } from '../../src/index.js';
import { createApprovedTask, executorWriting } from '../helpers.js';
import { WindowsTaskFixture } from './windows-task-fixture.js';

const [root] = process.argv.slice(2);
const instance = await StarHelm.open({
  config: {
    repoPath: path.join(root, 'repo'), dataDir: path.join(root, 'instance'),
    checks: [{ id: 'unit', title: 'Windows Job crash fixture', command: 'starhelm-windows-fixture',
      args: ['hold'], cwd: '.', required: true, timeoutMs: 30_000 }],
  },
  helm: new FakeHelm(), executor: executorWriting(),
  checkExecutor: new WindowsTaskFixture(root, (chunk) => { process.stdout.write(chunk); }),
});
try {
  const task = await createApprovedTask(instance, 'crash while a Job owns the check');
  console.log(`task ${task.id}`);
  await instance.runTask(task.id);
} finally {
  instance.close();
}
