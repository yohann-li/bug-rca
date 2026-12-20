import { readFile } from 'node:fs/promises';
import { createAnalyzer } from '@bug-rca/core';

const archiveRoot = process.argv[2];
if (!archiveRoot || process.argv.length !== 3) {
  throw new Error('Usage: node examples/offline.mjs <archive-root>');
}

const input = JSON.parse(await readFile(new URL('./analysis-input.json', import.meta.url), 'utf8'));
const runtime = {
  sandbox: {
    async create() {
      return { sandboxId: 'offline-demo', workspaceDir: '/workspace', setup: { repos: [] } };
    },
    async status() { return 'running'; },
    async collect() { return { diffs: [], evidence: [] }; },
    async destroy() {},
  },
  agent: {
    async createClient() { return {}; },
    async createSession() { return 'offline-invocation'; },
    async promptAgentJson() {
      return {
        text: '# Offline Example Report\n\nThis run uses synthetic input and a local test runtime.',
        evidenceReview: {
          sessionId: 'offline-invocation', turnId: 'demo-turn',
          items: [{ id: 'demo', classification: 'pending', observation: 'Synthetic input',
            basis: 'No live investigation in this example', references: [], causality: { status: 'pending' } }],
        },
      };
    },
    async collectDiagnostics() { return { supported: false, complete: false, transferred: false }; },
  },
};

const run = await createAnalyzer({ archiveRoot, runtime }).analyze(input);
console.log(JSON.stringify({ id: run.id, status: run.status, report: run.result?.reportText }, null, 2));
if (run.status !== 'success') process.exitCode = 1;
