import { readFile } from 'node:fs/promises';
import { createAnalyzer } from '@bug-rca/core';

const [inputFile, archiveRoot] = process.argv.slice(2);
if (!inputFile || !archiveRoot || process.argv.length !== 4) {
  throw new Error('Usage: node examples/analyze.mjs <input.json> <archive-root>');
}

const input = JSON.parse(await readFile(inputFile, 'utf8'));
const config = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name.startsWith('BUG_RCA_')),
);
const run = await createAnalyzer({ archiveRoot, config }).analyze(input);
console.log(JSON.stringify({
  id: run.id,
  status: run.status,
  stopReason: run.stopReason,
  errorMessage: run.errorMessage,
}, null, 2));
if (run.status !== 'success') process.exitCode = 1;
