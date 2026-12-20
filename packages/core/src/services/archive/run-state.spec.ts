import type { AnalysisRun } from '../analysis/analysis.types';
import {
  parseRunState,
  rawArchiveVersion,
  serializeRunState,
} from './run-state';

const run: AnalysisRun = {
  id: '11111111-1111-4111-8111-111111111111',
  bugId: 'bug-1',
  serialNumber: 'BUG-1',
  subject: 'Fixture',
  contentHash: 'a'.repeat(64),
  repoVersions: [{ repoKey: 'fixture', baseSha: 'b'.repeat(40) }],
  status: 'running',
  stage: 'preparing',
  stopReason: null,
  errorMessage: null,
  screenshots: [],
  result: null,
  warnings: [],
  debugDiff: null,
  debugDiffTruncated: false,
  evidence: [],
  sandboxId: null,
  startedAt: 1,
  finishedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

it('round trips running and terminal partial archives through the writer and reader', () => {
  const partialRuns: AnalysisRun[] = [
    run,
    { ...run, status: 'failed', finishedAt: 2, stopReason: 'TIMEOUT' },
    { ...run, status: 'cancelled', finishedAt: 2, stopReason: 'CANCELLED' },
  ];
  for (const input of partialRuns) {
    expect(
      parseRunState(JSON.parse(serializeRunState(input)), input.id),
    ).toEqual({
      ...input,
      version: rawArchiveVersion,
    });
  }
});

it.each([
  { status: 'success', stage: 'done', finishedAt: 2 },
  { status: 'failed', stopReason: 'TIMEOUT' },
  { status: 'cancelled', stopReason: 'TIMEOUT', finishedAt: 2 },
  { status: 'running', finishedAt: 2 },
])(
  'rejects contradictory run status fields at both boundaries: %j',
  (changes) => {
    const invalid = { ...run, ...changes } as AnalysisRun;
    expect(() => serializeRunState(invalid)).toThrow(
      'Invalid raw run state format',
    );
    expect(() =>
      parseRunState({ ...invalid, version: rawArchiveVersion }, run.id),
    ).toThrow('Invalid raw run state format');
  },
);

it('rejects unversioned archives and states without a snapshot digest', () => {
  expect(() => parseRunState(run, run.id)).toThrow(
    'Unsupported raw run archive version',
  );
  expect(() =>
    parseRunState(
      { ...run, version: rawArchiveVersion, contentHash: '' },
      run.id,
    ),
  ).toThrow('Invalid raw run state format');
});
