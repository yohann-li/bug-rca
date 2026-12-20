import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadCore, runAction } from './main.mjs';
import { formatComment } from './comment-formatter.mjs';
import { issueFinding, verifyWorkflowIntervention } from './issue-finding.mjs';
import { readPublishPayload, writePublishPayload } from './publish-payload.mjs';
async function main(
  env,
  { github = {}, core: analyzer, outputs = {}, summaries = [] },
) {
  const core = {
    getInput(name, options) {
      const value = env['INPUT_' + name.toUpperCase()] ?? '';
      return options?.trimWhitespace === false ? value : value.trim();
    },
    setSecret() {},
    info() {},
    setOutput(name, value) {
      outputs[name] = value;
    },
    summary: {
      addRaw(body) {
        return { write: async () => summaries.push(body) };
      },
    },
    setFailed(error) {
      throw error;
    },
  };
  return runAction({
    env,
    core,
    github,
    analyzer,
    context: { eventName: env.GITHUB_EVENT_NAME, payload: env.event },
  });
}

function fixtureGithub(event, overrides = {}) {
  return {
    rest: {
      repos: {
        get: async () => ({ data: event.repository }),
        getCollaboratorPermissionLevel: async ({ username }) => {
          assert.equal(username, event.sender.login);
          return { data: { permission: 'write', user: event.sender } };
        },
        ...overrides,
      },
      issues: {},
      reactions: {},
    },
  };
}

function publishingGithub(event, replies, claim) {
  const github = fixtureGithub(event);
  github.rest.reactions.createForIssueComment = async ({
    comment_id,
    content,
  }) => {
    assert.equal(comment_id, event.comment.id);
    assert.equal(content, 'eyes');
    return { status: claim() ? 201 : 200 };
  };
  github.rest.issues.createComment = async ({ issue_number, body }) => {
    assert.equal(issue_number, event.issue.number);
    replies.push(body);
    return { status: 201 };
  };
  return github;
}
const repoId = 12;
const userId = 34;
async function actionFixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bug-rca-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init', '-b', 'main');
  await writeFile(
    path.join(dir, 'fixture-source.cjs'),
    'module.exports = (value) => value;\n',
  );
  git('add', 'fixture-source.cjs');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-m',
    'fixture',
  );
  const actor = { id: userId, type: 'User', login: 'fixture-owner' };
  const repository = {
    id: repoId,
    default_branch: 'main',
    full_name: 'fixture-owner/test',
    private: true,
    visibility: 'private',
    fork: false,
  };
  const event = {
    repository,
    sender: actor,
    action: 'created',
    issue: {
      state: 'open',
      title: 'Example',
      body: 'A failing check',
      number: 1,
      user: { id: 999 },
    },
    comment: {
      id: 103,
      body: '/rca',
      author_association: 'OWNER',
      user: actor,
    },
  };
  const env = {
    GITHUB_EVENT_NAME: 'issue_comment',
    event,
    GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: repository.full_name,
    GITHUB_REPOSITORY_ID: String(repoId),
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR_ID: String(userId),
    GITHUB_ACTOR: actor.login,
    GITHUB_TRIGGERING_ACTOR: actor.login,
    GITHUB_SHA: git('rev-parse', 'HEAD'),
    GITHUB_WORKFLOW_SHA: 'a'.repeat(40),
    GITHUB_WORKFLOW_REF: `${repository.full_name}/.github/workflows/bug-rca.yml@refs/heads/main`,
    GITHUB_RUN_ID: '456',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_API_URL: 'https://api.github.com',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_OS: 'Linux',
    RUNNER_TEMP: dir,
    INPUT_AGENT: 'fixture-agent',
    INPUT_AGENT_COMMAND: '["/opt/fixture"]',
    INPUT_SANDBOX_IMAGE: 'bug-rca-fixture:local',
    'INPUT_GITHUB-TOKEN': 'fixture-github-token',
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
  };
  return { env, event, repository };
}

test('authorization gate rejects public events and reruns by a different GitHub user before I/O', async (t) => {
  const { event, env } = await actionFixture(t);
  const dependencies = {
    github: fixtureGithub(event, { get: () => assert.fail('GitHub fetch') }),
  };
  await assert.rejects(
    main({ ...env, GITHUB_REPOSITORY: 'wrong-owner/test' }, dependencies),
    { code: 'scope' },
  );
  event.repository.private = false;
  await assert.rejects(main(env, dependencies), { code: 'scope' });
  event.repository.private = true;
  await assert.rejects(
    main({ ...env, GITHUB_TRIGGERING_ACTOR: 'wrong-user' }, dependencies),
    { code: 'identity' },
  );
  await assert.rejects(
    main(env, {
      github: fixtureGithub(event, {
        get: async () => ({
          data: { ...event.repository, visibility: 'public' },
        }),
      }),
    }),
    { code: 'scope' },
  );
  await assert.rejects(
    main(env, {
      github: fixtureGithub(event, {
        getCollaboratorPermissionLevel: async () => ({
          data: { permission: 'none', user: event.sender },
        }),
      }),
    }),
    { code: 'identity' },
  );
});

test('only exact new /rca comments on open Issues pass the gate', async (t) => {
  const { env, event } = await actionFixture(t);
  const deps = { github: fixtureGithub(event, { get: () => assert.fail() }) };
  for (const changed of [
    { action: 'edited' },
    { action: 'deleted' },
    { issue: { ...event.issue, pull_request: {} } },
    { issue: { ...event.issue, state: 'closed' } },
    ...['/rcax', '/rca url', '/rca\nmore', '/RCA', ''].map((body) => ({
      comment: { ...event.comment, body },
    })),
    { comment: { ...event.comment, author_association: 'NONE' } },
    { comment: { ...event.comment, id: 0 } },
  ]) {
    env.event = { ...event, ...changed };
    assert.equal((await main(env, deps)).skipped, true);
  }
  env.event = event;
  await assert.rejects(main({ ...env, GITHUB_RUN_ATTEMPT: '2' }, deps), {
    code: 'scope',
  });
  for (const sender of [
    { ...event.sender, id: 999 },
    { ...event.sender, type: 'Bot' },
    { ...event.sender, login: 'other' },
  ]) {
    env.event = { ...event, sender };
    await assert.rejects(main(env, deps), { code: 'identity' });
  }
});

test('claims once and publishes Core defect analysis with a pending comparison independently of report prose', async (t) => {
  const { createAnalyzer: createCore } = await loadCore();
  const { env, event } = await actionFixture(t);
  const replies = [];
  let claims = 0,
    calls = 0;
  const dependencies = {
    github: publishingGithub(event, replies, () => ++claims === 1),
    core: {
      createAnalyzer({ config, archiveRoot }) {
        calls++;
        assert.equal(config.BUG_RCA_AGENT, 'fixture-agent');
        assert.equal(config.BUG_RCA_ACP_AGENT_COMMAND, '["/opt/fixture"]');
        assert.ok(!JSON.stringify(config).includes(env['INPUT_GITHUB-TOKEN']));
        return createCore({
          archiveRoot,
          config,
          runtime: {
            sandbox: {
              create: async ({ repository }) => {
                assert.equal(repository.baseSha, env.GITHUB_SHA);
                return {
                  sandboxId: 'test',
                  workspaceDir: '/workspace',
                  setup: { repos: [] },
                };
              },
              status: async () => 'running',
              collect: async () => ({ diffs: [], evidence: [] }),
              destroy: async () => {},
            },
            agent: {
              createClient: async () => ({}),
              createSession: async () => 'entry',
              promptAgentJson: async () => ({
                text: '### Root cause\nPrivate prose and code that must never be posted\n```js\nthrow Error()\n```',
                evidenceReview: {
                  sessionId: 'entry',
                  turnId: 'one',
                  items: [
                    {
                      id: 'boundary',
                      classification: 'defect',
                      observation: 'Output length grew by one.',
                      basis:
                        'An empty removal inserts undefined at the destination.',
                      causality: { status: 'pending' },
                      pending: [{ reason: 'Private follow-up' }],
                      references: [
                        {
                          kind: 'source',
                          repoKey: 'test',
                          baseSha: env.GITHUB_SHA,
                          file: 'fixture-source.cjs',
                          sha256: createHash('sha256')
                            .update('module.exports = (value) => value;\n')
                            .digest('hex'),
                        },
                      ],
                    },
                  ],
                },
              }),
              collectDiagnostics: async () => ({
                supported: true,
                complete: true,
                transferred: true,
              }),
            },
          },
        });
      },
    },
  };
  await assert.rejects(
    main({ ...env, INPUT_AGENT: '' }, dependencies),
    /agent/,
  );
  await assert.rejects(
    main({ ...env, INPUT_AGENT_COMMAND: '[]' }, dependencies),
    /agent-command/,
  );
  assert.equal(claims, 0);
  assert.equal((await main(env, dependencies)).status, 'success');
  assert.equal((await main(env, dependencies)).skipped, true);
  assert.equal(calls, 1);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /An empty removal inserts undefined/);
  assert.match(replies[0], /Causal comparison pending/);
  assert.doesNotMatch(
    replies[0],
    /Private prose|Private follow-up|established|verified root cause/i,
  );
  assert.match(replies[0], /completed the investigation/);
});

test('structured reviews bind to workflow or host-recorded evidence and the checked-out commit', async (t) => {
  const { env } = await actionFixture(t);
  const repository = { repoKey: 'test', baseSha: env.GITHUB_SHA };
  const event = { repo: env.GITHUB_REPOSITORY, issueNumber: 1 };
  const file = path.join(env.RUNNER_TEMP, 'reproduction.json');
  const { readWorkflowReproduction } = await loadCore();
  const receiptBinding = {
    repo: event.repo,
    issue: event.issueNumber,
    commit: repository.baseSha,
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
  };
  const receipt = {
    version: 2,
    status: 'observed',
    exitCode: 0,
    repo: event.repo,
    issue: 1,
    commit: repository.baseSha,
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    input: 'fixture --scenario missing',
    expected: { exitCode: 1 },
    actual: { exitCode: 0 },
    comparison: { exitCode: 1 },
  };
  await writeFile(file, JSON.stringify(receipt));
  const workflow = await readWorkflowReproduction(
    file,
    env.RUNNER_TEMP,
    receiptBinding,
  );
  await assert.rejects(
    readWorkflowReproduction(file, env.RUNNER_TEMP, {
      ...receiptBinding,
      attempt: '2',
    }),
    /bound to this Issue/,
  );
  const workspace = env.GITHUB_WORKSPACE;
  const citation = {
    kind: 'source',
    ...repository,
    file: 'fixture-source.cjs',
    sha256: createHash('sha256')
      .update('module.exports = (value) => value;\n')
      .digest('hex'),
  };
  const item = {
    classification: 'defect',
    basis: 'The dispatcher ignores the unsupported argument.',
    causality: { status: 'pending' },
    references: [citation],
  };
  const review = {
    items: [
      { ...item, classification: 'pending', basis: 'Do not publish this.' },
      item,
    ],
  };
  const finding = issueFinding(review, repository, workspace, workflow);
  assert.deepEqual(finding.causes, [
    {
      text: item.basis,
      status: 'pending',
      sources: [citation.file],
      baseSha: repository.baseSha,
    },
  ]);
  const reply = formatComment({
    repo: event.repo,
    env,
    run: { status: 'success' },
    finding,
  });
  assert.match(reply, /Causal comparison pending/);
  assert.match(reply, /The dispatcher ignores the unsupported argument/);
  assert.ok(
    reply.includes('/blob/' + repository.baseSha + '/fixture-source.cjs)'),
  );
  assert.match(
    reply,
    /Expected: <code>exitCode=1<\/code>\n- Observed: <code>exitCode=0<\/code>/,
  );
  assert.doesNotMatch(reply, /Do not publish this/);
  const comparedItem = {
    ...item,
    causality: {
      status: 'compared',
      cause: 'Different controls isolate the unsupported argument.',
    },
  };
  const multiple = issueFinding(
    { items: [item, comparedItem] },
    repository,
    workspace,
    workflow,
  );
  const combined = formatComment({
    repo: event.repo,
    env,
    run: { status: 'success' },
    finding: multiple,
  });
  assert.match(combined, /Causal comparison recorded/);
  assert.match(combined, /Different controls isolate/);
  assert.match(combined, /Causal comparison pending/);
  assert.doesNotMatch(
    formatComment({
      repo: event.repo,
      env,
      run: { status: 'failed' },
      finding: multiple,
    }),
    /Different controls isolate/,
  );
  const secret = 'fixture_token.example';
  const redacted = formatComment({
    repo: event.repo,
    env,
    run: { status: 'success' },
    finding: {
      causes: [{ ...finding.causes[0], text: `Unexpected text ${secret}` }],
      reproduction: {
        ...workflow,
        actual: { ...workflow.actual, extra: secret },
      },
    },
    secrets: [secret],
  });
  assert.doesNotMatch(redacted, /fixture(?:_|&#95;)token/);
  assert.equal([...redacted.matchAll(/REDACTED/g)].length, 2);
  assert.deepEqual(
    issueFinding(undefined, repository, workspace, workflow).causes,
    [],
  );
  const intervention = {
    file: 'fixture-source.cjs',
    line: 1,
    before: 'module.exports = (value) => value;',
    after: 'module.exports = (value) => value ?? false;',
    actual: { exitCode: 1 },
  };
  await writeFile(file, JSON.stringify({ ...receipt, intervention }));
  const compared = await readWorkflowReproduction(
    file,
    env.RUNNER_TEMP,
    receiptBinding,
  );
  verifyWorkflowIntervention(compared, repository, workspace);
  const controlled = issueFinding(undefined, repository, workspace, compared);
  assert.deepEqual(controlled.causes, []);
  assert.match(
    formatComment({
      repo: event.repo,
      env,
      run: { status: 'success' },
      finding: controlled,
    }),
    /Controlled edit: changing .*fixture-source.cjs#L1/,
  );
  assert.throws(
    () =>
      verifyWorkflowIntervention(
        {
          ...compared,
          intervention: { ...intervention, before: 'unmatched Git text' },
        },
        repository,
        workspace,
      ),
    /does not match/,
  );
  await writeFile(
    file,
    JSON.stringify({
      ...receipt,
      intervention: { ...intervention, actual: { exitCode: 0 } },
    }),
  );
  await assert.rejects(
    readWorkflowReproduction(file, env.RUNNER_TEMP, receiptBinding),
    /Invalid workflow reproduction receipt/,
  );
  for (const override of [
    { file: '../fixture-source.cjs' },
    { file: 'missing.txt' },
    { repoKey: 'foreign' },
    { sha256: '0'.repeat(64) },
    { baseSha: '0'.repeat(40) },
  ]) {
    const rejected = issueFinding(
      { items: [{ ...item, references: [{ ...citation, ...override }] }] },
      repository,
      workspace,
      workflow,
    );
    assert.deepEqual(rejected.causes, []);
    assert.match(
      formatComment({
        repo: event.repo,
        env,
        run: { status: 'success' },
        finding: rejected,
      }),
      /No source citation/,
    );
  }
  const id = 'check-12345678-1234-4123-8123-123456789abc';
  const observed = {
    input: receipt.input,
    expected: receipt.expected,
    actual: receipt.actual,
  };
  const archivedAs = 'evidence-1-' + id + '.record.json';
  const record = {
    artifactRef: id,
    sourceVersions: [repository],
    script: { postExecutionIntegrity: 'unchanged', sha256: 'b'.repeat(64) },
    stdout: JSON.stringify(observed),
    stderr: '',
    exitCode: 0,
    signal: null,
    stopReason: null,
    spawnError: null,
    outputTruncated: false,
  };
  const bytes = JSON.stringify(record);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const findingFor = () =>
    issueFinding(
      {
        items: [
          {
            ...item,
            references: [
              citation,
              { kind: 'receipt', artifactRef: id, recordSha256: digest },
            ],
          },
        ],
      },
      repository,
      workspace,
      undefined,
      env.RUNNER_TEMP,
    );
  assert.equal(findingFor().reproduction, undefined);
  await writeFile(path.join(env.RUNNER_TEMP, archivedAs), bytes);
  assert.deepEqual(findingFor().reproduction, {
    ...observed,
    exitCode: 0,
    origin: 'analysis',
  });
  assert.equal(findingFor().causes[0].text, item.basis);
  await writeFile(path.join(env.RUNNER_TEMP, archivedAs), bytes + ' ');
  assert.equal(findingFor().reproduction, undefined);
});

test('investigation failure comments show actionable hints for known stop reasons without echoing unknown values', () => {
  const base = {
    repo: 'acme/private-app',
    env: { GITHUB_RUN_ID: '77' },
    secrets: [],
  };
  const interrupted = formatComment({
    ...base,
    run: { status: 'failed', stopReason: 'final_report_invalid' },
  });
  assert.match(interrupted, /The investigation did not complete\./);
  assert.match(interrupted, /structured evidence review/);
  assert.match(interrupted, /post \/rca again to retry\./);

  const timedOut = formatComment({
    ...base,
    run: { status: 'failed', stopReason: 'global_timeout' },
  });
  assert.match(timedOut, /timeout-ms/);

  const unknown = formatComment({
    ...base,
    run: { status: 'failed', stopReason: 'raw_secret_reason_should_not_echo' },
  });
  assert.match(unknown, /The investigation did not complete\./);
  assert.doesNotMatch(unknown, /raw_secret_reason_should_not_echo/);
});

test('two-job investigate and publish modes isolate copilot-token from issues: write', async (t) => {
  const { createAnalyzer: createCore } = await loadCore();
  const { env, event } = await actionFixture(t);

  const copilotSecret = 'ghs_copilot_requests_only_secret';
  const replies = [];
  let repositoryReads = 0;
  let claims = 0;

  const investigateEnv = {
    ...env,
    INPUT_MODE: 'investigate',
    INPUT_AGENT: 'copilot',
    INPUT_AGENT_COMMAND: '',
    INPUT_COPILOT_TOKEN: copilotSecret,
  };

  const investigateResult = await main(investigateEnv, {
    github: fixtureGithub(event, {
      get: async () => {
        repositoryReads++;
        return { data: event.repository };
      },
    }),
    core: {
      createAnalyzer({ config, archiveRoot }) {
        assert.equal(config.BUG_RCA_AGENT, 'copilot');
        assert.equal(config.COPILOT_GITHUB_TOKEN, copilotSecret);
        assert.ok(!JSON.stringify(config).includes(env['INPUT_GITHUB-TOKEN']));
        return createCore({
          archiveRoot,
          config,
          runtime: {
            sandbox: {
              create: async () => ({
                sandboxId: 'test',
                workspaceDir: '/workspace',
                setup: { repos: [] },
              }),
              status: async () => 'running',
              collect: async () => ({ diffs: [], evidence: [] }),
              destroy: async () => {},
            },
            agent: {
              createClient: async () => ({}),
              createSession: async () => 'entry',
              promptAgentJson: async () => ({
                text: 'Private report text',
                evidenceReview: {
                  sessionId: 'entry',
                  turnId: 'one',
                  items: [
                    {
                      id: 'leak-check',
                      classification: 'defect',
                      observation: 'Observed behavior',
                      basis: `Verified cause without secret ${copilotSecret}`,
                      causality: { status: 'pending' },
                      references: [
                        {
                          kind: 'source',
                          repoKey: 'test',
                          baseSha: env.GITHUB_SHA,
                          file: 'fixture-source.cjs',
                          sha256: createHash('sha256')
                            .update('module.exports = (value) => value;\n')
                            .digest('hex'),
                        },
                      ],
                    },
                  ],
                },
              }),
              collectDiagnostics: async () => ({
                supported: true,
                complete: true,
                transferred: true,
              }),
            },
          },
        });
      },
    },
  });

  assert.equal(repositoryReads, 2);
  assert.equal(investigateResult.skipped, false);
  assert.equal(investigateResult.status, 'success');
  assert.ok(investigateResult['publish-payload-path']);

  const stored = JSON.parse(
    await readFile(investigateResult['publish-payload-path'], 'utf8'),
  );
  assert.ok(!stored.comment.includes(copilotSecret));
  assert.match(stored.comment, /REDACTED/);

  const publishEnv = {
    ...env,
    INPUT_MODE: 'publish',
    INPUT_AGENT: '',
    INPUT_SANDBOX_IMAGE: '',
    INPUT_PUBLISH_PAYLOAD: investigateResult['publish-payload-path'],
  };
  const outputs = {},
    summaries = [];
  const publishDeps = {
    outputs,
    summaries,
    github: publishingGithub(event, replies, () => ++claims === 1),
    core: {
      createAnalyzer: () => assert.fail('publish mode must not run Core'),
    },
  };

  const firstPublish = await main(publishEnv, publishDeps);
  assert.deepEqual(outputs, firstPublish);
  assert.deepEqual(summaries, replies);
  assert.equal(firstPublish.skipped, false);
  assert.equal(firstPublish['run-id'], investigateResult['run-id']);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /Verified cause without secret/);
  assert.ok(!replies[0].includes(copilotSecret));

  const duplicatePublish = await main(publishEnv, publishDeps);
  assert.equal(duplicatePublish.skipped, true);
  assert.equal(summaries.length, 1);
  assert.equal(outputs.status, 'skipped');
  assert.equal(replies.length, 1);
});

test('enforces mode, copilot-token scope, and publish-payload integrity checks', async (t) => {
  const { env } = await actionFixture(t);
  const deps = {};

  await assert.rejects(
    main({ ...env, INPUT_MODE: 'invalid' }, deps),
    /Set mode/,
  );
  await assert.rejects(
    main(
      {
        ...env,
        INPUT_MODE: 'full',
        INPUT_AGENT: 'copilot',
        INPUT_COPILOT_TOKEN: 'ghs_must_reject',
      },
      deps,
    ),
    /mode=investigate/,
  );
  await assert.rejects(
    main(
      {
        ...env,
        INPUT_MODE: 'investigate',
        INPUT_AGENT: 'codex',
        INPUT_COPILOT_TOKEN: 'ghs_must_reject',
      },
      deps,
    ),
    /agent=copilot/,
  );
  await assert.rejects(
    main(
      {
        ...env,
        INPUT_MODE: 'investigate',
        INPUT_AGENT: 'copilot',
        INPUT_COPILOT_TOKEN: 'bad\ntoken',
      },
      deps,
    ),
    /Invalid copilot-token/,
  );
  await assert.rejects(
    main({ ...env, INPUT_MODE: 'publish', INPUT_PUBLISH_PAYLOAD: '' }, deps),
    /publish-payload/,
  );
  await assert.rejects(
    main(
      {
        ...env,
        INPUT_MODE: 'full',
        INPUT_PUBLISH_PAYLOAD: path.join(env.RUNNER_TEMP, 'payload.json'),
      },
      deps,
    ),
    /only supported with mode=publish/,
  );

  const { validFile, binding } = await publishFixture(env);
  for (const patch of [
    { repo: 'other/repo' },
    { issueNumber: 2 },
    { commentId: 104 },
    { baseSha: 'b'.repeat(40) },
    { runId: '999' },
    { runAttempt: '2' },
  ]) {
    await assert.rejects(
      readPublishPayload(validFile, env.RUNNER_TEMP, { ...binding, ...patch }),
      /mismatch/,
    );
  }

  const tampered = JSON.parse(await readFile(validFile, 'utf8'));
  tampered.comment = 'Tampered comment';
  const tamperedFile = path.join(env.RUNNER_TEMP, 'tampered.json');
  await writeFile(tamperedFile, JSON.stringify(tampered));
  await assert.rejects(
    readPublishPayload(tamperedFile, env.RUNNER_TEMP, binding),
    /digest/,
  );

  const outsideDir = await mkdtemp(path.join(tmpdir(), 'bug-rca-outside-'));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const outsideFile = path.join(outsideDir, 'outside.json');
  await writeFile(outsideFile, await readFile(validFile, 'utf8'));
  await assert.rejects(
    readPublishPayload(outsideFile, env.RUNNER_TEMP, binding),
    /RUNNER_TEMP/,
  );
});

async function publishFixture(env) {
  const validFile = await writePublishPayload(env.RUNNER_TEMP, {
    repo: env.GITHUB_REPOSITORY,
    issueNumber: 1,
    commentId: 103,
    baseSha: env.GITHUB_SHA,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    analysisId: '12345678-1234-4123-8123-123456789abc',
    status: 'success',
    stopReason: '',
    comment: '## Bug RCA\n\nVerified reply',
  });
  const binding = {
    repo: env.GITHUB_REPOSITORY,
    issueNumber: 1,
    commentId: 103,
    baseSha: env.GITHUB_SHA,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
  };
  return { validFile, binding };
}

test('linux-only rejects linked payloads and directories', async (t) => {
  const { env } = await actionFixture(t);
  const { validFile, binding } = await publishFixture(env);
  const outsideDir = await mkdtemp(path.join(tmpdir(), 'bug-rca-outside-'));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  await writeFile(path.join(outsideDir, 'outside.json'), await readFile(validFile));
  const linkDir = path.join(env.RUNNER_TEMP, 'linked-dir');
  await symlink(outsideDir, linkDir, 'dir');
  await assert.rejects(
    readPublishPayload(
      path.join(linkDir, 'outside.json'),
      env.RUNNER_TEMP,
      binding,
    ),
    /RUNNER_TEMP/,
  );

  const linkFile = path.join(env.RUNNER_TEMP, 'link.json');
  await symlink(validFile, linkFile);
  await assert.rejects(
    readPublishPayload(linkFile, env.RUNNER_TEMP, binding),
    /regular non-symlink/,
  );
});
