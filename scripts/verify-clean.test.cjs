const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { verifyClean } = require('./verify-clean.cjs');

test('clean verification copies only tracked working files and keeps receipts after success and failure', () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'rca-clean-test-'));
  try {
    const env = { ...process.env };
    delete env.GIT_INDEX_FILE;
    const git = (...args) => execFileSync('git', args, { cwd: root, env, stdio: 'pipe' });
    git('init');
    const write = (name, content) => {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    write('.gitignore', 'gitcode/\n.env\nartifacts/\n');
    write('packages/core/source file.txt', 'index version');
    write('packages/core/.env.example', 'tracked template');
    write('deleted.txt', 'tracked deletion');
    git('add', '--', '.gitignore', 'packages/core', 'deleted.txt');
    fs.unlinkSync(path.join(root, 'deleted.txt'));
    write('packages/core/source file.txt', 'working version');
    for (const name of ['gitcode/repo.txt', 'artifacts/replay/manifest.json',
      'packages/core/.env', 'untracked.txt', 'artifacts/old-receipt.json']) {
      write(name, 'must not be copied');
    }
    write('fake-npm.cjs', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      assert.equal(process.env.npm_config_offline, 'true');
      assert.equal(fs.readFileSync('packages/core/source file.txt', 'utf8'), 'working version');
      assert.equal(fs.readFileSync('packages/core/.env.example', 'utf8'), 'tracked template');
      for (const file of ['gitcode', 'apps', 'artifacts', '.git', 'untracked.txt',
        'deleted.txt', 'packages/core/.env']) assert.equal(fs.existsSync(file), false);
      assert.deepEqual(process.argv.slice(2), process.argv[2] === 'ci'
        ? ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund']
        : ['run', 'verify']);
    `);
    const receipt = verifyClean(root, path.join(root, 'fake-npm.cjs'));
    assert.deepEqual(receipt.results.map(row => row.exitCode), [0, 0]);
    assert.equal(receipt.cleaned, true);
    assert.equal(fs.existsSync(receipt.target), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(receipt.receiptDir, 'receipt.json'), 'utf8')), receipt);
    assert.ok(fs.existsSync(path.join(receipt.receiptDir, 'run.log')));

    write('fake-npm.cjs', 'console.error("fixture failure"); process.exit(3);');
    const failure = verifyClean(root, path.join(root, 'fake-npm.cjs'));
    assert.deepEqual(failure.results.map(row => row.exitCode), [3]);
    assert.equal(failure.cleaned, true);
    assert.equal(fs.existsSync(failure.target), false);
    assert.match(fs.readFileSync(path.join(failure.receiptDir, 'ci.log'), 'utf8'), /fixture failure/);
    assert.ok(fs.existsSync(path.join(root, 'artifacts/old-receipt.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
