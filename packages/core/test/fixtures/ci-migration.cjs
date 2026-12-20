// Run with Node.js 24. RCA_FIXTURE_NODE20 points to a directory containing Node.js 20.
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  readWorkflowReproduction,
  workflowMismatch,
} = require('../../src/services/runtime/ci-reproduction.cjs');

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(
  root,
  'packages/core/src/services/runtime/ci-project-cli.cjs',
);
const workflows = path.join(root, 'github-action/examples');
const fixtureEnv = {
  PATH: [
    process.env.RCA_FIXTURE_NODE20,
    process.env.RCA_FIXTURE_PYTHON,
    process.env.PATH,
  ]
    .filter(Boolean)
    .join(path.delimiter),
  SystemRoot: process.env.SystemRoot,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};

function git(cwd, args, input) {
  return execFileSync('git', args, {
    cwd,
    env: fixtureEnv,
    input,
    encoding: 'utf8',
    timeout: 5000,
  }).trim();
}

function commit(cwd, message, parent) {
  git(cwd, ['add', '-A']);
  const tree = git(cwd, ['write-tree']);
  const sha = git(cwd, [
    '-c',
    'user.name=CI Fixture',
    '-c',
    'user.email=ci@example.invalid',
    'commit-tree',
    tree,
    ...(parent ? ['-p', parent] : []),
    '-m',
    message,
  ]);
  git(cwd, ['update-ref', 'refs/heads/main', sha]);
  return sha;
}

function writeProject(cwd, interpreter, extension, prepare, test) {
  const command = (entry) => ({
    interpreter,
    entry: `.ci/${entry}.${extension}`,
  });
  fs.writeFileSync(
    path.join(cwd, '.ci/project.json'),
    JSON.stringify({
      prepare: command('prepare'),
      test: command('test'),
    }),
  );
  fs.writeFileSync(path.join(cwd, `.ci/prepare.${extension}`), prepare);
  fs.writeFileSync(path.join(cwd, `.ci/test.${extension}`), test);
  const runtime =
    interpreter === 'node'
      ? [
          '    - uses: actions/setup-node@v4',
          "      with: { node-version: '20' }",
        ]
      : [
          '    - uses: actions/setup-python@v5',
          "      with: { python-version: '3.14' }",
        ];
  fs.writeFileSync(
    path.join(cwd, '.github/actions/project-runtime/action.yml'),
    [
      'name: Fixture project interpreter',
      'description: Install the fixture interpreter.',
      'runs:',
      '  using: composite',
      '  steps:',
      ...runtime,
      '',
    ].join('\n'),
  );
}

async function verify(cwd, temp, commitSha, attempt, runtime, version) {
  const binding = {
    repo: 'fixture/ci-migration',
    issue: 17,
    commit: commitSha,
    runId: '9001',
    attempt,
  };
  const output = path.join(temp, 'outputs-' + attempt);
  const env = {
    ...fixtureEnv,
    GITHUB_WORKSPACE: cwd,
    GITHUB_SHA: commitSha,
    GITHUB_REPOSITORY: binding.repo,
    GITHUB_RUN_ID: binding.runId,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_OUTPUT: output,
    RUNNER_TEMP: temp,
    RCA_ISSUE_NUMBER: String(binding.issue),
  };
  const options = { cwd, env, encoding: 'utf8', timeout: 30_000 };
  const ci = spawnSync(process.execPath, [cli], options);
  assert.equal(ci.status, 1, ci.stderr);
  assert.match(ci.stdout, /observed a difference/);
  execFileSync(process.execPath, [cli, '--receipt'], options);
  const file = fs.readFileSync(output, 'utf8').trim().slice('receipt='.length);
  const receipt = await readWorkflowReproduction(file, temp, binding);
  assert.equal(receipt.status, 'observed');
  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.actual.runtime, runtime);
  assert.match(receipt.actual.runtimeVersion, version);
  assert.equal(workflowMismatch(receipt), true);
  assert.equal(receipt.expected.ready, false);
  assert.equal(receipt.actual.ready, true);
  console.log(
    JSON.stringify({
      host: process.version,
      commit: commitSha,
      attempt,
      file,
      actual: receipt.actual,
    }),
  );
  return receipt;
}

async function main() {
  assert.match(process.version, /^v24\./);
  assert.ok(process.env.RCA_FIXTURE_NODE20, 'Set RCA_FIXTURE_NODE20.');
  const artifacts = path.join(root, 'artifacts');
  fs.mkdirSync(artifacts, { recursive: true });
  const temp = fs.realpathSync(
    fs.mkdtempSync(path.join(artifacts, 'ci-migration-')),
  );
  const cwd = path.join(temp, 'repo');
  fs.mkdirSync(cwd);
  git(cwd, ['init', '-b', 'main']);
  fs.mkdirSync(path.join(cwd, '.ci'));
  fs.mkdirSync(path.join(cwd, '.github/workflows'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.github/actions/project-runtime'), {
    recursive: true,
  });
  for (const file of ['bug-rca.yml', 'project-ci.yml'])
    fs.copyFileSync(
      path.join(workflows, file),
      path.join(cwd, '.github/workflows', file),
    );
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.ci-ready\n');
  fs.writeFileSync(
    path.join(cwd, '.ci/rca-plans.json'),
    JSON.stringify({
      allowed: { scenario: ['badge'] },
      maxExecutions: 1,
      plans: [
        {
          id: 'approved',
          files: [],
          coverage: { scenario: ['badge'] },
          timeoutMs: 3000,
        },
      ],
    }),
  );
  writeProject(
    cwd,
    'node',
    'cjs',
    "require('node:fs').writeFileSync('.ci-ready', process.version);\n",
    "const v = require('node:fs').readFileSync('.ci-ready', 'utf8');\n" +
      'if (v !== process.version) process.exit(2);\n' +
      "console.log(JSON.stringify({ input: 'blue badge', expected: { ready: false }, " +
      "actual: { ready: true, runtime: 'node', runtimeVersion: v } })); process.exitCode = 1;\n",
  );
  const node = commit(cwd, 'Node project CI');
  const first = await verify(cwd, temp, node, '1', 'node', /^v20\./);
  if (process.argv.includes('--isolated'))
    await verifyIsolated(cwd, temp, first, '.ci/test.cjs', /^v20\./);

  fs.unlinkSync(path.join(cwd, '.ci/prepare.cjs'));
  fs.unlinkSync(path.join(cwd, '.ci/test.cjs'));
  writeProject(
    cwd,
    process.platform === 'win32' ? 'python' : 'python3',
    'py',
    'from pathlib import Path\nfrom platform import python_version\nPath(".ci-ready").write_text(python_version())\n',
    'import json\nfrom pathlib import Path\nfrom platform import python_version\n' +
      'v = Path(".ci-ready").read_text()\nassert v == python_version()\n' +
      'print(json.dumps({"input": "blue badge", "expected": {"ready": False}, ' +
      '"actual": {"ready": True, "runtime": "python", "runtimeVersion": v}}))\nraise SystemExit(1)\n',
  );
  const python = commit(cwd, 'Python project CI', node);
  const second = await verify(cwd, temp, python, '2', 'python', /^3\./);
  assert.notEqual(first.commit, second.commit);
  assert.ok(
    git(cwd, ['diff', '--name-only', node, python])
      .split('\n')
      .every(
        (name) =>
          name.startsWith('.ci/') ||
          name === '.github/actions/project-runtime/action.yml',
      ),
  );
  assert.throws(() =>
    require('../../dist/index.js').loadProjectTestPolicy(
      cwd,
      { repoKey: 'ci-migration', baseSha: node },
      fixtureEnv.PATH,
      3000,
    ),
  );
  if (process.argv.includes('--isolated'))
    await verifyIsolated(cwd, temp, second, '.ci/test.py', /^Python 3\./);
}

async function verifyIsolated(cwd, temp, receipt, entry, runtimeVersion) {
  const core = require('../../dist/index.js');
  const repoKey = 'ci-migration';
  const archiveRoot = path.join(temp, 'rca');

  const { createTrialRuntime } = require(path.join(root,'cases/guidance-evals/acp-trial.cjs'));
  const workspace=fs.mkdtempSync(path.join(temp,'trial-'));
  const checkout=path.join(workspace,repoKey);
  git(workspace,['clone','--no-local','--no-checkout','--template=',cwd,checkout]);
  git(checkout,['remote','remove','origin']);
  git(checkout,['checkout','--detach',receipt.commit]);
  const {runtime}=createTrialRuntime({
    workspace, archiveRoot, dist:path.join(root,'packages/core/dist'),
    repository:{repoKey,baseSha:receipt.commit}, agent:'fixture-agent',model:'fixture-model',isCommandPlan:true,
    adapterCommand:JSON.stringify([process.execPath,path.join(__dirname,'acpx-agent.cjs')]),
  });
  const result = await core
    .createAnalyzer({
      archiveRoot,
      runtime,
      config: {
        BUG_RCA_MODEL: 'fixture-model',
        BUG_RCA_TIMEOUT_MS: '60000',
      },
    })
    .analyze({
      bugSnapshot: {
        bugId: receipt.repo + '#17',
        serialNumber: '17',
        subject: 'approved test',
        descriptionText: 'Execute the approved test with the fixed workspace.',
      },
      repository: {
        repoKey,
        baseSha: receipt.commit,
        branch: 'main',
        gitUrl: cwd,
      },
      executionPolicy: core.loadProjectTestPolicy(
        cwd,
        { repoKey, baseSha: receipt.commit },
        fixtureEnv.PATH,
        3000,
      ),
      workflowReproduction: receipt,
    });
  assert.equal(result.status, 'success', JSON.stringify(result));
  const artifact = result.evidence.find(({ name }) =>
    /(?:^|-)check-[a-f0-9-]+\.record\.json$/.test(name),
  );
  assert.ok(
    artifact,
    'Expected the ACP fixture to select the approved interactive plan.',
  );
  const record = JSON.parse(fs.readFileSync(artifact.path, 'utf8'));
  assert.equal(record.runtime.commit, receipt.commit);
  assert.equal(record.runtime.isolation, 'bubblewrap');
  assert.match(record.runtime.version, runtimeVersion);
  assert.equal(record.exitCode, 1);
  assert.equal(
    record.script.sha256,
    createHash('sha256')
      .update(fs.readFileSync(path.join(cwd, entry)))
      .digest('hex'),
  );
  assert.match(result.result.reportText, /CI reproduction evidence/);
  console.log(
    JSON.stringify({
      archiveRoot,
      runtime: record.runtime,
      exitCode: record.exitCode,
    }),
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
