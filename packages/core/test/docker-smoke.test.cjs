const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const {
  DockerSandboxRunner,
} = require('../dist/services/sandbox/docker-sandbox-runner.service');
const {
  LocalDockerRemote,
} = require('../dist/services/sandbox/local-docker-remote');

test('Docker checks out a pinned bundle and initializes the offline ACP fixture', async (t) => {
  const artifacts = path.resolve('artifacts');
  fs.mkdirSync(artifacts, { recursive: true });
  const root = fs.mkdtempSync(path.join(artifacts, 'docker-smoke-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  const git = (...args) =>
    execFileSync('git', ['-C', source, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(root, 'empty.gitconfig'),
      },
    }).trim();
  git('init', '-q');
  fs.copyFileSync(
    path.join(__dirname, 'fixtures/acpx-agent.cjs'),
    path.join(source, 'agent.cjs'),
  );
  git('add', 'agent.cjs');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'ACP fixture',
  );
  const baseSha = git('rev-parse', 'HEAD');
  const image =
    process.env.BUG_RCA_ACPX_IMAGE?.trim() || 'bug-rca-sandbox:acpx';
  const settings = {
    BUG_RCA_ACPX_IMAGE: image,
    BUG_RCA_WORKSPACE_DIR: root,
    BUG_RCA_SANDBOX_NETWORK: 'none',
    BUG_RCA_AGENT: 'fixture-agent',
    BUG_RCA_ACP_AGENT_COMMAND: JSON.stringify([
      'node',
      '/workspace/fixture/agent.cjs',
    ]),
  };
  const config = { get: (key) => settings[key] };
  const remote = new LocalDockerRemote(config);
  await remote.selfCheck();
  // Require a local image before the runner creates any resources.
  await remote.exec(
    ['docker', 'image', 'inspect', '--format', '{{.Id}}', image],
    { timeoutMs: 15000 },
  );
  const runner = new DockerSandboxRunner(
    config,
    {
      async createBundle(_, output) {
        git('bundle', 'create', output, 'HEAD');
      },
    },
    remote,
  );
  const analysisId = randomUUID();
  const { sandboxId, setup } = await runner.create({
    analysisId,
    repository: {
      repoKey: 'fixture',
      baseSha,
      gitUrl: 'https://example.invalid/fixture.git',
      branch: git('branch', '--show-current'),
    },
    ttlMs: 180000,
  });
  try {
    assert.equal(await runner.status(sandboxId), 'running');
    assert.equal(setup.repos[0].headSha, baseSha);
    assert.equal(setup.runner.agent, 'fixture-agent');
    assert.equal(setup.runner.adapter, 'configured');
    const { stdout } = await remote.exec(
      [
        'docker',
        'exec',
        sandboxId,
        'node',
        '-e',
        `
      const assert = require('node:assert/strict');
      assert.notEqual(process.getuid(), 0);
      assert.deepEqual(Object.keys(require('node:os').networkInterfaces()), ['lo']);
      for (const key of ['GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'])
        assert.equal(process.env[key], undefined);
      process.stdout.write(require('node:child_process').execFileSync('git', ['-C', '/workspace/fixture', 'rev-parse', 'HEAD']));
    `,
      ],
      { timeoutMs: 15000 },
    );
    assert.equal(stdout.trim(), baseSha);
  } finally {
    await runner.destroy(sandboxId);
  }
  assert.equal(await runner.status(sandboxId), 'missing');
  assert.equal(fs.existsSync(path.join(root, analysisId)), false);
});
