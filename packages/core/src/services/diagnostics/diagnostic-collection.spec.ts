import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { collectSandboxDiagnostics } from '../sandbox/sandbox-transport';
import { BugRcaTrace } from './trace';

describe('diagnostic archive before sandbox cleanup', () => {
  it.each(['invocation', 'archive'] as const)(
    'preserves the %s byte limit and allows EOF checks at the limit',
    async (limit) => {
      const trace = new BugRcaTrace(analysisId, root);
      const ids = [
        invocation,
        '33333333-3333-4333-8333-333333333333',
        '44444444-4444-4444-8444-444444444444',
      ];
      const selected = limit === 'invocation' ? ids.slice(0, 1) : ids;
      jest
        .spyOn(trace, 'diagnosticCursor')
        .mockImplementation((id) => (id === ids[2] ? 0 : 64 * 1024 * 1024));
      const persist = jest
        .spyOn(trace, 'diagnostic')
        .mockImplementation(() => {});
      const exec = jest
        .fn()
        .mockResolvedValueOnce({
          stdout: JSON.stringify(
            selected.map((id) => ({ id, finished: true })),
          ),
        })
        .mockImplementation(async (_operation, stdin: Buffer) => {
          const request = JSON.parse(stdin.toString()) as {
            invocation: string;
            cursor: number;
          };
          const overflow = request.invocation === selected.at(-1);
          const data = overflow ? Buffer.from('x') : Buffer.alloc(0);
          return {
            stdout: JSON.stringify({
              available: true,
              cursor: request.cursor,
              next: request.cursor + data.length,
              data: data.toString('base64'),
              eof: true,
              captureStatus: {
                complete: true,
                truncated: false,
                failed: false,
              },
            }),
          };
        });
      const result = await trace.run(() =>
        collectSandboxDiagnostics({ execRunner: exec }),
      );
      expect(result).toMatchObject({
        transferred: false,
        complete: false,
        invocations: selected.length - 1,
      });
      expect(persist.mock.calls.every(([, data]) => data.length === 0)).toBe(
        true,
      );
    },
  );

  it('finishes another invocation after the first capture has reached its own limit', async () => {
    const trace = new BugRcaTrace(analysisId, root);
    const second = '33333333-3333-4333-8333-333333333333';
    const firstBytes = 67108789;
    const secondBytes = 6703962;
    const remaining = Buffer.from('{"event":"capture.end"}\n');
    jest
      .spyOn(trace, 'diagnosticCursor')
      .mockImplementation((id) =>
        id === invocation ? firstBytes : secondBytes,
      );
    const persist = jest
      .spyOn(trace, 'diagnostic')
      .mockImplementation(() => {});
    const exec = jest
      .fn()
      .mockResolvedValueOnce({
        stdout: JSON.stringify([
          { id: invocation, finished: true },
          { id: second, finished: true },
        ]),
      })
      .mockImplementation(async (_operation, stdin: Buffer) => {
        const request = JSON.parse(stdin.toString()) as {
          invocation: string;
          cursor: number;
        };
        const first = request.invocation === invocation;
        expect(request.cursor).toBe(first ? firstBytes : secondBytes);
        const data = first ? Buffer.alloc(0) : remaining;
        return {
          stdout: JSON.stringify({
            available: true,
            cursor: request.cursor,
            next: request.cursor + data.length,
            data: data.toString('base64'),
            eof: true,
            captureStatus: {
              complete: !first,
              truncated: first,
              failed: false,
            },
          }),
        };
      });
    const result = await trace.run(() =>
      collectSandboxDiagnostics({ execRunner: exec }),
    );
    expect(result).toMatchObject({
      transferred: true,
      complete: false,
      invocations: 2,
      bytes: firstBytes + secondBytes + remaining.length,
    });
    expect(persist).toHaveBeenCalledWith(second, remaining);
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('resumes a partially copied JSONL record from its exact byte cursor', async () => {
    const trace = new BugRcaTrace(analysisId, root);
    const data = Buffer.from('{"event":"http.response","body":"多字节"}\n');
    trace.diagnostic(invocation, data.subarray(0, 20));
    const exec = jest
      .fn()
      .mockResolvedValueOnce({
        stdout: JSON.stringify([{ id: invocation, finished: true }]),
      })
      .mockImplementationOnce((_operation, stdin: Buffer) => {
        expect(JSON.parse(stdin.toString()).cursor).toBe(20);
        return Promise.resolve({
          stdout: JSON.stringify({
            available: true,
            cursor: 20,
            next: data.length,
            data: data.subarray(20).toString('base64'),
            eof: true,
            captureStatus: { complete: true, truncated: false, failed: false },
          }),
        });
      });
    const result = await trace.run(() =>
      collectSandboxDiagnostics({ execRunner: exec }),
    );
    expect(result).toMatchObject({
      transferred: true,
      complete: true,
      bytes: data.length,
    });
    expect(
      readFileSync(
        path.join(
          root,
          'bug-rca',
          analysisId,
          trace.traceId,
          `model-${invocation}.jsonl`,
        ),
      ),
    ).toEqual(data);
  });

  it('copies a multi-megabyte invocation in a single request and keeps capture limits separate from transfer success', async () => {
    const trace = new BugRcaTrace(analysisId, root);
    const data = Buffer.from(
      JSON.stringify({
        event: 'cli.event',
        data: 'x'.repeat(3 * 1024 * 1024),
      }) + '\n',
    );
    const exec = jest
      .fn()
      .mockResolvedValueOnce({
        stdout: JSON.stringify([{ id: invocation, finished: true }]),
      })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          available: true,
          cursor: 0,
          next: data.length,
          data: data.toString('base64'),
          eof: true,
          captureStatus: { complete: false, truncated: true, failed: false },
        }),
      });
    expect(
      await trace.run(() => collectSandboxDiagnostics({ execRunner: exec })),
    ).toMatchObject({ transferred: true, complete: false });
    expect(exec).toHaveBeenCalledTimes(2);
  });
  const invocation = '22222222-2222-4222-8222-222222222222',
    analysisId = '11111111-1111-4111-8111-111111111111';
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'rca-archive-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  it.each([true, false])(
    'preserves diagnostic chunks and reports archive completeness (%s)',
    async (complete) => {
      const trace = new BugRcaTrace(analysisId, root),
        data = Buffer.from('{"event":"http.response","status":429}\n');
      const exec = jest
        .fn()
        .mockResolvedValueOnce({
          stdout: JSON.stringify([{ id: invocation, finished: true }]),
        })
        .mockResolvedValueOnce({
          stdout: JSON.stringify({
            available: true,
            cursor: 0,
            next: data.length,
            data: data.toString('base64'),
            eof: true,
            captureStatus: { complete, truncated: false, failed: false },
          }),
        });
      const result = await trace.run(() =>
        collectSandboxDiagnostics({ execRunner: exec }),
      );
      expect(result).toMatchObject({
        complete,
        invocations: 1,
        bytes: data.length,
      });
      expect(
        readFileSync(
          path.join(
            root,
            'bug-rca',
            analysisId,
            trace.traceId,
            `model-${invocation}.jsonl`,
          ),
        ),
      ).toEqual(data);
    },
  );
  it('reports missing logs as incomplete and rejects malformed byte cursors', async () => {
    const trace = new BugRcaTrace(analysisId, root);
    const exec = jest
      .fn()
      .mockResolvedValueOnce({
        stdout: JSON.stringify([{ id: invocation, finished: true }]),
      })
      .mockResolvedValueOnce({ stdout: '{"available":false}' });
    const invoker = { execRunner: exec };
    expect(
      await trace.run(() => collectSandboxDiagnostics(invoker)),
    ).toMatchObject({ complete: false });
    exec
      .mockResolvedValueOnce({
        stdout: JSON.stringify([{ id: invocation, finished: true }]),
      })
      .mockResolvedValueOnce({
        stdout:
          '{"available":true,"cursor":0,"next":4,"data":"eA==","eof":true}',
      });
    await expect(
      trace.run(() => collectSandboxDiagnostics(invoker)),
    ).rejects.toThrow('byte count');
  });
});
