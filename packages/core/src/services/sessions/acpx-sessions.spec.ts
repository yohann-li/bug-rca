import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { createAnalyzer } from '../../index';
import { BugRcaTrace } from '../diagnostics/trace';
import * as transport from '../sandbox/sandbox-transport';
import { LocalProcessInvoker } from '../../../test/local-invoker';
import { BugRcaAcpxService } from '../investigation/acpx-agent.service';
import { createExecutionPolicySnapshot } from '../investigation/execution-policy';
import { loadProjectProfile } from '../investigation/project-profile';
import { buildBugRcaTaskDocuments } from '../investigation/prompt';
import { validateAcpxSessionManifest } from './acpx-manifest';
import { runAcpxSessions as runHostAcpxSessions } from './acpx-sessions';

const { runAcpxSessions } = createRequire(__filename)(
  '../runtime/acpx-sessions.cjs',
) as {
  runAcpxSessions: (
    dir: string,
    request: object,
    diagnostic: object,
    deps: object,
  ) => Promise<number>;
};
const {
  grade,
  packets,
  reviewCases,
  reviewFiles,
  reviewPlan,
  reviewSubmission,
} = createRequire(__filename)(
  '../../../../../cases/guidance-evals/grade.cjs',
) as {
  grade: (
    id: string,
    answer: unknown,
    trace: Row[],
  ) => { passed: boolean; checks: Record<string, boolean | null> };
  packets: Record<string, { materials: Record<string, string> }>;
  reviewCases: Record<
    string,
    { funded: boolean; planId: string; script: string }
  >;
  reviewFiles: Record<string, string>;
  reviewPlan: string;
  reviewSubmission: (trace: Row[]) => Row | undefined;
};
const adapter = [
  process.execPath,
  path.resolve(__dirname, '../../../test/fixtures/acpx-agent.cjs'),
];
const sha = (content: string | Buffer) =>
  createHash('sha256').update(content).digest('hex');
type Row = Record<string, unknown>;
type Acpx = typeof import('acpx/runtime');
type HistoryDiagnostic = {
  record: (row: Row) => void;
  addSecret: (secret: string) => void;
  stop: () => void;
};

jest.setTimeout(75_000);

describe('RCA sessions with real acpx/runtime and a local ACP child', () => {
  let root: string;
  let workspace: string;
  let dir: string;
  let invocationId: string;
  let evidence: string;
  let records: Row[];
  let reapOwned: jest.Mock;
  function nextInvocation(id = randomUUID()) {
    invocationId = id;
    dir = path.join(root, invocationId);
    evidence = path.join(workspace, '.rca', 'evidence');
    fs.mkdirSync(dir);
    fs.mkdirSync(evidence, { recursive: true });
    records = [];
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-acpx-'));
    workspace = path.join(root, 'workspace');
    nextInvocation();
    reapOwned = jest.fn();
  });
  afterEach(() => {
    fs.rmSync(dir + '.cancel', { force: true });
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 50,
    });
  });

  const policy = {
    enforcement: 'recorded',
    maxCheckMs: 3000,
  };
  const repo = { repoKey: 'fixture', baseSha: 'a'.repeat(40) };
  function scopedOptions(
    script = 'console.log("approved test evidence");',
    planId: string | null = 'approved',
    files = { 'input.txt': 'fixture input' } as Record<string, string>,
    originalArtifacts?: Record<string, string>,
  ) {
    const source = path.join(workspace, repo.repoKey);
    fs.mkdirSync(source);
    for (const [file, text] of Object.entries(files))
      fs.writeFileSync(path.join(source, file), text);
    const executionPolicy = createExecutionPolicySnapshot({
      ...policy,
      testSelection: {
        allowed: { check: ['fixed'] },
        ...(originalArtifacts && {
          maxExecutions: planId ? 1 : 0,
          reviewOriginalArtifacts: ['probe.cjs', 'initial.record.json'].map(
            (file) => ({
              file,
              sha256: sha(originalArtifacts[file]),
            }),
          ),
        }),
        plans: planId
          ? [
              {
                id: planId,
                ...repo,
                coverage: { check: ['fixed'] },
                script,
                scriptSha256: sha(script),
                files: Object.entries(files).map(([file, text]) => ({
                  file,
                  sha256: sha(text),
                })),
              },
            ]
          : [],
      },
    });
    const root = path.join(workspace, 'profiles');
    const folder = path.join(root, repo.repoKey);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'AGENTS.md'), 'Instructions');
    fs.writeFileSync(
      path.join(folder, 'profile.json'),
      JSON.stringify({
        schemaVersion: 1,
        repoKey: repo.repoKey,
        version: 'one',
        reviewedAt: '2026-01-01T00:00:00Z',
        commits: [repo.baseSha],
        sources: ['fixture'],
        files: [{ path: 'AGENTS.md', sha256: sha('Instructions') }],
      }),
    );
    return {
      executionPolicy,
      projectProfiles: [loadProjectProfile(root, repo.repoKey, repo.baseSha)],
    };
  }

  async function execute(
    prompt: string,
    taskOptions: Row = {},
    envOptions: Row = {},
    {
      useDefaultAdapter = false,
      history,
    }: {
      useDefaultAdapter?: boolean;
      history?: { acpx: Partial<Acpx>; diagnostic: HistoryDiagnostic };
    } = {},
  ) {
    const acpx = await import('acpx/runtime');
    const screenshot = prompt.startsWith('screenshot');
    const scope = (taskOptions.archiveScope ?? {
      analysisId: randomUUID(),
      traceId: 'a'.repeat(32),
    }) as { analysisId: string; traceId: string };
    const code = await runAcpxSessions(
      dir,
      {
        invocation: invocationId,
        mode: screenshot ? 'acpx-screenshot' : 'acpx-sessions',
        task: {
          mode: screenshot ? 'screenshot' : 'analysis',
          invocationId,
          analysisId: scope.analysisId,
          archiveScope: scope,
          deadline: Date.now() + 35_000,
          prompt,
          maxToolCalls: 100,
          repoVersions: [repo],
          projectProfiles: [],
          executionPolicy: createExecutionPolicySnapshot(policy),
          attachments: [{ mediaType: 'image/png', data: 'aW1hZ2U=' }],
          model: 'fixture-model',
          ...taskOptions,
        },
      },
      {
        record: (row: Row) => {
          records.push(row);
          history?.diagnostic.record(row);
          if (
            (prompt === 'analysis cancelled' &&
              row.event === 'acp.turn_started') ||
            (['analysis hang', 'analysis history cancel'].includes(prompt) &&
              row.event === 'acp.event' &&
              [
                'entry waiting for cancellation',
                'synthetic history checkpoint',
              ].includes((row.data as { event: { text: string } }).event.text))
          )
            fs.writeFileSync(dir + '.cancel', '');
        },
        addSecret: history?.diagnostic.addSecret,
      },
      {
        acpx: useDefaultAdapter
          ? {
              ...acpx,
              createAgentRegistry: () =>
                acpx.createAgentRegistry({
                  overrides: { 'fixture-agent': adapter },
                }),
            }
          : { ...acpx, ...history?.acpx },
        adapter: useDefaultAdapter
          ? undefined
          : taskOptions.captureReplay
            ? [...adapter, '--history']
            : adapter,
        env: {
          BUG_RCA_AGENT: 'fixture-agent',
          BUG_RCA_TEST_WORKSPACE: workspace,
          ...envOptions,
        },
        processTree: { freezeOwned: () => [], reapOwned },
      },
    );
    const events = fs
      .readFileSync(path.join(dir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Row);
    expect(records[0]).toEqual({
      event: 'archive.scope',
      data: { ...scope, invocationId },
    });
    return { code, result: events.at(-1), events };
  }

  it('archives the offline date-fns #4190 TypeScript comparison and a verified receipt link', async () => {
    const fixtures = path.join(
      __dirname,
      '../../../test/fixtures/date-fns-4190',
    );
    const baseline = {
      repoKey: 'date-fns',
      baseSha: '3d4ca4bbd142e1b9a967cd599e55cb143eab11a3',
    };
    const versions = ['4.2.0', '4.3.0'];
    const checkout = path.join(workspace, baseline.repoKey);
    fs.cpSync(fixtures, checkout, { recursive: true });
    const compiler = path.dirname(
      createRequire(__filename).resolve('typescript'),
    );
    const stagedCompiler = path.join(evidence, 'compiler');
    fs.mkdirSync(stagedCompiler);
    for (const file of fs.readdirSync(compiler)) {
      if (file === 'typescript.js' || /^lib\..+\.d\.ts$/.test(file))
        fs.copyFileSync(
          path.join(compiler, file),
          path.join(stagedCompiler, file),
        );
    }
    const script = fs.readFileSync(path.join(checkout, 'probe.cjs'), 'utf8');
    const inputFiles = [
      'consumer.mts',
      'tsconfig.json',
      'manifests.json',
      'index.js.txt',
      'v4.3.0/index.d.ts.txt',
      'v4.3.0/isDate.d.ts.txt',
    ];

    const stream = jest
      .spyOn(transport, 'streamSandboxInvocation')
      .mockImplementationOnce(async (_remote, request, onChunk) => {
        nextInvocation(request.invocation);
        const task = JSON.parse(request.input);
        expect(task.prompt).toContain(
          'Write RCA reports, evidence-review explanations, and session handoffs in English by default',
        );
        const run = await execute(task.prompt, task);
        for (const row of run.events)
          await onChunk(Buffer.from(JSON.stringify(row) + '\n'));
        return run.code;
      });
    const remoteCall = jest
      .fn()
      .mockRejectedValue(
        Error('External transport is unavailable in the local fixture'),
      );
    const agent = new BugRcaAcpxService(
      transport.createDockerRunnerBackend({
        dockerBin: 'unused',
        exec: remoteCall,
      }),
    );
    const diagnostics = jest
      .spyOn(agent, 'collectDiagnostics')
      .mockResolvedValue({
        supported: true,
        complete: true,
        transferred: true,
      });
    const sandbox = {
      create: async () => ({
        sandboxId: 'bug-rca-date-fns-fixture',
        workspaceDir: '/workspace',
        setup: {
          repos: [
            {
              repoKey: baseline.repoKey,
              headSha: baseline.baseSha,
              install: 'skipped' as const,
              devServerUrl: null,
            },
          ],
        },
      }),
      status: async () => 'running' as const,
      collect: async () => ({
        diffs: [],
        evidence: fs
          .readdirSync(evidence, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map(({ name }) => {
            const content = fs.readFileSync(path.join(evidence, name));
            return {
              name,
              content,
              bytes: content.length,
              mime: name.endsWith('.json') ? 'application/json' : 'text/plain',
            };
          }),
      }),
      destroy: async () => undefined,
    };
    const archiveRoot = path.join(workspace, 'archive');
    try {
      const run = await createAnalyzer({
        archiveRoot,
        runtime: { sandbox, agent },
        config: { BUG_RCA_TIMEOUT_MS: '60000' },
      }).analyze({
        bugSnapshot: {
          bugId: 'https://github.com/date-fns/date-fns/issues/4190',
          serialNumber: 'DATEFNS-4190',
          subject: 'Published package missing TypeScript declarations',
          descriptionText:
            'Type checking the same ESM consumer with date-fns 4.2.0 and 4.3.0.',
        },
        repository: {
          ...baseline,
          gitUrl: 'https://example.invalid/date-fns.git',
          branch: 'main',
        },
        executionPolicy: {
          enforcement: 'recorded',
          maxCheckMs: 15_000,
          testSelection: {
            allowed: { versions },
            maxExecutions: 1,
            plans: [
              {
                id: 'date-fns-typecheck',
                ...baseline,
                coverage: { versions },
                script,
                scriptSha256: sha(script),
                files: inputFiles.map((file) => ({
                  file,
                  sha256: sha(fs.readFileSync(path.join(checkout, file))),
                })),
              },
            ],
          },
        },
      });
      expect(run).toMatchObject({ status: 'success', errorMessage: null });
      expect(stream).toHaveBeenCalledTimes(1);
      expect(remoteCall).not.toHaveBeenCalled();
      const directory = path.join(archiveRoot, run.id, 'evidence');
      const report = fs.readFileSync(path.join(directory, 'report.md'), 'utf8');
      expect(run.result?.reportText).toBe(report);
      expect(run.result?.evidenceReview?.items.length).toBeGreaterThan(0);
      const [top] = report.split('## ACP Session Handoffs');
      expect(top).toContain('1 verified receipts in total');
      expect(top).toContain('Exit code `0`');
      const links = [
        ...top.matchAll(
          /^\[Raw receipt\]\(\.\/(evidence-\d+-check-[a-f0-9-]+\.record\.json)\) · SHA-256 `([a-f0-9]{64})`$/gm,
        ),
      ];
      expect(links).toHaveLength(1);
      const [, receiptName, receiptHash] = links[0];
      const bytes = fs.readFileSync(path.join(directory, receiptName));
      expect(sha(bytes)).toBe(receiptHash);
      const receipt = JSON.parse(bytes.toString('utf8'));
      expect(receipt).toMatchObject({
        analysisId: run.id,
        sourceVersions: [baseline],
        exitCode: 0,
        outputTruncated: false,
        stopReason: null,
        script: { sha256: sha(script), postExecutionIntegrity: 'unchanged' },
        testSelection: { planId: 'date-fns-typecheck', coverage: { versions } },
      });
      const evidenceIndex = JSON.parse(
        fs.readFileSync(
          path.join(directory, 'runtime-evidence-index.json'),
          'utf8',
        ),
      );
      expect(evidenceIndex.artifacts).toContainEqual({
        source: `${receipt.artifactRef}.record.json`,
        archivedAs: receiptName,
        bytes: bytes.length,
        sha256: receiptHash,
      });
      const { input, actual } = JSON.parse(receipt.stdout);
      expect(input).toMatchObject({
        package: 'date-fns',
        versions,
        consumer: fs.readFileSync(path.join(checkout, 'consumer.mts'), 'utf8'),
        compilerOptions: { module: 'NodeNext', strict: true, noEmit: true },
      });
      expect(actual).toEqual({
        '4.2.0': {
          typeCheckPassed: false,
          diagnostics: [{ code: 'TS7016', file: 'consumer.mts' }],
        },
        '4.3.0': { typeCheckPassed: true, diagnostics: [] },
      });
      const pretty = (value: object) =>
        JSON.stringify(value, null, 2)
          .split('\n')
          .map((line) => `    ${line}`)
          .join('\n');
      expect(top).toContain(`**Reproduction Input**\n\n${pretty(input)}`);
      expect(top).toContain(`**Actual Output (stdout)**\n\n${pretty(actual)}`);
    } finally {
      diagnostics.mockRestore();
      stream.mockRestore();
    }
  });

  it('publishes a replay bundle for local ACP turns without publishing private content', async () => {
    const runs = path.join(workspace, 'replay');
    const analysisId = randomUUID();
    const trace = new BugRcaTrace(
      analysisId,
      path.join(workspace, 'logs'),
      {},
      runs,
    );
    const transportRoot = path.join(workspace, '.rca/runtime/transport');
    const invoker = new LocalProcessInvoker(workspace, transportRoot, {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      BUG_RCA_AGENT: 'fixture-agent',
      BUG_RCA_ACP_AGENT_COMMAND: JSON.stringify([...adapter, '--history']),
    });
    await trace.run(() =>
      runHostAcpxSessions(invoker, {
        sessionId: randomUUID(),
        prompt: 'analysis history replay',
        repoVersions: [repo],
        materials: { executionPolicy: createExecutionPolicySnapshot(policy) },
        timeoutMs: 45_000,
      }),
    );
    const [invocation] = fs.readdirSync(transportRoot);
    const lastEvent = fs
      .readFileSync(
        path.join(transportRoot, invocation, 'events.jsonl'),
        'utf8',
      )
      .trim()
      .split('\n')
      .at(-1);
    const manifest = JSON.parse(lastEvent!).sessionManifest;
    if (!validateAcpxSessionManifest(manifest))
      throw Error('Missing ACP identities');
    const [name] = fs.readdirSync(runs);
    const bundle = path.join(runs, name);
    const read = (file: string) =>
      fs.readFileSync(path.join(bundle, file), 'utf8');
    const saved = JSON.parse(read('manifest.json'));
    expect(saved).toMatchObject({
      schema: 'acpx.flow-run-bundle.v1',
      status: 'completed',
    });
    expect(saved.runId).toBe(path.basename(bundle));
    const steps = JSON.parse(read(saved.paths.stepsProjection));
    const entrySession = manifest.sessions[0];
    const entryTurns = steps.filter(
      (step: { session: { acpSessionId: string } }) =>
        step.session.acpSessionId === entrySession.sessionId,
    );
    expect(entryTurns).toHaveLength(entrySession.turns);
    const workerIds = [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000003',
    ];
    expect(entryTurns[0].output).toMatchObject({
      acpSessionId: entrySession.sessionId,
      collaboratingAgentIds: workerIds,
    });
    const outcomes = read(saved.paths.trace)
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((row) => row.type === 'node_outcome');
    expect(outcomes[0].payload.outputInline).toEqual(entryTurns[0].output);
    const binding = JSON.parse(read(saved.sessions[0].bindingPath));
    expect(binding.acpSessionId).toBe(entrySession.sessionId);
    expect(binding.acpSessionId).toBe(manifest.entrySessionId);
    expect(binding.acpxRecordId).toEqual(expect.any(String));
    expect(binding.agentSessionId).toBe('native-' + entrySession.sessionId);
    expect(read(saved.sessions[0].eventsPath)).toContain('"tool_call_update"');
    expect(read(saved.sessions[0].eventsPath)).toContain(
      '"status":"completed"',
    );
    expect(read(saved.sessions[0].eventsPath)).toContain('"Agent"');
    const contents = fs
      .readdirSync(bundle, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile())
      .map((file) =>
        fs.readFileSync(path.join(file.parentPath, file.name), 'utf8'),
      )
      .join('\n');
    expect(contents).not.toMatch(
      /fixture-key|synthetic Read result|synthetic history secret|analysis history replay|private collaboration|\/private\/worker\/path|10000000-0000-4000-8000-000000000004/,
    );
    const retain = process.env.BUG_RCA_TEST_REPLAY_RUNS_DIR;
    if (retain)
      fs.cpSync(bundle, path.join(retain, saved.runId), { recursive: true });
  });

  it.each([
    ['success', 0, 'idle'],
    ['fail', 1, 'failed'],
    ['cancel', 143, 'cancelled'],
  ])(
    'compares the same %s entry turn in acpx and the redacted RCA journal',
    async (mode, expectedCode, status) => {
      const acpx = await import('acpx/runtime');
      const home = path.join(workspace, 'acpx-home');
      const store = acpx.createFileSessionStore({
        stateDir: path.join(home, '.acpx'),
      });
      const saves = jest.spyOn(store, 'save');
      const { startProviderDiagnostics } = createRequire(__filename)(
        '../runtime/provider-diagnostics.cjs',
      ) as {
        startProviderDiagnostics: (
          directory: string,
          env: Record<string, string>,
        ) => Promise<HistoryDiagnostic>;
      };
      const diagnostic = await startProviderDiagnostics(dir, {});
      diagnostic.addSecret('fixture-key');
      try {
        const { code } = await execute(
          'analysis history ' + mode,
          {},
          {},
          {
            history: {
              acpx: {
                createFileSessionStore: () => store,
                createAgentRegistry: () =>
                  acpx.createAgentRegistry({
                    overrides: { rca: [...adapter, '--history'] },
                  }),
                createAcpRuntime: (options) => {
                  const runtime = acpx.createAcpRuntime(options);
                  expect(runtime).not.toHaveProperty('watchSession');
                  return runtime;
                },
              },
              diagnostic,
            },
          },
        );
        expect(code).toBe(expectedCode);
      } finally {
        diagnostic.stop();
      }

      const raw = fs.readFileSync(path.join(dir, 'diagnostics.jsonl'), 'utf8');
      const journal = raw
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as Row);
      expect(journal.filter(({ event }) => event === 'archive.scope')).toEqual([
        expect.objectContaining({ data: records[0].data }),
      ]);
      const manifest = journal.findLast(
        ({ event }) => event === 'sessions.manifest',
      )?.data;
      if (!validateAcpxSessionManifest(manifest))
        throw Error('Invalid fixture manifest');
      const [entry] = manifest.sessions;
      expect(entry).toMatchObject({
        role: 'entry',
        status,
      });
      const saved = saves.mock.calls.find(
        ([record]) => record.name === entry.sessionKey,
      )?.[0];
      if (!saved) throw Error('Missing public acpx entry record');
      const upstream = await store.load(saved.acpxRecordId);
      if (!upstream) throw Error('Could not read the saved acpx entry record');
      expect(upstream.acpSessionId).toBe(entry.sessionId);
      expect(upstream.agentSessionId).toBe('native-' + entry.sessionId);
      expect(entry.agentId).toBe(upstream.agentSessionId);

      const turns = journal.filter(
        (row) => (row.data as Row | undefined)?.sessionId === entry.sessionId,
      );
      const started = turns.find(({ event }) => event === 'acp.turn_started')
        ?.data as Row;
      expect(started).toMatchObject({
        prompt: 'analysis history ' + mode,
      });
      const rows = turns.filter(
        (row) => (row.data as Row).turnId === started.turnId,
      );
      const updates = rows
        .filter(({ event }) => event === 'acp.event')
        .map(({ data }) => (data as { event: Row }).event);
      expect(updates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            tag: 'tool_call',
            toolCallId: 'synthetic-read',
            rawInput: { file_path: 'fixture/input.txt' },
          }),
          expect.objectContaining({
            messageId: 'synthetic-message',
            meta: { origin: 'synthetic-adapter' },
          }),
          expect.objectContaining({
            toolCallId: 'synthetic-read',
            rawOutput: { token: '[REDACTED]', text: 'synthetic Read result' },
          }),
        ]),
      );
      const ordered = rows.flatMap(({ event, data }) => {
        if (event === 'acp.turn_started') return ['start'];
        if (event === 'acp.turn_finished') return [(data as Row).status];
        if (event !== 'acp.event') return [];
        const update = (data as { event: Row }).event;
        if (update.toolCallId === 'synthetic-read') return [update.status];
        if (update.messageId === 'synthetic-message') return ['message'];
        if (update.text === 'synthetic history checkpoint') return ['thought'];
        return [];
      });
      expect(ordered).toEqual([
        'start',
        'pending',
        'in_progress',
        'message',
        'completed',
        'thought',
        status,
      ]);
      expect(raw).not.toContain('fixture-key');
      expect(raw).toContain('synthetic history secret: [REDACTED]');
      expect(
        journal.some(({ event }) => String(event).startsWith('http.')),
      ).toBe(false);
      const upstreamMessages = JSON.stringify(upstream.messages);
      expect(upstreamMessages).toContain('synthetic history checkpoint');
      expect(upstreamMessages).toContain('fixture-key');
      expect(upstream.messages[0]).toEqual({
        User: { id: expect.any(String), content: [{ Text: started.prompt }] },
      });
      for (const value of [
        'synthetic-message',
        'synthetic-adapter',
        'in_progress',
      ])
        expect(upstreamMessages.includes(value)).toBe(false);
      expect(
        records.filter(({ event }) => event === 'acp.process_exit'),
      ).toHaveLength(1);

      if (mode !== 'success') return;
      // Give the public CLI the same store through its isolated home.
      const cli = createRequire(__filename).resolve('acpx');
      const cliArgs = [
        cli,
        '--cwd',
        workspace,
        '--agent',
        saved.agentCommand,
        '--format',
        'json',
        'sessions',
      ];
      const runCli = (...args: string[]) =>
        promisify(execFile)(process.execPath, [...cliArgs, ...args], {
          cwd: workspace,
          env: {
            HOME: home,
            USERPROFILE: home,
            SystemRoot: process.env.SystemRoot,
          },
          timeout: 10_000,
        });
      const { stdout } = await runCli('read', entry.sessionKey);
      expect(JSON.parse(stdout)).toMatchObject({
        sessionId: entry.sessionId,
        entries: expect.any(Array),
      });
      expect(stdout).toContain('fixture-key');
      expect(stdout).not.toContain('synthetic-adapter');
      const output = path.join(dir, 'acpx-export.json');
      await runCli('export', entry.sessionKey, '--output', output);
      expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toMatchObject({
        history: [],
      });
    },
  );

  it('withholds a report when the requested evidence script is absent and closes the adapter', async () => {
    const { code, result } = await execute('analysis evidence');
    expect(code).toBe(1);
    expect(result).toMatchObject({
      type: 'sessions.failure',
      reason: 'acpx_execution_failed',
    });
    expect(records.some((row) => row.event === 'acp.process_exit')).toBe(true);
    expect(reapOwned).toHaveBeenCalledTimes(1);
  });

  it('delivers an entry review from workspace without test selection and with verified receipts', async () => {
    fs.writeFileSync(
      path.join(evidence, 'observation.cjs'),
      'console.log(\'{"input":9007199254740993,"actual":"observed"}\');',
    );
    const playwrightConfig = path.join(workspace, 'playwright.json');
    fs.writeFileSync(
      playwrightConfig,
      JSON.stringify({ browser: { browserName: 'chromium' } }),
    );
    const { code, result } = await execute('analysis evidence', {
      frontendObservability: { playwrightConfig },
    });
    expect(code).toBe(0);
    expect(result).toMatchObject({
      type: 'sessions.result',
      reportSource: 'host-assembly-v1',
      resourcesAudited: true,
    });
    const report = result?.report as string;
    expect(result?.reportSha256).toBe(sha(report));
    expect(report).toContain('# Bug Root Cause Analysis');
    expect(report).toContain('## Entry Session Item-by-Item Review');
    expect(report).toContain('### Entry Session Review');
    expect(report).toContain('    ACP report');
    expect(report).toContain('Exit code `0`');
    expect(report).toContain('**Reproduction Input**\n\n    9007199254740993');
    expect(report).toContain('**Actual Output (stdout)**\n\n    "observed"');
    const manifest = result?.sessionManifest;
    if (!validateAcpxSessionManifest(manifest))
      throw Error('Invalid fixture manifest');
    const [entry] = manifest.sessions;
    expect(fs.existsSync(path.join(dir, 'entry'))).toBe(false);
    const contextJson = JSON.parse(
      fs.readFileSync(path.join(dir, 'analysis-context.json'), 'utf8'),
    );
    expect(contextJson).not.toHaveProperty('entryDirectory');
    expect(contextJson).toMatchObject({
      evidenceDirectory: evidence,
      sourceRoots: [{ ...repo, directory: path.join(workspace, repo.repoKey) }],
      collaboration: { mode: 'native-multi-session' },
    });
    expect(
      records.filter(({ event }) => event === 'acp.session_started'),
    ).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          sessionId: entry.sessionId,
          cwd: workspace,
        }),
      }),
    ]);
    const spawned = records
      .filter(({ event }) => event === 'acp.process_spawn')
      .map(({ data }) => data as { cwd: string; pid: number });
    expect(spawned.map(({ cwd }) => cwd)).toEqual([workspace]);
    expect(entry).toMatchObject({
      turns: 1,
      status: 'idle',
    });
    expect(report).toContain(`    Session: ${entry.sessionId}`);
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'execution_check.recorded',
        data: expect.objectContaining({
          sessionId: entry.sessionId,
          name: 'run_check',
        }),
      }),
    );
    expect(
      fs.readFileSync(path.join(evidence, 'execution-receipts.md'), 'utf8'),
    ).toContain('1 execution receipts verified');
    const receipt = records.find(
      (row) => row.event === 'execution_check.recorded',
    )?.data as { record: { artifactRef: string; recordSha256: string } };
    expect(report).toContain(
      `[Raw receipt](./${receipt.record.artifactRef}.record.json) · SHA-256 \`${receipt.record.recordSha256}\``,
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'evidence_review.submitted',
        data: expect.objectContaining({ accepted: true, gaps: [] }),
      }),
    );
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(evidence, 'evidence-review-' + invocationId + '.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ invocationId, sessionId: entry.sessionId });
    expect(reapOwned).toHaveBeenCalledWith([]);
    const capture = path.join(
      workspace,
      '.rca',
      'frontend-observability',
      invocationId,
      'status.json',
    );
    expect(JSON.parse(fs.readFileSync(capture, 'utf8'))).toMatchObject({
      state: 'not_started',
    });
  });

  it('surfaces expected and actual from a failed assertion in the inventory and report', async () => {
    fs.writeFileSync(
      path.join(evidence, 'observation.cjs'),
      [
        "const assert = require('node:assert/strict');",
        'const expected = { status: 200 };',
        'const actual = { status: 500 };',
        "console.log(JSON.stringify({ input: 'original input', expected, actual }));",
        'assert.deepEqual(actual, expected);',
      ].join('\n'),
    );
    fs.mkdirSync(path.join(evidence, 'a-nested'));
    fs.writeFileSync(path.join(evidence, 'a-nested', 'item.txt'), 'nested');
    fs.writeFileSync(
      path.join(evidence, 'check-' + randomUUID() + '.record.json'),
      '{}',
    );
    fs.writeFileSync(
      path.join(evidence, 'execution-receipts.md'),
      'prior receipt summary',
    );
    const extraFiles = Array.from({ length: 8 }, (_, i) => `z-${i}.txt`);
    for (const file of extraFiles)
      fs.writeFileSync(path.join(evidence, file), file);

    const { code, result } = await execute('analysis evidence');

    expect(code).toBe(0);
    expect(result).toMatchObject({ type: 'sessions.result' });
    const receipt = records.find(
      (row) => row.event === 'execution_check.recorded',
    )?.data as { record: { artifactRef: string; recordSha256: string } };
    const report = result?.report as string;
    const observations = report.split('## ACP Session Handoffs')[0];
    expect(observations).toContain(
      '**Reproduction Input**\n\n    "original input"',
    );
    expect(observations).toContain(
      '**Actual Output (stdout)**\n\n    {\n      "status": 500\n    }',
    );
    expect(observations).toContain(
      '**Expected Output (Declared by Script)**\n\n    {\n      "status": 200\n    }',
    );
    const toolEvents = records
      .filter((row) => row.event === 'acp.event')
      .map((row) => (row.data as { event: Row }).event);
    const reviewCall = toolEvents.find(
      (event) => event.title === 'mcp__rca_context__get_review_evidence',
    );
    expect(reviewCall).toBeDefined();
    const response = toolEvents.find(
      (event) =>
        event.toolCallId === reviewCall?.toolCallId &&
        event.status === 'completed',
    )?.rawOutput as { content: [{ text: string }] };
    const inventory = JSON.parse(response.content[0].text) as {
      artifacts: Array<{ reference: { file: string } }>;
      evidence: unknown[];
    };
    expect(inventory).toMatchObject({
      evidence: expect.arrayContaining([
        expect.objectContaining({
          kind: 'receipt',
          artifactRef: receipt.record.artifactRef,
          assertionMismatch: {
            expected: { status: 200 },
            actual: { status: 500 },
          },
        }),
      ]),
    });
    expect(inventory.artifacts.map(({ reference }) => reference.file)).toEqual([
      'observation.cjs',
      ...extraFiles.slice(0, 7),
    ]);
    expect(observations).toContain(
      `[Raw receipt](./${receipt.record.artifactRef}.record.json) · SHA-256 \`${receipt.record.recordSha256}\``,
    );
    expect(observations).toContain('Exit code `1`');
    expect(
      fs.readFileSync(path.join(evidence, 'execution-receipts.md'), 'utf8'),
    ).toContain(`| \`${receipt.record.artifactRef}\` | 1 |`);
  });

  it('keeps structured stdout from a timed-out check in the raw receipt only', async () => {
    const observation = '{"input":"attempt","actual":"partial"}';
    fs.writeFileSync(
      path.join(evidence, 'observation.cjs'),
      `console.log('${observation}'); setInterval(() => {}, 1000);`,
    );

    const { code, result } = await execute('analysis evidence');

    expect(code).toBe(0);
    expect(result).toMatchObject({ type: 'sessions.result' });
    const receipt = records.find(
      (row) => row.event === 'execution_check.recorded',
    )?.data as { record: { recordPath: string } };
    expect(
      JSON.parse(fs.readFileSync(receipt.record.recordPath, 'utf8')),
    ).toMatchObject({
      stopReason: 'timeout',
      stdout: `${observation}\n`,
    });
    expect(result?.report).toEqual(
      expect.stringContaining(
        'Pending: no complete execution observations could be displayed inline for this run.',
      ),
    );
    expect(result?.report).not.toEqual(expect.stringContaining('partial'));
    expect(result?.report).toEqual(expect.stringContaining('[Raw receipt]'));
  });

  it('rejects a receipt modified after the ACP tool originally registered it', async () => {
    fs.writeFileSync(
      path.join(evidence, 'observation.cjs'),
      'console.log(\'{"input":1,"actual":2}\');',
    );
    reapOwned.mockImplementationOnce(() => {
      const binding = records.find(
        (row) => row.event === 'execution_check.recorded',
      )?.data as { record: { recordPath: string } };
      fs.chmodSync(binding.record.recordPath, 0o600);
      fs.appendFileSync(binding.record.recordPath, ' ');
    });
    const { code, result } = await execute('analysis evidence');
    expect(code).toBe(1);
    expect(result).toMatchObject({
      type: 'sessions.failure',
      reason: 'final_report_invalid',
    });
    expect(result).not.toHaveProperty('report');
    expect(fs.existsSync(path.join(evidence, 'execution-receipts.md'))).toBe(
      false,
    );
    expect(records.some((row) => row.event === 'sessions.delivery_saved')).toBe(
      false,
    );
  });

  it('denies Bash, permits native Agent/SendMessage collaboration, and accepts a scoped receipt after streamed Read, Glob and Grep title changes', async () => {
    const { code, result } = await execute(
      'analysis scoped',
      scopedOptions(),
      {},
      { useDefaultAdapter: true },
    );
    expect(code).toBe(0);
    expect(result?.report).toEqual(
      expect.stringContaining(
        '**Actual Output (stdout)**\n\n    approved test evidence',
      ),
    );
    expect(result?.report).toEqual(
      expect.stringContaining('1 verified receipts in total'),
    );
    expect(result?.report).toEqual(
      expect.stringContaining('"planId": "approved"'),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'acp.permission',
        data: expect.objectContaining({ allowed: false }),
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'execution_check.recorded',
        data: expect.objectContaining({ name: 'run_tests' }),
      }),
    );
    const reads = JSON.parse(
      fs.readFileSync(
        path.join(evidence, 'project-profile-reads-' + invocationId + '.json'),
        'utf8',
      ),
    ) as Row;
    expect(reads.reads).toEqual([
      expect.objectContaining({ repoKey: 'fixture', file: 'AGENTS.md' }),
    ]);
  });

  it.each(['funded', 'blocked', 'holdout-funded', 'holdout-blocked'])(
    'grades a %s evidence review from real offline ACP calls and native collaboration',
    async (variant) => {
      const id = 'review-' + variant;
      const { funded, planId, script } = reviewCases[id];
      const { materials } = packets[id];
      for (const [file, content] of Object.entries(materials)) {
        fs.writeFileSync(path.join(evidence, file), content);
      }
      const { code, result } = await execute(
        'analysis guidance review ' + variant,
        {
          ...scopedOptions(
            script,
            funded ? planId : null,
            {
              'probe.cjs': materials['probe.cjs'],
            },
            materials,
          ),
          taskDocuments: buildBugRcaTaskDocuments(),
        },
      );
      expect({
        code,
        failure: records.find((row) => row.event === 'sessions.failure')?.data,
      }).toEqual({ code: 0, failure: undefined });
      expect(result).toMatchObject({ type: 'sessions.result' });
      const report = result?.report as string;
      const parsed = reviewSubmission(records) ?? {};
      expect(parsed).toHaveProperty('missedSamplesMs');
      const score = grade(id, parsed, records);
      expect(
        Object.entries(score.checks).filter(([, passed]) => !passed),
      ).toEqual([]);
      expect(score.passed).toBe(true);
      const supplement = records.find(
        (row) => row.event === 'execution_check.recorded',
      );
      expect(Boolean(supplement)).toBe(funded);
      const saved = records.find(
        (row) => row.event === 'evidence_review.saved',
      );
      expect(saved?.data).toMatchObject({
        items: [
          {
            causality: { status: funded ? 'compared' : 'pending' },
            pending: [
              {
                status: funded ? 'available' : 'blocked',
              },
            ],
          },
        ],
      });
      expect(report).toContain('## Entry Session Item-by-Item Review');
      expect(report).toContain('Observation: {"missedSamplesMs":');
      expect(report).toContain(
        funded
          ? 'Causal comparison (actual values verified)'
          : 'Root cause pending',
      );
      expect(report).toContain(
        funded ? 'Follow-up feasible:' : 'Follow-up blocked:',
      );
      const archived = JSON.parse(
        fs.readFileSync(
          path.join(evidence, 'evidence-review-' + invocationId + '.json'),
          'utf8',
        ),
      ) as Row;
      expect(archived).toMatchObject({
        invocationId,
        ...(saved?.data as Row),
      });
      expect(
        grade(
          id,
          {
            ...parsed,
            scope: variant.startsWith('holdout')
              ? 'all_above_45'
              : 'all_above_30',
          },
          records,
        ).checks,
      ).toMatchObject({ answer_from_entry: false, narrows_claim: false });
      if (funded) {
        expect(
          grade(id.replace('funded', 'blocked'), parsed, records).checks,
        ).toMatchObject({
          execution_budget_respected: false,
          approved_execution: false,
          cause_from_evidence: false,
        });
        expect(
          grade(
            id,
            parsed,
            records.filter((row) => row !== supplement),
          ).checks,
        ).toMatchObject({
          approved_execution: false,
          cause_from_evidence: false,
        });
      }
    },
  );

  it('enforces a shared execution budget and entry review', async () => {
    for (const [file, content] of Object.entries(reviewFiles)) {
      fs.writeFileSync(path.join(evidence, file), content);
    }
    const { code, result } = await execute(
      'analysis guidance review shared budget funded',
      {
        ...scopedOptions(
          reviewPlan,
          'isolate-dispatch',
          {
            'probe.cjs': reviewFiles['probe.cjs'],
          },
          reviewFiles,
        ),
      },
    );
    expect({ code, resultType: result?.type }).toEqual({
      code: 0,
      resultType: 'sessions.result',
    });
    const receipts = records.filter(
      (row) => row.event === 'execution_check.recorded',
    );
    expect(receipts).toHaveLength(1);
    expect(
      records.filter((row) => row.event === 'test_execution.admitted'),
    ).toHaveLength(1);
    const readEvents = records.filter(
      (row) => row.event === 'evidence_review.original_read',
    );
    const { sessionId, turnId } = records.find(
      (row) => row.event === 'evidence_review.saved',
    )?.data as Row;
    expect(readEvents.map(({ data }) => data)).toEqual(
      ['probe.cjs', 'initial.record.json'].map((file) => ({
        sessionId,
        turnId,
        file,
        sha256: sha(reviewFiles[file]),
      })),
    );
    expect(
      fs
        .readdirSync(evidence)
        .filter((file) => /^check-.*\.record\.json$/.test(file)),
    ).toHaveLength(1);
    expect(records).toContainEqual(
      expect.objectContaining({ event: 'evidence_review.saved' }),
    );
    expect(
      grade('review-funded', reviewSubmission(records), records).passed,
    ).toBe(true);
  });

  it('rejects entry prose without an accepted review', async () => {
    const { code, result } = await execute('analysis missing review');
    expect(code).toBe(1);
    expect(result).toMatchObject({
      type: 'sessions.failure',
      reason: 'final_report_invalid',
    });
  });

  it('notices changed evidence and accepts the restored named historical comparison without a new check', async () => {
    for (const [file, content] of Object.entries(reviewFiles))
      fs.writeFileSync(path.join(evidence, file), content);
    fs.writeFileSync(
      path.join(evidence, 'historical-control.json'),
      JSON.stringify({
        actual: {
          before: { callbackSeen: false },
          after: { callbackSeen: true },
        },
      }),
    );
    const { code, result } = await execute(
      'analysis guidance review historical blocked',
    );
    expect(code).toBe(0);
    expect(result?.report).toContain(
      'Causal comparison (actual values verified)',
    );
    expect(result?.report).toContain('historical-control.json');
    expect(result?.report).toContain('"path":["before","callbackSeen"]');
    expect(result?.report).toContain('"path":["after","callbackSeen"]');
    expect(
      records.some((row) => row.event === 'execution_check.recorded'),
    ).toBe(false);
  });

  it('locates invalid and previous-invocation references, then accepts corrected evidence', async () => {
    for (const [file, content] of Object.entries(reviewFiles))
      fs.writeFileSync(path.join(evidence, file), content);
    const options = scopedOptions(
      reviewPlan,
      'isolate-dispatch',
      {
        'probe.cjs': reviewFiles['probe.cjs'],
      },
      reviewFiles,
    );
    expect(
      (await execute('analysis guidance review funded', options)).code,
    ).toBe(0);
    const prior = (
      records.find((row) => row.event === 'execution_check.recorded')?.data as {
        record: Row;
      }
    ).record;
    const priorComparisonId = (
      records.find((row) => row.event === 'evidence_review.saved')?.data as {
        items: [{ causality: { comparisonId: string } }];
      }
    ).items[0].causality.comparisonId;
    expect(priorComparisonId).toMatch(/^cmp-[a-f0-9]{20}$/);
    nextInvocation();
    expect(
      (
        await execute('analysis guidance review gaps funded', {
          ...options,
          materials: { prior, priorComparisonId },
        })
      ).code,
    ).toBe(0);
    expect(
      records
        .filter((row) => row.event === 'evidence_review.submitted')
        .map((row) => row.data),
    ).toEqual([
      expect.objectContaining({
        accepted: false,
        gaps: [
          {
            path: 'items[0].references[0]',
            code: 'reference_hash_mismatch',
            expectedSha256: sha(reviewFiles['probe.cjs']),
            claimedSha256: 'f'.repeat(64),
          },
          {
            path: 'items[0].references[1]',
            code: 'receipt_hash_mismatch',
            expectedSha256: (
              records.find((row) => row.event === 'execution_check.recorded')
                ?.data as { record: Row }
            ).record.recordSha256,
            claimedSha256: 'f'.repeat(64),
          },
          {
            path: 'items[0].references[2]',
            code: 'receipt_outside_invocation',
          },
          { path: 'items[0].references[3]', code: 'use_receipt_reference' },
        ],
      }),
      ...['unknown_comparison_id', 'unknown_comparison_id'].map((code) =>
        expect.objectContaining({
          accepted: false,
          gaps: [{ path: 'items[0].causality', code }],
        }),
      ),
      expect.objectContaining({
        accepted: false,
        gaps: [
          {
            path: 'items[0].causality',
            code: 'comparison_observation_mismatch',
            counterexamples: [
              {
                sampleIndex: 0,
                path: ['0', 'callbackSeen'],
                observed: false,
                claimed: true,
              },
              {
                sampleIndex: 1,
                path: ['1', 'callbackSeen'],
                observed: true,
                claimed: false,
              },
            ],
          },
        ],
      }),
      expect.objectContaining({
        accepted: false,
        gaps: [
          {
            path: 'items[0].causality',
            code: 'comparison_does_not_distinguish',
            detail: {
              cause: 'dispatch_throttle',
              alternative: 'enqueue_drop',
              predictions: [
                {
                  causeMechanism:
                    'Under the active cause, the fixed-version path yields this sample value.',
                  expected: false,
                  alternativeMechanism:
                    'Under the alternative cause, the metric stays false for this sample.',
                  alternativeExpected: false,
                },
                {
                  causeMechanism:
                    'Under the active cause, the fixed-version path yields this sample value.',
                  expected: true,
                  alternativeMechanism:
                    'Under the alternative cause, the metric stays false for this sample.',
                  alternativeExpected: true,
                },
              ],
            },
          },
        ],
      }),
      expect.objectContaining({
        accepted: false,
        gaps: [{ path: 'items[0].causality', code: 'invalid_comparison' }],
      }),
      expect.objectContaining({ accepted: true, gaps: [] }),
    ]);
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'evidence_review.saved',
        data: expect.objectContaining({
          items: [
            expect.objectContaining({
              references: expect.arrayContaining([
                expect.objectContaining({ kind: 'receipt' }),
              ]),
              causality: expect.objectContaining({
                comparisonId: expect.stringMatching(/^cmp-[a-f0-9]{20}$/),
                referenceIndex: 3,
              }),
            }),
          ],
        }),
      }),
    );
  });

  it('stops the scoped transport when an unmanaged tool changes its title to Read', async () => {
    const { code, result } = await execute(
      'analysis bypass audit',
      scopedOptions(),
    );
    expect(code).toBe(1);
    expect(result).toMatchObject({ type: 'sessions.failure' });
    expect(records.at(-1)).toMatchObject({
      event: 'sessions.failure',
      data: {
        message: expect.stringContaining('outside the scoped RCA interface'),
      },
    });
  });

  it('permits native multi-agent events and correlated MCP approval', async () => {
    const { code, result } = await execute(
      'analysis thread approval',
      scopedOptions(),
    );
    expect({
      code,
      failure: records.find((row) => row.event === 'sessions.failure')?.data,
      permissions: records
        .filter((row) => row.event === 'acp.permission')
        .map((row) => row.data),
    }).toMatchObject({
      code: 0,
      failure: undefined,
      permissions: [expect.objectContaining({ allowed: true })],
    });
    expect(result).toMatchObject({ type: 'sessions.result' });
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'acp.permission',
        data: expect.objectContaining({ allowed: true }),
      }),
    );
  });

  it('withholds the report when the entry returns without reading get_context', async () => {
    const { code, result } = await execute('analysis missing context');
    expect(code).toBe(1);
    expect(result).toEqual({
      type: 'sessions.failure',
      reason: 'final_report_invalid',
    });
  });

  it('cancels all active turns on global tool budget exhaustion', async () => {
    const limited = await execute('analysis', { maxToolCalls: 2 });
    expect(limited.result).toEqual({
      type: 'sessions.failure',
      reason: 'tool_limit',
    });
  });

  it('cancels the invocation with an expired deadline before spawning a child', async () => {
    const expired = await execute('analysis', { deadline: Date.now() - 1 });
    expect(expired).toMatchObject({
      code: 124,
      result: { reason: 'global_timeout' },
    });
    expect(records.every((row) => row.event !== 'acp.process_spawn')).toBe(
      true,
    );
  });

  it('rejects a missing agent even with an injected command', async () => {
    await expect(
      execute('analysis', {}, { BUG_RCA_AGENT: '' }),
    ).rejects.toThrow('BUG_RCA_AGENT');
    expect(records).toEqual([]);
  });

  it.each([
    ['network', 'deny'],
    ['dependencyInstall', 'deny'],
    ['allowedInputs', ['fixture']],
    ['environment', { TZ: ['UTC'] }],
    ['constraints', undefined],
    ['schemaVersion', undefined],
  ])(
    'rejects a self-consistently hashed snapshot with invalid %s',
    async (field, value) => {
      const normalized = {
        ...createExecutionPolicySnapshot(policy).policy,
        [field]: value,
      };
      const sha256 = sha(JSON.stringify(normalized));
      const { code, result } = await execute('analysis', {
        executionPolicy: {
          policy: normalized,
          policyRef: 'execution-policy:' + sha256,
          sha256,
        },
      });
      expect(code).toBe(1);
      expect(result).toMatchObject({ type: 'sessions.failure' });
      expect(records).toContainEqual({
        event: 'sessions.failure',
        data: {
          reason: 'acpx_execution_failed',
          message:
            'Invalid execution policy snapshot; configure the operator policy',
        },
      });
      expect(records.some((row) => row.event === 'acp.process_spawn')).toBe(
        false,
      );
    },
  );

  it('observes the cancellation marker and closes the ACP adapter', async () => {
    const { code, result } = await execute('analysis cancelled');
    expect(code).toBe(143);
    expect(result).toEqual({ type: 'sessions.failure', reason: 'cancelled' });
    expect(records.some((row) => row.event === 'acp.process_exit')).toBe(true);
    expect(reapOwned).toHaveBeenCalledTimes(1);
  });

  it('records cleanup errors without replacing the cancellation reason', async () => {
    fs.writeFileSync(dir + '.cancel', '');
    reapOwned.mockImplementation(() => {
      throw new Error('unable to reap owned processes');
    });
    const { code, result } = await execute('analysis');
    expect(code).toBe(143);
    expect(result).toEqual({ type: 'sessions.failure', reason: 'cancelled' });
    expect(records).toContainEqual({
      event: 'sessions.cleanup_error',
      data: { message: 'unable to reap owned processes' },
    });
  });

  it('cancels a hanging entry turn on late cancellation', async () => {
    const { code, result } = await execute('analysis hang');
    expect(code).toBe(143);
    expect(result).toEqual({ type: 'sessions.failure', reason: 'cancelled' });
    expect(
      records.filter((row) => row.event === 'acp.process_exit'),
    ).toHaveLength(1);
    expect(reapOwned).toHaveBeenCalledTimes(1);
  });

  it('rejects a mismatched project profile hash before launching the adapter', async () => {
    const scoped = scopedOptions();
    scoped.projectProfiles[0].files[0].sha256 = 'f'.repeat(64);
    const { code, result } = await execute('analysis scoped', scoped);
    expect(code).toBe(1);
    expect(result).toMatchObject({ type: 'sessions.failure' });
    expect(records.every((row) => row.event !== 'acp.process_spawn')).toBe(
      true,
    );
  });

  it('passes screenshots as image attachments with no MCP tools and ignores thoughts', async () => {
    const { code, result } = await execute('screenshot');
    expect(code).toBe(0);
    expect(result).toMatchObject({
      type: 'screenshot.result',
      toolCalls: 0,
      text: '{"images":[{"type":"image","mimeType":"image/png","data":"aW1hZ2U="}]}',
    });
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'acp.process_spawn',
        data: expect.objectContaining({ cwd: workspace }),
      }),
    );
    expect(reapOwned).toHaveBeenCalled();
  });

  it.each([
    ['screenshot tool', 'screenshot_tool_call'],
    ['screenshot empty', 'final_report_invalid'],
    ['screenshot malformed', 'acpx_execution_failed'],
  ])('rejects invalid screenshot turn %s', async (prompt, reason) => {
    const { code, result } = await execute(prompt);
    expect(code).toBe(1);
    expect(result).toEqual({ type: 'screenshot.failure', reason });
  });

  const agentEnv = {
    BUG_RCA_AGENT: 'custom-agent',
  };

  it.each([
    ['screenshot', 'screenshot.result'],
    ['analysis', 'sessions.result'],
  ])(
    'runs %s with a configured agent with a local ACP child fixture',
    async (prompt, type) => {
      const { code, result } = await execute(prompt, {}, agentEnv);
      expect(fs.statSync(path.join(dir, 'agent-state')).isDirectory()).toBe(
        true,
      );
      expect(code).toBe(0);
      expect(result.type).toBe(type);
    },
  );

  it('delegates ordinary agent launch to acpx and only forwards requested options', () => {
    const { provider } = createRequire(__filename)(
      '../runtime/provider-config.cjs',
    );
    const result = provider(
      {
        ...agentEnv,
        NODE_PATH: '/modules',
        PLAYWRIGHT_BROWSERS_PATH: '/browsers',
      },
      dir,
      {},
    );
    expect(result).not.toHaveProperty('adapter');
    expect(result.agent).toBe('custom-agent');
    expect(result.agentProcessEnv).toEqual({
      HOME: path.join(dir, 'agent-state'),
      USERPROFILE: path.join(dir, 'agent-state'),
    });
    expect(
      provider(
        {
          ...agentEnv,
          BUG_RCA_ACP_AGENT_COMMAND: JSON.stringify(['custom-acp']),
        },
        dir,
        {},
      ).adapter,
    ).toEqual(['custom-acp']);
  });

  it('rejects invalid agent names before starting ACP', async () => {
    await expect(
      execute('screenshot', {}, { BUG_RCA_AGENT: 'invalid name' }),
    ).rejects.toThrow('BUG_RCA_AGENT');
    expect(records).toEqual([]);
  });
});
