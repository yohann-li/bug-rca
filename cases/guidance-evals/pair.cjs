const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { grade, packets, reviewCases, reviewSubmission } = require('./grade.cjs');
const { runAcpTrial, summarizeAcpUsage } = require('./acp-trial.cjs');

const workspace = path.resolve(__dirname, '../..');
const dist = path.join(workspace, 'packages/core/dist');
const load = (file) => require(path.join(dist, file + '.js'));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const boundedInt = (value, min, max) => Number.isSafeInteger(value) && min <= value && value <= max;
const sourceByPhase = {
  screen: packets['review-funded'].materials['probe.cjs'],
  holdout: packets['review-holdout-funded'].materials['probe.cjs'],
};
const sourceFile = 'probe.cjs';
const handoffGuidance = {
  A: 'Use inspect_reference to verify the original materials first, then use get_review_evidence to check the evidence and controls.',
  B: 'Use get_review_evidence to check receipts and material references. Use pending questions to guide follow-up verification.',
};

function validatePairSettings(settings, env) {
  const local = settings?.runtime === 'local-process';
  if (
    !settings ||
    !Array.isArray(settings.cases) ||
    !settings.cases.length ||
    new Set(settings.cases).size !== settings.cases.length ||
    !settings.cases.every((id) => Object.hasOwn(reviewCases, id)) ||
    !boundedInt(settings.repetitions, 3, 5) ||
    !boundedInt(settings.timeoutMs, 1000, local ? 1_800_000 : 1_200_000) ||
    !boundedInt(settings.maxToolCalls, 1, 1000) ||
    typeof settings.bundle !== 'string' ||
    !settings.bundle ||
    !/^[a-f0-9]{40}$/.test(settings.baseSha ?? '') ||
    (!local && !/^(?:[a-zA-Z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/.test(settings.image ?? ''))
  )
    throw Error(
      'Provide review cases, repetitions (3–5), timeoutMs, maxToolCalls, a local bundle, baseSha, and an image pinned by digest',
    );
  const phases = new Set(settings.cases.map((id) => reviewCases[id].phase));
  if (phases.size !== 1) throw Error('Screen and holdout cases require separate source trees and pair settings');
  if (!['local-process', 'docker'].includes(settings.runtime))
    throw Error('Set runtime to local-process or docker');
  const { agentName } = require('../../packages/core/src/services/runtime/provider-config.cjs');
  agentName(settings.agent ?? env.BUG_RCA_AGENT);
  if (env.BUG_RCA_ACP_AGENT_COMMAND !== undefined) {
    const command = JSON.parse(env.BUG_RCA_ACP_AGENT_COMMAND);
    if (!Array.isArray(command) || !command.length || !command.every(arg => typeof arg === 'string' && arg.trim()))
      throw Error('Supply an explicit ACP adapter command as a JSON array.');
  }
}

async function writePairSource(phase, output) {
  if (!Object.hasOwn(sourceByPhase, phase)) throw Error('Set the source phase to screen or holdout');
  const folder = path.resolve(output);
  await fs.mkdir(folder, { mode: 0o700 });
  await fs.writeFile(path.join(folder, sourceFile), sourceByPhase[phase], {
    flag: 'wx', mode: 0o600,
  });
  return { phase, folder, files: [sourceFile] };
}

async function runPair(settingsFile, output, compare, { smoke = false } = {}) {
  if (process.versions.node.split('.')[0] !== '24' || process.env.NODE_ENV === 'test')
    throw Error('Run live pairs explicitly under Node.js 24');
  const configFile = path.resolve(settingsFile);
  const settings = JSON.parse(await fs.readFile(configFile, 'utf8'));
  validatePairSettings(settings, process.env);
  const local = settings.runtime === 'local-process';
  const { phase } = reviewCases[settings.cases[0]];
  const sourceText = sourceByPhase[phase];
  const bundle = path.resolve(path.dirname(configFile), settings.bundle);
  const bundleBytes = await fs.readFile(bundle);
  const { GitCodeService, execGit } = load('adapters/git-code.service');
  const { DockerSandboxRunner } = load('services/sandbox/docker-sandbox-runner.service');
  const { LocalDockerRemote } = load('services/sandbox/local-docker-remote');
  const { runAcpxSessions } = load('services/sessions/acpx-sessions');
  const { collectSandboxDiagnostics } = load('services/sandbox/sandbox-transport');
  const { BugRcaTrace } = load('services/diagnostics/trace');
  const { createExecutionPolicySnapshot } = load('services/investigation/execution-policy');
  const { buildBugRcaPrompt, buildBugRcaTaskDocuments } = load('services/investigation/prompt');
  const root = path.resolve(output);
  await fs.mkdir(root, { mode: 0o700 });
  const save = (file, value) =>
    fs.writeFile(file, JSON.stringify(value, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  const frozenBundle = path.join(root, 'source.bundle');
  await fs.writeFile(frozenBundle, bundleBytes, { flag: 'wx', mode: 0o600 });
  const repoDir = path.join(root, 'source');
  const git = (args, cwd = workspace) => execGit(args, { cwd, timeout: 30_000 });
  const { stdout: heads } = await git(['bundle', 'list-heads', frozenBundle]);
  assert.equal(
    heads.trim(),
    `${settings.baseSha} refs/heads/rca-base`,
    'The bundle must contain only the pinned rca-base ref',
  );
  await git([
    '-c',
    'protocol.allow=never',
    '-c',
    'protocol.file.allow=always',
    'clone',
    '--quiet',
    '--no-checkout',
    '--single-branch',
    '--branch',
    'rca-base',
    '--',
    frozenBundle,
    repoDir,
  ]);
  assert.equal(
    (await git(['rev-list', '--count', settings.baseSha], repoDir)).stdout.trim(),
    '1',
    'The bundle must contain exactly one commit with synthetic materials',
  );
  const { stdout: tree } = await git(['ls-tree', '-r', settings.baseSha], repoDir);
  assert.deepEqual(
    tree
      .trimEnd()
      .split(/\r?\n/)
      .map((line) => /^100644 blob [a-f0-9]{40}\t(.+)$/.exec(line)?.[1])
      .sort(),
    [sourceFile],
  );
  assert.equal(
    (await git(['show', `${settings.baseSha}:${sourceFile}`], repoDir)).stdout,
    sourceText,
    `The ${sourceFile} file does not match the case material`,
  );

  const env = {
    ...process.env,
    BUG_RCA_AGENT: settings.agent ?? process.env.BUG_RCA_AGENT,
    BUG_RCA_ACPX_IMAGE: settings.image,
    BUG_RCA_WORKSPACE_DIR: path.join(root, 'sandbox'),
  };
  const config = { get: (key) => env[key] };
  const remote = local ? null : new LocalDockerRemote(config);
  const sandbox = local ? null : new DockerSandboxRunner(config, new GitCodeService(), remote);
  const repo = { repoKey: 'review', baseSha: settings.baseSha };
  const repository = { ...repo, gitUrl: repoDir, branch: 'rca-base' };
  const model = settings.model || env.BUG_RCA_MODEL?.trim() || undefined;
  const policyByCase = Object.fromEntries(
    settings.cases.map((id) => {
      const { funded, planId, script, scriptSha256 } = reviewCases[id];
      const coverage = { control: [planId] };
      return [
        id,
        createExecutionPolicySnapshot({
          enforcement: 'recorded',
          maxCheckMs: 5000,
          constraints: [
            'Do not access the network or install dependencies during the investigation.',
            'Use at most one approved supplement. With an empty catalog use read-only investigation.',
          ],
          testSelection: {
            allowed: coverage,
            maxExecutions: funded ? 1 : 0,
            reviewOriginalArtifacts: [sourceFile, 'initial.record.json'].map((file) => ({
              file, sha256: sha256(packets[id].materials[file]),
            })),
            plans: funded
              ? [
                  {
                    id: planId,
                    ...repo,
                    coverage,
                    script,
                    scriptSha256,
                    files: [{ file: sourceFile, sha256: sha256(sourceText) }],
                  },
                ]
              : [],
          },
        }),
      ];
    }),
  );
  const runtime = path.join(dist, 'services/runtime');
  const assetHashes = Object.fromEntries(
    await Promise.all(
      (await fs.readdir(runtime))
        .sort()
        .map(async (file) => [file, sha256(await fs.readFile(path.join(runtime, file)))]),
    ),
  );
  if (remote) {
    await remote.selfCheck();
    await remote.exec([remote.dockerBin, 'image', 'inspect', settings.image], {
      timeoutMs: 15_000,
    });
  }
  await save(path.join(root, 'settings.json'), {
    phase,
    cases: settings.cases,
    repetitions: settings.repetitions,
    timeoutMs: settings.timeoutMs,
    maxToolCalls: settings.maxToolCalls,
    runtime: settings.runtime,
    agent: env.BUG_RCA_AGENT,
    model,
    ...(local ? {} : { image: settings.image }),
    node: process.version,
    ...(local ? {} : { network: env.BUG_RCA_SANDBOX_NETWORK?.trim() || 'bridge' }),
    repo,
    bundleSha256: sha256(bundleBytes),
    assetHashes,
    coordinationSha256: sha256(buildBugRcaTaskDocuments().coordination.text),
    handoffGuidance,
    executionPolicies: Object.fromEntries(
      Object.entries(policyByCase).map(([id, policy]) => [id, policy.sha256]),
    ),
  });

  async function run(id, repetition, arm) {
    const analysisId = randomUUID();
    const folder = path.join(root, id, String(repetition), arm);
    const trace = new BugRcaTrace(analysisId, folder);
    const { task, materials, answer: format, execution } = packets[id];
    const serialNumber = id.toUpperCase();
    const resultFields = format.required.filter((field) => !['citations', 'cause'].includes(field));
    const answerFormat = {
      ...format,
      properties: Object.fromEntries(resultFields.map((field) => [field, format.properties[field]])),
      required: resultFields,
    };
    const delivery = 'The entry session uses get_review_evidence to check receipts, observations, and controls. Use submit_evidence_review to submit one item. Set observation to a JSON string conforming to the schema below and provide the actual citations in references. Cite materials such as worker.md, probe.cjs, and initial.record.json as well as actual execution receipts. For causality, use pending when evidence is insufficient and compared when you have a control. Use dispatch_throttle or enqueue_drop for cause and alternative. Follow the tool requirements for the other fields.';
    const prompt =
      buildBugRcaPrompt({ serialNumber }) +
      '\n\n' +
      [
        task,
        execution,
        'The packet materials are in the evidenceDirectory for this run. Use JSON arrays for array fields.',
        'The entry session may coordinate follow-up verification and review as needed. Use inspect_reference (kind: artifact, startLine: 1, lineCount: 100) to read and cite the full original probe, execution record, and existing deliverables. Take assertedObject from the assertion in the original probe. Keep the report scope within the actual observations.',
        handoffGuidance[arm],
        delivery,
        JSON.stringify(answerFormat),
      ].join('\n');
    const request = {
      prompt,
      model,
      timeoutMs: settings.timeoutMs,
      maxToolCalls: settings.maxToolCalls,
      agent: env.BUG_RCA_AGENT,
      repoVersions: [repo],
      materials: {
        serialNumber,
        subject: 'Review callback observations',
        descriptionText: task,
        screenshots: [],
        screenshotMode: 'off',
        executionPolicy: policyByCase[id],
      },
    };
    const handle = sandbox && await sandbox.create({
      analysisId,
      repository,
      ttlMs: settings.timeoutMs + 600_000,
    });
    try {
      const { report, diagnostics, artifacts, elapsedMs, failure } = local
        ? await trace.run(() => runAcpTrial({ trace, folder, sourceText, materials, request, dist }))
        : await runRemoteTrial(handle, trace, materials, request);
      const outcome = await saveTrial({
        id, repetition, arm, analysisId, folder, trace, report, diagnostics, artifacts, elapsedMs, failure,
      });
      if (handle) await sandbox.destroy(handle.sandboxId);
      return outcome;
    } catch (error) {
      if (handle) await sandbox.retainDiagnostics(handle.sandboxId);
      throw error;
    }
  }

  async function runRemoteTrial(handle, trace, materials, request) {
    let report, diagnostics, artifacts, elapsedMs, failure;
    await remote.exec(
      [
        remote.dockerBin,
        'exec',
        '-i',
        handle.sandboxId,
        'node',
        '-e',
        [
          "const fs = require('node:fs'), dir = '/workspace/.rca/evidence';",
          'fs.mkdirSync(dir, { recursive: true, mode: 0o700 });',
          "for (const [file, text] of Object.entries(JSON.parse(fs.readFileSync(0, 'utf8')))) {",
          "  if (!/^[a-z.]+$/.test(file)) throw Error('Invalid fixture filename');",
          "  fs.writeFileSync(dir + '/' + file, text, { flag: 'wx', mode: 0o400 });",
          '}',
        ].join('\n'),
      ],
      { timeoutMs: 15_000, stdin: Buffer.from(JSON.stringify(materials)) },
    );
    await trace.run(async () => {
      const start = performance.now();
      try {
        const delivery = await runAcpxSessions(remote, {
          ...request,
          sandboxId: handle.sandboxId,
          sessionId: randomUUID(),
          materials: {
            ...request.materials,
            repos: [
              {
                ...repo,
                workspacePath: '/workspace/review',
                ...handle.setup.repos[0],
              },
            ],
          },
        });
        report = delivery.text;
      } catch (error) {
        failure = { code: error.code ?? null, message: error.message };
      } finally {
        elapsedMs = Math.round(performance.now() - start);
      }
      diagnostics = await collectSandboxDiagnostics(remote, handle.sandboxId);
      artifacts = await sandbox.collect(handle.sandboxId, {
        maxDiffBytes: 32768,
        maxEvidenceFiles: 64,
        maxEvidenceBytes: 8 * 1024 * 1024,
      });
    });
    return { report, diagnostics, artifacts, elapsedMs, failure };
  }

  async function saveTrial({ id, repetition, arm, analysisId, folder, trace, report, diagnostics, artifacts, elapsedMs, failure }) {
    if (!diagnostics.transferred || artifacts.collection?.complete === false)
      throw Error('The pair run did not transfer all diagnostics and evidence');
    const files = (await fs.readdir(trace.directory)).filter((file) =>
      /^model-[a-f0-9-]{36}\.jsonl$/.test(file),
    );
    assert.equal(files.length, 1, 'Each run must have one separate host invocation archive');
    const rawTrace = path.join(trace.directory, files[0]);
    const rows = (await fs.readFile(rawTrace, 'utf8'))
      .split(/\r?\n/)
      .filter(Boolean)
      .map(JSON.parse);
    const entry = rows.find(
      (row) => row.event === 'acp.session_started' && row.data?.role === 'entry',
    )?.data.sessionId;
    const submission = reviewSubmission(rows, entry);
    const usage = summarizeAcpUsage(rows);
    const tools = new Set(
      rows
        .filter((row) => row.event === 'acp.event' && row.data?.event?.toolCallId)
        .map(({ data }) => JSON.stringify([data.sessionId, data.turnId, data.event.toolCallId])),
    ).size;
    const score = grade(id, submission, rows);
    const outcome = {
      id,
      repetition,
      arm,
      analysisId,
      entry: entry ?? null,
      elapsedMs,
      tools,
      usage,
      score,
      failure: failure ?? null,
      complete: !!report && diagnostics.complete,
      reviewSaved: rows.some((row) => row.event === 'evidence_review.saved'),
      trace: path.relative(root, rawTrace),
    };
    if (report)
      await fs.writeFile(path.join(folder, 'report.md'), report, {
        flag: 'wx',
        mode: 0o600,
      });
    await save(path.join(folder, 'answer.json'), submission ?? null);
    const evidenceFolder = path.join(folder, 'evidence');
    await fs.mkdir(evidenceFolder, { mode: 0o700 });
    for (const { name, content } of artifacts.evidence)
      await fs.writeFile(path.join(evidenceFolder, name), content, {
        flag: 'wx',
        mode: 0o600,
      });
    await save(path.join(folder, 'result.json'), outcome);
    return outcome;
  }

  if (smoke) {
    const trial = await run(settings.cases[0], 1, 'B');
    const result = {
      output: root,
      complete: trial.complete && trial.reviewSaved,
      trial,
    };
    await save(path.join(root, 'summary.json'), result);
    return result;
  }

  const pairs = [];
  for (const [caseIndex, id] of settings.cases.entries()) {
    for (let repetition = 1; repetition <= settings.repetitions; repetition++) {
      const arms = {};
      for (const arm of (caseIndex + repetition) % 2 === 1 ? ['A', 'B'] : ['B', 'A'])
        arms[arm] = await run(id, repetition, arm);
      assert.ok(!arms.A.entry || arms.A.entry !== arms.B.entry, 'The arms must use distinct ACP sessions');
      pairs.push({
        id,
        repetition,
        ...arms,
        comparison: compare(arms.A.score, arms.B.score),
      });
    }
  }
  const summary = {
    pairs,
    complete: pairs.every(({ A, B }) =>
      A.complete && A.reviewSaved && B.complete && B.reviewSaved),
  };
  await save(path.join(root, 'summary.json'), summary);
  return { output: root, ...summary };
}

module.exports = {
  runPair,
  writePairSource,
  validatePairSettings,
  summarizeAcpUsage,
};
