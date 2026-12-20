import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  readWorkflowReproduction,
  workflowMismatch,
  workflowReproductionReport,
  type WorkflowReproductionReceipt,
} from './ci-reproduction.cjs';

const binding = {
  repo: 'example/project',
  issue: 4,
  commit: 'a'.repeat(40),
  runId: '30',
  attempt: '2',
};

const observed = {
  version: 2,
  ...binding,
  status: 'observed',
  input: 'blue badge',
  expected: { badge: 'hidden' },
  actual: { badge: 'visible', runtime: 'python' },
  exitCode: 1,
} satisfies WorkflowReproductionReceipt;

let directory: string;
let file: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'bug-rca-ci-receipt-'));
  file = path.join(directory, 'receipt.json');
});
afterEach(async () => rm(directory, { recursive: true, force: true }));

async function read(value: unknown) {
  await writeFile(file, JSON.stringify(value));
  return readWorkflowReproduction(file, directory, binding);
}

it('classifies complete observations independently of process exit', async () => {
  expect(await read(observed)).toEqual(observed);
  expect(workflowMismatch(observed)).toBe(true);
  const equal = { ...observed, actual: { badge: 'hidden', runtime: 'python' } };
  expect(await read(equal)).toEqual(equal);
  expect(workflowMismatch(equal)).toBe(false);
  expect(workflowReproductionReport(equal)).toContain(
    'No difference was observed.',
  );
  await expect(read({ ...observed, actual: undefined })).rejects.toThrow();
  await expect(
    read({ ...observed, actual: { runtime: 'python' } }),
  ).rejects.toThrow();
});

it.each([
  ['preparation_failed', 'Project preparation failed.'],
  ['not_executed', 'The reproduction did not run.'],
  [
    'execution_failed',
    'Execution produced no complete structured observation.',
  ],
] as const)(
  'preserves the %s outcome without difference evidence',
  async (status, message) => {
    const receipt = {
      version: 2,
      ...binding,
      status,
      reason: 'Fixture outcome',
    };
    expect(await read(receipt)).toEqual(receipt);
    expect(workflowMismatch(receipt)).toBe(false);
    expect(workflowReproductionReport(receipt)).toContain(message);
    await expect(
      read({ ...receipt, actual: observed.actual }),
    ).rejects.toThrow();
  },
);

it('rejects wrong identity, stale versions and unsafe file boundaries', async () => {
  await expect(
    readWorkflowReproduction('', undefined, binding),
  ).resolves.toBeUndefined();
  for (const overrides of [
    { repo: 'example/other' },
    { issue: 5 },
    { commit: 'b'.repeat(40) },
    { runId: '31' },
    { attempt: '1' },
    { version: 1 },
    { attempt: 2 },
  ])
    await expect(read({ ...observed, ...overrides })).rejects.toThrow(
      /bound to this Issue/,
    );
  await read(observed);
  const nested = path.join(directory, 'nested');
  await mkdir(nested);
  await expect(
    readWorkflowReproduction(
      path.join(nested, 'receipt.json'),
      directory,
      binding,
    ),
  ).rejects.toThrow(/directly in RUNNER_TEMP/);
});

it('linux-only rejects hard-linked workflow receipts', async () => {
  await read(observed);
  await link(file, path.join(directory, 'second-link.json'));
  await expect(
    readWorkflowReproduction(file, directory, binding),
  ).rejects.toThrow(/bounded regular file/);
});
