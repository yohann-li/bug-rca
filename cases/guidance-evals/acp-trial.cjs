const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

function summarizeAcpUsage(rows) {
  const byTurn = new Map();
  for (const { event, data } of rows) {
    if (event !== 'acp.event' || data?.event?.tag !== 'usage_update' ||
        (!Number.isSafeInteger(data.event.used) && !data.event.breakdown)) continue;
    byTurn.set(JSON.stringify([data.sessionId, data.turnId]), data.event.breakdown ?? {});
  }
  const totals = Object.fromEntries(Object.entries({
    input: 'inputTokens',
    output: 'outputTokens',
    cacheReadInput: 'cachedReadTokens',
    cacheWriteInput: 'cachedWriteTokens',
  }).map(([field, key]) => {
    const values = [...byTurn.values()].map((item) => item[key]).filter(Number.isSafeInteger);
    return [field, values.length
      ? { tokens: values.reduce((sum, value) => sum + value, 0), turns: values.length }
      : null];
  }));
  return { requests: null, turnsWithUsage: byTurn.size, ...totals };
}

async function runAcpTrial({ trace, folder, sourceText, materials, request, dist }) {
  const { AcpxReplay } = require(path.join(dist, 'services/sessions/acpx-replay.js'));
  const workspace = path.join(folder, 'workspace');
  const evidence = path.join(workspace, '.rca', 'evidence');
  const source = path.join(workspace, 'review');
  for (const target of [evidence, source])
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(source, 'probe.cjs'), sourceText, { flag: 'wx', mode: 0o400 });
  for (const [file, text] of Object.entries(materials)) {
    if (!/^[a-z.]+$/.test(file)) throw Error('Invalid fixture filename');
    fs.writeFileSync(path.join(evidence, file), text, { flag: 'wx', mode: 0o400 });
  }
  return runLocalAcp({
    trace, workspace, dist,
    replay: { Publisher: AcpxReplay, root: path.join(folder, 'replay') },
    request: {
      ...request,
      materials: { ...request.materials, repos: request.repoVersions.map((repo) => ({ ...repo, workspacePath: source })) },
    },
  });
}

async function runLocalAcp({ trace, workspace, request, dist, replay }) {
  const { runAcpxSessions } = require(path.join(dist, 'services/runtime/acpx-sessions.cjs'));
  const { buildBugRcaTaskDocuments } = require(path.join(dist, 'services/investigation/prompt.js'));
  const { execGit } = require(path.join(dist, 'adapters/git-code.service.js'));
  const { startProviderDiagnostics } = require(path.join(dist, 'services/runtime/provider-diagnostics.cjs'));
  const { agentEnvironment } = require(path.join(dist, 'services/runtime/provider-config.cjs'));
  const processTree = require(path.join(dist, 'services/runtime/sandbox-process-tree.cjs'));
  const invocationId = randomUUID();
  const directory = path.join(workspace, '.rca', 'runtime', invocationId);
  const evidence = path.join(workspace, '.rca', 'evidence');
  for (const target of [directory, evidence, trace.directory])
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  await execGit(['init', '--quiet'], { cwd: workspace, timeout: 15_000 });
  const runtimeEnv = {
    ...agentEnvironment(request.agent, request.adapterCommand ?? process.env.BUG_RCA_ACP_AGENT_COMMAND),
    ...(request.localProject ? { BUG_RCA_LOCAL_PROJECT: '1' } : {}),
  };
  const diagnostics = await startProviderDiagnostics(trace.directory, {
    journalFile: 'model-' + invocationId + '.jsonl',
  });
  const { executionPolicy, projectProfiles = [], ...input } = request.materials;
  const start = performance.now();
  const capture = replay && new replay.Publisher(trace.analysisId, invocationId);
  const cancel = () => fs.writeFileSync(directory + '.cancel', '');
  request.signal?.addEventListener('abort', cancel, { once: true });
  if (request.signal?.aborted) cancel();
  let code;
  try {
    code = await runAcpxSessions(directory, {
      task: {
        mode: 'analysis',
        ...(capture && { captureReplay: true }),
        analysisId: trace.analysisId,
        invocationId,
        archiveScope: { analysisId: trace.analysisId, traceId: trace.traceId },
        prompt: request.prompt,
        model: request.model,
        deadline: Date.now() + request.timeoutMs,
        maxToolCalls: request.maxToolCalls,
        repoVersions: request.repoVersions,
        projectProfiles,
        executionPolicy,
        materials: input,
        sourceEvidence: request.sourceEvidence,
        taskDocuments: buildBugRcaTaskDocuments(),
      },
    }, { record: diagnostics.record, addSecret: diagnostics.addSecret }, {
      acpx: await import('acpx/runtime'),
      workspace,
      processTree,
      env: runtimeEnv,
    });
  } finally {
    request.signal?.removeEventListener('abort', cancel);
    diagnostics.stop();
  }
  const events = fs.readFileSync(path.join(directory, 'events.jsonl'), 'utf8')
    .trimEnd().split('\n').map(JSON.parse);
  const result = events.at(-1);
  const report = code === 0 && result.type === 'sessions.result' ? result.report : undefined;
  if (capture) {
    for (const event of events)
      if (event.type === 'sessions.replay') capture.observe(event.replay);
    const status = code === 0 ? 'completed' : result.reason === 'global_timeout' ? 'timed_out' : 'failed';
    const replayDirectory = await capture.publish(replay.root, status, request.signal?.aborted);
    trace.event('replay.saved', { runId: path.basename(replayDirectory) });
  }
  let totalBytes = 0;
  const files = fs.readdirSync(evidence, { withFileTypes: true }).filter((file) => file.isFile());
  if (files.length > 64) throw Error('ACP trial evidence exceeded the file limit');
  const evidenceFiles = files.map(({ name }) => {
    const file = path.join(evidence, name);
    totalBytes += fs.lstatSync(file).size;
    if (totalBytes > 8 * 1024 * 1024) throw Error('ACP trial evidence exceeded the byte limit');
    return { name, content: fs.readFileSync(file) };
  });
  return {
    report,
    evidenceReview: result.evidenceReview,
    diagnostics: { complete: !!report && diagnostics.status().complete, transferred: true },
    artifacts: { evidence: evidenceFiles },
    elapsedMs: Math.round(performance.now() - start),
    failure: report ? null : { code: result.reason, message: result.reason },
  };
}

function createTrialRuntime({dist,workspace,repository,archiveRoot,model,agent,isCommandPlan,adapterCommand}) {
  const { currentBugRcaTrace } = require(
    path.join(dist, "services/diagnostics/trace.js"),
  );
  const { AcpxReplay } = require(
    path.join(dist, "services/sessions/acpx-replay.js"),
  );
  let trial;
  const runtime = {
    sandbox: {
      async create({ analysisId }) {
        return {
          sandboxId: `local-acp-${analysisId}`,
          workspaceDir: workspace,
          setup: {
            repos: [
              {
                repoKey: repository.repoKey,
                headSha: repository.baseSha,
                install: "skipped",
                devServerUrl: null,
              },
            ],
          },
        };
      },
      async status() {
        return "running";
      },
      async collect() {
        return {
          diffs: [],
          evidence: (trial?.artifacts.evidence ?? []).map(
            ({ name, content }) => ({
              name,
              bytes: content.length,
              content,
              mime: name.endsWith(".json") ? "application/json" : "text/plain",
            }),
          ),
        };
      },
      async destroy() {},
    },
    agent: {
      async createClient() {
        return {};
      },
      async createSession() {
        return "local-acp";
      },
      async promptAgentJson(
        _client,
        _session,
        prompt,
        _context,
        _tools,
        request,
      ) {
        trial = await runLocalAcp({
          workspace,
          dist,
          trace: currentBugRcaTrace(),
          replay: {
            Publisher: AcpxReplay,
            root: path.join(archiveRoot, "replay"),
          },
          request: {
            ...request.target,
            timeoutMs: request.target.timeoutMs - 10_000,
            prompt,
            model,
            agent,
            localProject: isCommandPlan,
            adapterCommand,
            materials: request.materials,
            sourceEvidence: request.sourceEvidence,
          },
        });
        if (!trial.report)
          throw Error(
            trial.failure?.code ?? "Local ACP agent did not deliver a report",
          );
        return { text: trial.report, evidenceReview: trial.evidenceReview };
      },
      async collectDiagnostics() {
        return { supported: true, ...trial?.diagnostics };
      },
    },
  };
  return {runtime, failure: () => trial?.failure ?? null};
}

module.exports = { createTrialRuntime, runAcpTrial, runLocalAcp, summarizeAcpUsage };
