import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  BugRcaTrace,
  bugRcaSpan,
  bugRcaTraceparent,
  currentBugRcaTrace,
} from './trace';

describe('BugRcaTrace', () => {
  it.each(['success', 'failed', 'TIMEOUT', 'CANCELLED'])(
    'keeps the terminal %s snapshot and raw shared material',
    async (outcome) => {
      const trace = new BugRcaTrace(analysisId, root);
      const invocation = '22222222-2222-4222-8222-222222222222';
      const raw = '{"event":"cli.input","input":{"prompt":"live task"}}\n';
      await trace.run(async () => {
        trace.diagnostic(invocation, Buffer.from(raw));
        trace.snapshot(outcome);
        trace.snapshot('running');
      });
      expect(
        JSON.parse(
          readFileSync(path.join(trace.directory, 'snapshot.json'), 'utf8'),
        ),
      ).toMatchObject({ outcome });
      expect(
        readFileSync(
          path.join(trace.directory, `model-${invocation}.jsonl`),
          'utf8',
        ),
      ).toBe(raw);
    },
  );
  it('stores redacted diagnostic bytes separately and rejects path traversal', async () => {
    const trace = new BugRcaTrace(analysisId, root);
    const invocation = '22222222-2222-4222-8222-222222222222';
    await trace.run(async () => {
      trace.diagnostic(
        invocation,
        Buffer.from('{"event":"http.response","status":429}\n'),
      );
      trace.diagnostic(invocation, Buffer.from('{"event":"capture.end"}\n'));
      expect(() => trace.diagnostic('../secret', Buffer.from('x'))).toThrow(
        'Invalid diagnostic',
      );
      expect(() => trace.diagnosticCursor('../secret')).toThrow(
        'Invalid diagnostic',
      );
    });
    const stored = readFileSync(
      path.join(
        root,
        'bug-rca',
        analysisId,
        trace.traceId,
        `model-${invocation}.jsonl`,
      ),
      'utf8',
    );
    expect(stored.split('\n').filter(Boolean)).toHaveLength(2);
  });
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'rca-trace-test-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  function read(trace: BugRcaTrace) {
    const directory = path.join(
      root,
      'bug-rca',
      trace.analysisId,
      trace.traceId,
    );
    const rows = readFileSync(path.join(directory, 'trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const snapshot = JSON.parse(
      readFileSync(path.join(directory, 'snapshot.json'), 'utf8'),
    ) as Record<string, unknown>;
    return { rows, snapshot };
  }
  const analysisId = '11111111-1111-4111-8111-111111111111';

  it('keeps exports disabled without an endpoint and preserves analysis on export rejection', async () => {
    const send = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response('collector unavailable', { status: 503 }),
      );
    const warning = jest.spyOn(console, 'warn').mockImplementation();
    try {
      const disabled = new BugRcaTrace(analysisId, root);
      await expect(disabled.run(async () => 42)).resolves.toBe(42);
      expect(send).not.toHaveBeenCalled();

      const enabled = new BugRcaTrace(analysisId, root, {
        endpoint: 'http://collector.invalid/v1/traces',
      });
      const failure = new Error('original analysis failure');
      await expect(
        enabled.run(async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(send).toHaveBeenCalledTimes(1);
      const directory = path.join(root, 'bug-rca', analysisId, enabled.traceId);
      expect(
        JSON.parse(
          readFileSync(path.join(directory, 'phoenix-status.json'), 'utf8'),
        ),
      ).toMatchObject({ status: 'failed' });
      expect(readdirSync(directory)).toContain('phoenix-export.json');
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
      warning.mockRestore();
    }
  });

  it('protects trace envelope fields from checkpoint and caller metadata', async () => {
    const trace = new BugRcaTrace(analysisId, root);
    await trace.run(async () => {
      trace.event('workflow.checkpoint', {
        checkpointSequence: 1,
        sequence: 1,
        event: 'spoofed',
        traceId: 'spoofed',
        analysisId: 'spoofed',
        timestamp: 'spoofed',
        elapsedMs: -1,
        spanId: 'spoofed',
      });
      trace.event('next');
      trace.snapshot('success');
    });
    const rows = read(trace).rows;
    expect(rows.map((row) => row.sequence)).toEqual(
      rows.map((_, index) => index + 1),
    );
    const saved = rows.find((row) => row.event === 'workflow.checkpoint')!;
    expect(saved).toMatchObject({
      checkpointSequence: 1,
      traceId: trace.traceId,
      analysisId,
    });
    expect(saved.spanId).not.toBe('spoofed');
    expect(saved.timestamp).not.toBe('spoofed');
    expect(Number(saved.elapsedMs)).toBeGreaterThanOrEqual(0);
  });

  it('keeps parent-child spans and distinct traces across concurrent tasks', async () => {
    const a = new BugRcaTrace(analysisId, root);
    const b = new BugRcaTrace(analysisId, root);
    await Promise.all(
      [a, b].map((trace) =>
        trace.run(async () => {
          trace.stage('analyzing');
          await bugRcaSpan('model.prompt', async () => {
            const parent = bugRcaTraceparent()!;
            await bugRcaSpan('agent.http', async () => {
              expect(currentBugRcaTrace()).toBe(trace);
              expect(bugRcaTraceparent()).toMatch(
                new RegExp(`^00-${trace.traceId}-[a-f0-9]{16}-01$`),
              );
              expect(bugRcaTraceparent()).not.toBe(parent);
            });
          });
          trace.snapshot('success');
        }),
      ),
    );
    expect(a.traceId).not.toBe(b.traceId);
    for (const trace of [a, b]) {
      const { rows } = read(trace);
      const model = rows.find(
        (row) => row.event === 'span.start' && row.name === 'model.prompt',
      )!;
      const http = rows.find(
        (row) => row.event === 'span.start' && row.name === 'agent.http',
      )!;
      expect(http.parentSpanId).toBe(model.spanId);
      expect(rows.every((row) => row.traceId === trace.traceId)).toBe(true);
    }
    expect(currentBugRcaTrace()).toBeUndefined();
  });

  it('keeps the terminal snapshot despite late polling after a timeout race', async () => {
    const trace = new BugRcaTrace(analysisId, root);
    await trace.run(async () => {
      trace.stage('analyzing');
      trace.progress('session', { pendingTools: 1, remainingMs: 100 });
      trace.snapshot('TIMEOUT');
      trace.progress('session', { pendingTools: 0, remainingMs: 0 }, true);
      trace.snapshot('running');
    });
    expect(read(trace).snapshot).toMatchObject({
      outcome: 'TIMEOUT',
      stage: 'analyzing',
      sessions: [expect.objectContaining({ pendingTools: 1 })],
    });
    const before = read(trace).rows.length;
    trace.event('late');
    expect(read(trace).rows).toHaveLength(before);
  });

  it('deduplicates polling changes but emits a heartbeat and state transitions', async () => {
    const trace = new BugRcaTrace(analysisId, root);
    await trace.run(async () => {
      trace.stage('analyzing');
      trace.progress('session', { pendingTools: 1, remainingMs: 200 });
      trace.progress('session', { pendingTools: 1, remainingMs: 100 });
      trace.progress('session', { pendingTools: 1, remainingMs: 50 }, true);
      trace.progress('session', { pendingTools: 0, remainingMs: 10 });
      trace.snapshot('success');
    });
    expect(
      read(trace).rows.filter((row) => row.event === 'model.progress'),
    ).toHaveLength(3);
  });

  it('retains error spans without exception messages and cannot escape the log root', async () => {
    const trace = new BugRcaTrace('../secret', root);
    await expect(
      trace.run(() =>
        bugRcaSpan('test', async () => {
          throw new Error('Bearer synthetic-secret');
        }),
      ),
    ).rejects.toThrow('synthetic-secret');
    const folders = readdirSync(path.join(root, 'bug-rca'));
    expect(folders).toHaveLength(1);
    const folder = path.join(root, 'bug-rca', folders[0], trace.traceId);
    const content = readFileSync(path.join(folder, 'trace.jsonl'), 'utf8');
    expect(content).not.toContain('Bearer');
    expect(content).toContain('"outcome":"error"');
  });

  it('does not fail business work on an unwritable log directory and warns once', async () => {
    const blocked = path.join(root, 'file');
    writeFileSync(blocked, 'x');
    const warning = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    try {
      const trace = new BugRcaTrace(analysisId, blocked);
      await expect(
        trace.run(async () => {
          trace.stage('analyzing');
          trace.snapshot('success');
          return 42;
        }),
      ).resolves.toBe(42);
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
    }
  });
});
