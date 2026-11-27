'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mode = process.argv[2];
if (mode === 'child') {
  console.log(`child ready ${process.pid}`);
  setTimeout(() => {}, 60_000);
} else {
  assert.equal(fs.readSync(0, Buffer.alloc(1)), 0);
  assert.equal(process.env.STARHELM_PROBE_FIXTURE_SECRET, undefined);
  assert.match(fs.readFileSync('src/app.ts', 'utf8'), /value = 2/);
  assert.throws(() => fs.writeFileSync('src/app.ts', 'unexpected'), { code: /^(EPERM|EACCES)$/ });
  const gitDir = fs.readFileSync('.git', 'utf8').trim().replace(/^gitdir: /, '');
  assert.throws(() => fs.readFileSync(path.resolve(gitDir, 'HEAD')), { code: /^(EPERM|EACCES)$/ });
  assert.throws(() => fs.writeFileSync(path.resolve('..', '..', 'check-completions', 'unexpected.json'), 'not a receipt'),
    { code: /^(EPERM|EACCES)$/ });
  const marker = path.join(os.tmpdir(), 'starhelm-task-check.tmp');
  fs.writeFileSync(marker, 'container temp');
  fs.unlinkSync(marker);
  console.log(`fixture stdout ${mode}`);
  console.error(`fixture stderr ${mode}`);
  if (mode === 'fail') process.exitCode = 42;
  if (mode === 'hold') {
    const child = spawn(process.execPath, ['--preserve-symlinks-main', __filename, 'child'], {
      stdio: 'inherit', windowsHide: true, shell: false,
    });
    child.on('error', error => { throw error; });
    setTimeout(() => { process.exitCode = 99; }, 60_000);
  }
}
