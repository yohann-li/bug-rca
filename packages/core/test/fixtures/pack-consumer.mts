import {
  createAnalyzer,
  type AnalysisInput,
  type AnalysisRuntime,
} from '@bug-rca/core';
import { rawArchiveVersion, readRawRunArchive } from '@bug-rca/core/archive';

type Client = { allocation: symbol };
const allocation = Symbol('external client');
const runtime = {
  sandbox: {
    create: async () => ({ sandboxId: 'bug-rca-test', workspaceDir: '/workspace', setup: { repos: [] } }),
    status: async () => 'running',
    collect: async () => ({
      diffs: [],
      evidence: [{ name: 'receipt.json', mime: 'application/json', bytes: 2, content: new Uint8Array([123, 125]) }],
    }),
    destroy: async () => {},
  },
  agent: {
    createClient: async () => ({ allocation }),
    createSession: async (client, title) => {
      if (client.allocation !== allocation) throw new Error('Unexpected client');
      return title;
    },
    promptAgentJson: async (client, _session, _prompt, _context, _tools, options) => {
      if (client.allocation !== allocation) throw new Error('Unexpected client');
      const image = options.files?.[0];
      if (image?.content[0] === 137) {
        return { screenshots: [{ filename: image.filename, text: 'Screenshot observed' }] };
      }
      return {
        text: '# Report',
        evidenceReview: {
          sessionId: _session, turnId: 'sample-turn',
          items: [{ id: 'one', classification: 'pending', observation: 'Example observation',
            basis: 'More evidence needed', references: [], causality: { status: 'pending' } }],
        },
      };
    },
    collectDiagnostics: async () => ({ supported: true, complete: true, transferred: true }),
  },
} satisfies AnalysisRuntime<Client>;

const input: AnalysisInput = {
  bugSnapshot: {
    bugId: 'unique-1',
    serialNumber: 'TEST-1',
    subject: 'Bug',
    descriptionText: 'Repro',
    attachments: [{ filename: 'screen.png', mime: 'image/png', content: new Uint8Array([137]) }],
  },
  repository: { repoKey: 'sample', gitUrl: 'https://example.invalid/sample.git', branch: 'main', baseSha: 'a'.repeat(40) },
  executionPolicy: {
    enforcement: 'recorded', maxCheckMs: 500,
  },
};

const run = await createAnalyzer({ archiveRoot: './archive', runtime }).analyze(input);
if (run.status !== 'success' || run.result?.reportText !== '# Report' ||
    run.screenshots[0]?.status !== 'described') throw new Error('Analysis output is incomplete');
const { state } = await readRawRunArchive('./archive', run.id);
if (state.result?.evidenceReview?.items[0]?.classification !== 'pending') throw new Error('Missing review');
if (state.version !== rawArchiveVersion || state.id !== run.id) throw new Error('Invalid raw archive');
console.log(JSON.stringify({ id: run.id }));
