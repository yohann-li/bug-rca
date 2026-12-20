const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const manifest = require('../package.json');

test('a clean pack installs and runs in a strict external TypeScript project', () => {
  const npm = process.env.npm_execpath;
  assert.ok(npm, 'Run via npm test');
  const core = path.resolve(__dirname, '..');
  const artifacts = path.join(core, '..', '..', 'artifacts');
  fs.mkdirSync(artifacts, { recursive: true });
  const stage = fs.mkdtempSync(path.join(artifacts, 'rca-package-source-'));
  const consumer = fs.mkdtempSync(path.join(tmpdir(), 'rca-package-test-'));
  const exec = (args, cwd = consumer, extraEnv = {}) => {
    const result = spawnSync(process.execPath, args, {
      cwd, encoding: 'utf8', timeout: 120_000, windowsHide: true,
      env: { ...process.env, npm_config_offline: 'true', ...extraEnv },
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    return result.stdout;
  };
  try {
    for (const name of ['LICENSE', 'package.json', 'README.md', 'tsconfig.json', 'tsconfig.build.json', 'scripts', 'src']) {
      fs.cpSync(path.join(core, name), path.join(stage, name), { recursive: true });
    }
    assert.equal(fs.existsSync(path.join(stage, 'dist')), false);
    const packCache = { npm_config_cache: path.join(consumer, 'pack-cache') };
    const [archive] = JSON.parse(exec([
      npm, 'pack', '--offline', '--workspaces=false', '--json', '--pack-destination', consumer,
    ], stage, packCache));
    const paths = archive.files.map(file => file.path);
    for (const file of ['package.json', 'README.md', 'dist/cli.js', 'dist/index.js', 'dist/index.d.ts',
      'dist/archive.js', 'dist/archive.d.ts']) assert.ok(paths.includes(file), file);
    const runtime = 'src/services/runtime';
    for (const name of fs.readdirSync(path.join(core, runtime)).filter(name => name.endsWith('.cjs'))) {
      assert.ok(paths.includes(`dist/services/runtime/${name}`), name);
    }
    assert.deepEqual(paths.filter(file => !file.startsWith('dist/')), ['LICENSE', 'README.md', 'package.json']);
    assert.ok(!paths.some(file => /(^|[/.-])(viewer|tests?|fixtures?|\.env)([/.-]|$)/.test(file)));

    const lock = require('../../../package-lock.json');
    const archiveSpec = 'file:' + archive.filename;
    const consumerManifest = {
      name: 'bug-rca-pack-consumer',
      version: '0.0.0',
      private: true,
      type: 'module',
      dependencies: {
        [manifest.name]: archiveSpec,
        typescript: manifest.devDependencies.typescript,
      },
    };
    const { packages } = structuredClone(lock);
    packages[''] = consumerManifest;
    delete packages['packages/core'];
    packages['node_modules/' + manifest.name] = {
      version: manifest.version,
      resolved: archiveSpec,
      integrity: archive.integrity,
      dependencies: manifest.dependencies,
      engines: manifest.engines,
    };
    // Reuse the exact registry artifacts from npm ci. No packuments are
    // required, including when the npm cache holds only tarballs.
    fs.writeFileSync(path.join(consumer, 'package.json'), JSON.stringify(consumerManifest));
    fs.writeFileSync(path.join(consumer, 'package-lock.json'), JSON.stringify({
      name: consumerManifest.name,
      version: consumerManifest.version,
      lockfileVersion: lock.lockfileVersion,
      packages,
    }));
    exec([npm, 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund']);
    const packed = JSON.parse(fs.readFileSync(path.join(consumer, 'node_modules', manifest.name, 'package.json'), 'utf8'));
    assert.equal(packed.dependencies.acpx, 'latest');
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'pack-consumer.mts'), path.join(consumer, 'smoke.mts'));
    fs.writeFileSync(path.join(consumer, 'tsconfig.json'), JSON.stringify({
      files: ['smoke.mts'],
      compilerOptions: {
        strict: true, skipLibCheck: false, module: 'NodeNext', target: 'ES2023',
        lib: ['ES2023', 'DOM'], types: [], declaration: true,
      },
    }));
    exec([path.join(consumer, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json']);
    const { id } = JSON.parse(exec(['smoke.mjs']).trim().split(/\r?\n/).at(-1));
    assert.equal(fs.readFileSync(path.join(consumer, 'archive', id, 'evidence', 'report.md'), 'utf8'), '# Report');
    assert.deepEqual(fs.readFileSync(path.join(consumer, 'archive', id, 'evidence', 'evidence-1-receipt.json')), Buffer.from('{}'));
  } finally {
    for (const [directory, parent, prefix] of [
      [consumer, tmpdir(), 'rca-package-test-'],
      [stage, artifacts, 'rca-package-source-'],
    ]) {
      assert.equal(path.dirname(directory), parent);
      assert.ok(path.basename(directory).startsWith(prefix));
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});
