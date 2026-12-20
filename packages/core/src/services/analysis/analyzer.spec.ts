import { analysisDelivery } from '../../../test/helpers/analysis-delivery';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createAnalyzer,
  type AnalysisInput,
  type AnalysisRuntime,
} from '../../index';
import { currentBugRcaTrace } from '../diagnostics/trace';
import { acpxDiagnosticsFixture } from '../../../test/helpers/acpx-diagnostics-fixture';
import { BugRcaAcpxError } from '../investigation/acpx-agent.service';
import {
  rawArchiveVersion,
  readRawBugSnapshot,
  readRawRunArchive,
} from '../../archive';

const input: AnalysisInput = {
  bugSnapshot: {
    bugId: 'issue-113',
    serialNumber: 'SAMPLE-113',
    subject: 'Sample bug',
    descriptionText: 'Observed behavior',
  },
  repository: {
    repoKey: 'sample',
    baseSha: 'c'.repeat(40),
    branch: 'main',
    gitUrl: 'https://example.invalid/sample.git',
  },
  executionPolicy: {
    enforcement: 'recorded',
    maxCheckMs: 1000,
  },
};
const box = {
  sandboxId: 'bug-rca-test-box',
  workspaceDir: '/workspace',
  setup: {
    repos: [
      {
        repoKey: 'sample',
        headSha: input.repository.baseSha,
        install: 'skipped' as const,
        devServerUrl: null,
      },
    ],
  },
};

function fixture() {
  const sandbox = {
    create: jest.fn().mockResolvedValue(box),
    status: jest.fn().mockResolvedValue('running'),
    collect: jest.fn().mockResolvedValue({
      diffs: [],
      evidence: [
        {
          name: 'receipt.json',
          mime: 'application/json',
          bytes: 2,
          content: new TextEncoder().encode('{}'),
        },
      ],
      collection: { complete: true, warnings: [] },
    }),
    destroy: jest.fn().mockResolvedValue(undefined),
    retainDiagnostics: jest.fn().mockResolvedValue(undefined),
  };
  const agent = {
    createClient: jest.fn().mockResolvedValue({}),
    createSession: jest.fn().mockResolvedValue('invocation'),
    promptAgentJson: jest.fn().mockImplementation(() => {
      const trace = currentBugRcaTrace()!;
      const fixture = acpxDiagnosticsFixture(2, {
        analysisId: trace.analysisId,
        traceId: trace.traceId,
      });
      trace.diagnostic(
        fixture.manifest.invocationId,
        Buffer.from(fixture.archive().text),
      );
      return Promise.resolve(
        analysisDelivery('# Root cause\n\nSee observed behavior.'),
      );
    }),
    collectDiagnostics: jest.fn().mockResolvedValue({
      supported: true,
      transferred: true,
      complete: true,
    }),
  };
  const runtime: AnalysisRuntime = { sandbox, agent };
  return { runtime, sandbox, agent };
}

describe('public analysis API', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'rca-analysis-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('runs a caller-supplied repository and archives its report, evidence and ACP session journal', async () => {
    const { runtime, sandbox, agent } = fixture();
    const analyzer = createAnalyzer({ archiveRoot: root, runtime });
    const run = await analyzer.analyze(input);
    expect(sandbox.create).toHaveBeenCalledWith({
      analysisId: run.id,
      repository: input.repository,
      ttlMs: 1_200_000,
      signal: expect.any(AbortSignal),
    });
    expect(
      agent.promptAgentJson.mock.calls[0][2].split('\n').slice(0, 6),
    ).toEqual([
      'Investigate bug SAMPLE-113 using multi-session collaboration',
      '1. Lead: decompose the problem, verify evidence, and synthesize the findings.',
      '2. Information collection: confirm whether logs, traces, and related runtime data are complete and correlatable, and verify the failure context and missing evidence.',
      '3. Classification: determine whether this is a defect and which layer it belongs to; split into independent issues when needed.',
      '4. Root cause analysis: verify the cause against the pinned code revision with checkable evidence.',
      '5. Escape analysis: for confirmed code defects only, analyze why existing verification failed to catch it.',
    ]);
    expect(run).toMatchObject({
      status: 'success',
      result: {
        reportText: '# Root cause\n\nSee observed behavior.',
        verificationStatus: 'pending_review',
      },
    });
    expect(sandbox.destroy).toHaveBeenCalledWith(box.sandboxId);
    expect(
      JSON.parse(await readFile(path.join(root, run.id, 'state.json'), 'utf8')),
    ).toEqual({ ...run, version: rawArchiveVersion });
    const { directory, state } = await readRawRunArchive(root, run.id);
    expect(state).toEqual({ ...run, version: rawArchiveVersion });
    await expect(readRawBugSnapshot(directory, state)).resolves.toMatchObject({
      bugId: input.bugSnapshot.bugId,
      descriptionText: input.bugSnapshot.descriptionText,
    });
    expect(run.evidence.map((item) => item.name)).toEqual(
      expect.arrayContaining([
        'bug-snapshot.json',
        'report.md',
        'evidence-1-receipt.json',
      ]),
    );
    const logs = path.join(root, run.id, 'logs', 'bug-rca', run.id);
    const [traceId] = await readdir(logs);
    expect(await readdir(path.join(logs, traceId))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^model-.*\.jsonl$/)]),
    );
  });

  it('rejects unsafe inputs before starting the sandbox', async () => {
    const { runtime, sandbox } = fixture();
    const analyzer = createAnalyzer({ archiveRoot: root, runtime });
    await expect(
      analyzer.analyze({
        ...input,
        repository: { ...input.repository, repoKey: '../other' },
      }),
    ).rejects.toThrow();
    await expect(
      analyzer.analyze({
        ...input,
        repository: { ...input.repository, gitUrl: 'ext::sh -c ignored' },
      }),
    ).rejects.toThrow();
    await expect(
      analyzer.analyze({ ...input, executionPolicy: undefined as never }),
    ).rejects.toThrow('Invalid execution policy');
    await expect(
      analyzer.analyze({
        ...input,
        bugSnapshot: {
          ...input.bugSnapshot,
          attachments: [
            {
              filename: ' \t',
              mime: 'image/png',
              content: new Uint8Array([1]),
            },
          ],
        },
      }),
    ).rejects.toThrow('filename');
    expect(sandbox.create).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it('archives a bound CI observation and includes it in the host report', async () => {
    const { runtime, sandbox } = fixture();
    const analyzer = createAnalyzer({ archiveRoot: root, runtime });
    const bugSnapshot = {
      ...input.bugSnapshot,
      bugId: 'demo/sample#113',
      serialNumber: '113',
    };
    const workflowReproduction = {
      version: 2,
      repo: 'demo/sample',
      issue: 113,
      commit: input.repository.baseSha,
      runId: '50',
      attempt: '1',
      status: 'observed',
      input: 'blue badge',
      expected: { visible: false },
      actual: { visible: false },
      exitCode: 1,
    } as const;
    await expect(
      analyzer.analyze({
        ...input,
        bugSnapshot,
        workflowReproduction: {
          ...workflowReproduction,
          commit: 'a'.repeat(40),
        },
      }),
    ).rejects.toThrow(/bound to this Issue/);
    expect(sandbox.create).not.toHaveBeenCalled();
    const run = await analyzer.analyze({
      ...input,
      bugSnapshot,
      workflowReproduction,
    });
    expect(run.result?.reportText).toContain('No difference was observed.');
    const file = path.join(
      root,
      run.id,
      'evidence',
      'workflow-reproduction.json',
    );
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(
      workflowReproduction,
    );
  });

  it.each(['archived', 'missing', 'changed'])(
    'publishes consistent report links when the receipt is %s',
    async (state) => {
      const { runtime, sandbox, agent } = fixture();
      const source = 'check-12345678-1234-1234-1234-123456789abc.record.json';
      const original = Buffer.from('{"stdout":"observed"}');
      const sha256 = createHash('sha256').update(original).digest('hex');
      const hostLink = `[Raw receipt](./${source}) · SHA-256 \`${sha256}\``;
      const quoted = `    ${hostLink}`;
      agent.promptAgentJson.mockResolvedValue(
        analysisDelivery(
          `# Bug Root Cause Analysis\n\n${hostLink}\n\n${quoted}\n`,
        ),
      );
      const content = state === 'changed' ? Buffer.from('{}') : original;
      sandbox.collect.mockResolvedValue({
        diffs: [],
        evidence:
          state === 'missing'
            ? []
            : [
                {
                  name: source,
                  mime: 'application/json',
                  bytes: content.length,
                  content,
                },
              ],
        collection: { complete: true, warnings: [] },
      });

      const run = await createAnalyzer({ archiveRoot: root, runtime }).analyze(
        input,
      );
      expect(run.status).toBe('success');
      const evidence = path.join(root, run.id, 'evidence');
      const report = await readFile(path.join(evidence, 'report.md'), 'utf8');
      const workflow = JSON.parse(
        await readFile(path.join(evidence, 'workflow.json'), 'utf8'),
      );
      expect(run.result?.reportText).toBe(report);
      expect(workflow.text).toBe(report);
      expect(report).toContain(quoted);
      const archiveName = 'evidence-1-' + source;
      if (state === 'archived') {
        expect(report).toContain(`[Raw receipt](./${archiveName})`);
        await expect(
          readFile(path.join(evidence, archiveName)),
        ).resolves.toEqual(original);
      } else {
        expect(report).toContain('Raw receipt not archived or hash mismatch');
        expect(report).not.toContain(`[Raw receipt](./${archiveName})`);
      }
    },
  );

  it('cancels the active invocation before collecting diagnostics and destroying its sandbox', async () => {
    const { runtime, agent, sandbox } = fixture();
    const controller = new AbortController();
    const observed: string[] = [];
    agent.promptAgentJson.mockImplementation(
      (_client, _session, _prompt, _purpose, _tools, options) =>
        new Promise((_, reject) => {
          options.target.signal.addEventListener(
            'abort',
            () => {
              observed.push('cancelled');
              reject(new BugRcaAcpxError('REQUEST_FAILED', 'aborted'));
            },
            { once: true },
          );
          controller.abort();
        }),
    );
    sandbox.collect.mockImplementation(() => {
      observed.push('collected');
      return Promise.resolve({ diffs: [], evidence: [] });
    });
    sandbox.destroy.mockImplementation(() => {
      observed.push('destroyed');
      return Promise.resolve();
    });
    const run = await createAnalyzer({ archiveRoot: root, runtime }).analyze(
      input,
      { signal: controller.signal },
    );
    expect(run).toMatchObject({ status: 'cancelled', stopReason: 'CANCELLED' });
    expect(observed).toEqual(['cancelled', 'collected', 'destroyed']);
  });

  it('preserves the report and retains the sandbox when evidence transfer fails', async () => {
    const { runtime, sandbox } = fixture();
    sandbox.collect.mockRejectedValue(new Error('Transfer failed'));
    const run = await createAnalyzer({ archiveRoot: root, runtime }).analyze(
      input,
    );
    expect(run).toMatchObject({
      status: 'failed',
      stage: 'collecting',
      result: { reportText: expect.stringContaining('Root cause') },
    });
    expect(sandbox.retainDiagnostics).toHaveBeenCalledWith(box.sandboxId);
    expect(sandbox.destroy).not.toHaveBeenCalled();
  });
});
