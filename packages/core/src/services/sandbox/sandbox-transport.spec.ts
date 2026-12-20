import {
  streamSandboxInvocation,
  SandboxTransportError,
  type SandboxTransportRequest,
  cancelSandboxInvocation,
  collectSandboxDiagnostics,
  createDockerRunnerInvoker,
} from './sandbox-transport';
import {
  DockerCommandError,
  type DockerCommandRemote,
} from './docker-command-remote';
import { posix } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { BugRcaTrace } from '../diagnostics/trace';

const request = (): SandboxTransportRequest => ({
  invocation: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  mode: 'acpx-sessions',
  input: 'PRIVATE PROMPT',
  deadline: Date.now() + 1000,
  transportIdleMs: 20,
  recoveryTimeoutMs: 30,
  signal: new AbortController().signal,
  pollMs: 1,
});
const packet = (cursor: number, data: Buffer, finished = false) => ({
  state: finished ? 'finished' : 'running',
  cursor,
  next: cursor + data.length,
  data: data.toString('base64'),
  eof: true,
  code: finished ? 0 : null,
});
type Payload = { operation: string; cursor?: number; input?: string };
function remote(handler: (payload: Payload) => unknown | Promise<unknown>) {
  const exec = jest
    .fn()
    .mockImplementation(async (argv: string[], options: { stdin: Buffer }) => ({
      stdout: JSON.stringify(
        await handler({
          ...JSON.parse(options.stdin.toString()),
          operation: argv[6],
        } as Payload),
      ),
      stderr: '',
    }));
  return {
    exec,
    value: createDockerRunnerInvoker(
      { dockerBin: 'docker', exec } as unknown as DockerCommandRemote,
      'bug-rca-test',
    ),
  };
}
describe('durable ACP spool transport', () => {
  it('uses a fixed Docker command and sends only invocation data on stdin', async () => {
    const fixture = remote((payload) =>
      payload.operation === 'start'
        ? { accepted: true }
        : packet(0, Buffer.alloc(0), true),
    );
    await streamSandboxInvocation(
      fixture.value,
      request(),
      async () => {},
      () => {},
    );
    const [argv, options] = fixture.exec.mock.calls[0];
    expect(argv).toEqual([
      'docker',
      'exec',
      '-i',
      'bug-rca-test',
      'node',
      '/seed/.rca-runner/runner-cli.cjs',
      'start',
      '--workspace',
      '/workspace',
      '--runtime-modules-dir',
      '/opt/rca/acpx',
    ]);
    expect(JSON.parse(options.stdin.toString())).toEqual({
      invocation: request().invocation,
      mode: request().mode,
      input: request().input,
    });
  });

  it('lists invocations, cancels unfinished ones, and drains diagnostics by byte cursor', async () => {
    const id = request().invocation;
    const root = mkdtempSync(path.join(tmpdir(), 'transport-archive-'));
    const trace = new BugRcaTrace('test', root);
    const rows = Buffer.from('{"event":"capture.end"}\n');
    const calls: Payload[] = [];
    const fixture = remote((payload) => {
      calls.push(payload);
      switch (payload.operation) {
        case 'list-diagnostics':
          return [{ id, finished: false }];
        case 'cancel':
          return { cancelled: true };
        case 'diagnostics': {
          const cursor = payload.cursor!;
          const next = cursor === 0 ? 5 : rows.length;
          return {
            available: true,
            cursor,
            next,
            eof: next === rows.length,
            data: rows.subarray(cursor, next).toString('base64'),
            captureStatus: { complete: true, truncated: false, failed: false },
          };
        }
        default:
          throw Error('Unexpected command');
      }
    });
    try {
      await expect(
        trace.run(() => collectSandboxDiagnostics(fixture.value)),
      ).resolves.toEqual({
        supported: true,
        complete: true,
        transferred: true,
        invocations: 1,
        bytes: rows.length,
      });
      expect(calls.map(({ operation, cursor }) => [operation, cursor])).toEqual(
        [
          ['list-diagnostics', undefined],
          ['cancel', undefined],
          ['diagnostics', 0],
          ['diagnostics', 5],
        ],
      );
      expect(fixture.exec.mock.calls.map(([argv]) => argv[5])).toEqual(
        Array(4).fill('/seed/.rca-runner/runner-cli.cjs'),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([false, true])(
    'piggybacks diagnostic bytes without extra calls; persistence failure is best effort (%s)',
    async (fail) => {
      const root = mkdtempSync(
        posix.join(tmpdir().replace(/\\/g, '/'), 'transport-diagnostics-'),
      );
      const trace = new BugRcaTrace('test', root);
      const diagnostic = Buffer.from(
        '{"event":"cli.input","input":{"prompt":"hello"}}\n',
      );
      const writer = jest.spyOn(trace, 'diagnostic');
      if (fail)
        writer.mockImplementation(() => {
          throw Error('disk unavailable');
        });
      const connection = remote((p) =>
        p.operation === 'start'
          ? { accepted: true }
          : {
              ...packet(0, Buffer.alloc(0), true),
              diagnostic: {
                cursor: 0,
                next: diagnostic.length,
                data: diagnostic.toString('base64'),
              },
            },
      );
      try {
        await trace.run(async () => {
          await expect(
            streamSandboxInvocation(
              connection.value,
              request(),
              async () => undefined,
              () => undefined,
            ),
          ).resolves.toBe(0);
        });
        expect(writer).toHaveBeenCalledWith(request().invocation, diagnostic);
        expect(connection.exec).toHaveBeenCalledTimes(2);
        expect(
          JSON.parse(connection.exec.mock.calls[1][1].stdin.toString())
            .diagnosticCursor,
        ).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it.each([
    'No such container: bug-rca-test',
    'Container bug-rca-test is not running',
  ])(
    'reports missing/stopped sandbox without spending the Docker recovery budget: %s',
    async (stderr) => {
      const connection = remote((p) => {
        if (p.operation === 'start') return { accepted: true };
        throw new DockerCommandError(
          'PRIVATE transport detail',
          1,
          '',
          stderr,
          'command',
        );
      });
      await expect(
        streamSandboxInvocation(
          connection.value,
          request(),
          async () => undefined,
          () => undefined,
        ),
      ).rejects.toMatchObject({
        reason: 'sandbox_unavailable',
        message: 'sandbox no longer running',
      });
      expect(connection.exec).toHaveBeenCalledTimes(2);
    },
  );
  it.each([true, false])(
    'requires a positive cancellation acknowledgement (%s)',
    async (cancelled) => {
      const connection = remote(() => ({ cancelled }));
      const result = cancelSandboxInvocation(
        connection.value,
        request().invocation,
      );
      if (cancelled) await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toBeInstanceOf(SandboxTransportError);
      const payload = JSON.parse(
        connection.exec.mock.calls[0][1].stdin.toString(),
      ) as Payload;
      expect(connection.exec.mock.calls[0][0][6]).toBe('cancel');
      expect(payload).toEqual({ invocation: request().invocation });
      expect(payload.input).toBeUndefined();
    },
  );
  it('recovers at the same byte cursor without restarting or repeating UTF-8 bytes', async () => {
    // This exercises cursor recovery, not wall-clock expiry (covered separately).
    // Coverage workers may be descheduled longer than the 30ms failure budget.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const bytes = Buffer.from('中文\nfinal'),
        chunks: Buffer[] = [],
        states: string[] = [],
        cursors: number[] = [];
      let reads = 0;
      const connection = remote((p) => {
        if (p.operation === 'start') return { accepted: true };
        cursors.push(p.cursor!);
        if (++reads === 1) return packet(0, bytes.subarray(0, 1));
        if (reads === 2) throw new Error('ECONNRESET PRIVATE');
        return packet(1, bytes.subarray(1), true);
      });
      await expect(
        streamSandboxInvocation(
          connection.value,
          request(),
          async (b) => {
            chunks.push(b);
          },
          (s) => states.push(s),
        ),
      ).resolves.toBe(0);
      expect(Buffer.concat(chunks).toString()).toBe('中文\nfinal');
      expect(cursors).toEqual([0, 1, 1]);
      expect(
        connection.exec.mock.calls.filter(([argv]) => argv[6] === 'start'),
      ).toHaveLength(1);
      expect(states).toEqual(['connected', 'recovering', 'recovered']);
      expect(JSON.stringify(states)).not.toContain('PRIVATE');
    } finally {
      clock.mockRestore();
    }
  });
  it('persists safe per-attempt Docker diagnostics across a lost start and repeated read failures', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'transport-failures-'));
    const trace = new BugRcaTrace('test', root);
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const dockerError = (
      kind: DockerCommandError['kind'],
      code: number | null,
    ) =>
      new DockerCommandError(
        'PRIVATE message',
        code,
        'PRIVATE stdout',
        'PRIVATE stderr',
        kind,
      );
    const readErrors = [
      dockerError('timeout', null),
      dockerError('command', 1),
      Error('PRIVATE unknown'),
    ];
    const connection = remote(({ operation, cursor }) => {
      if (operation === 'start') {
        now += 17;
        throw dockerError('transport', 255);
      }
      if (cursor === 0) return packet(0, Buffer.from('a'));
      const error = readErrors.shift();
      if (error) {
        now += 7;
        throw error;
      }
      return packet(1, Buffer.from('b'), true);
    });
    try {
      const result: Buffer[] = [];
      await trace.run(() =>
        streamSandboxInvocation(
          connection.value,
          request(),
          async (bytes) => {
            result.push(bytes);
          },
          () => {},
        ),
      );
      expect(Buffer.concat(result).toString()).toBe('ab');
      expect(connection.exec).toHaveBeenCalledTimes(6);
      const raw = readFileSync(
        path.join(trace.directory, 'trace.jsonl'),
        'utf8',
      );
      expect(raw).not.toContain('PRIVATE');
      const failures = raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((row) => row.event === 'cli.transport_attempt_failed');
      expect(
        failures.map((row) => [
          row.operation,
          row.cursor,
          row.kind,
          row.exitCode,
          row.durationMs,
        ]),
      ).toEqual([
        ['start', 0, 'transport', 255, 17],
        ['read', 1, 'timeout', null, 7],
        ['read', 1, 'command', 1, 7],
        ['read', 1, 'unknown', null, 7],
      ]);
    } finally {
      clock.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(['acpx-sessions', 'acpx-screenshot'] as const)(
    'handles a lost start acknowledgement without resending input (mode=%s)',
    async (mode) => {
      const connection = remote((p) => {
        if (p.operation === 'start')
          throw new Error('ack connection reset after launch');
        return packet(0, Buffer.from('result'), true);
      });
      const data: Buffer[] = [];
      await streamSandboxInvocation(
        connection.value,
        { ...request(), mode },
        async (b) => {
          data.push(b);
        },
        () => undefined,
      );
      expect(connection.exec).toHaveBeenCalledTimes(2);
      expect(Buffer.concat(data).toString()).toBe('result');
      const started = JSON.parse(
        connection.exec.mock.calls[0][1].stdin.toString(),
      ) as Record<string, unknown>;
      expect(started.mode).toBe(mode);
      expect(Object.keys(started).sort()).toEqual([
        'input',
        'invocation',
        'mode',
      ]);
    },
  );
  it('fails within its recovery budget instead of local heartbeats hiding a lost connection', async () => {
    const connection = remote((p) => {
      if (p.operation === 'start') return { accepted: true };
      throw new Error('offline');
    });
    await expect(
      streamSandboxInvocation(
        connection.value,
        { ...request(), recoveryTimeoutMs: 5 },
        async () => undefined,
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(SandboxTransportError);
  });
  it.each([
    { state: 'lost' },
    { state: 'missing' },
    { protocolError: true },
    { ...packet(0, Buffer.alloc(0)), next: -1 },
    { ...packet(0, Buffer.alloc(0)), cursor: 5 },
    { ...packet(0, Buffer.alloc(0)), next: 2, data: 'YQ==' },
    { ...packet(0, Buffer.alloc(0)), data: 'x' },
    { ...packet(0, Buffer.alloc(0), true), code: 256 },
  ])('rejects a gone process or invalid cursor/packet %#', async (value) => {
    const connection = remote((p) =>
      p.operation === 'start' ? { accepted: true } : value,
    );
    await expect(
      streamSandboxInvocation(
        connection.value,
        request(),
        async () => undefined,
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(SandboxTransportError);
    expect(connection.exec).toHaveBeenCalledTimes(2);
  });
  it('awaits consumption and propagates checkpoint failures without re-reading the chunk', async () => {
    const connection = remote((p) =>
      p.operation === 'start'
        ? { accepted: true }
        : packet(0, Buffer.from('one'), true),
    );
    await expect(
      streamSandboxInvocation(
        connection.value,
        request(),
        () => Promise.reject(new Error('checkpoint failed')),
        () => undefined,
      ),
    ).rejects.toThrow('checkpoint failed');
    expect(connection.exec).toHaveBeenCalledTimes(2);
  });
  it('reports remote idle liveness while allowing a healthy long model turn', async () => {
    let reads = 0;
    const states: string[] = [];
    const connection = remote(async (p) => {
      if (p.operation === 'start') return { accepted: true };
      await new Promise((resolve) => setTimeout(resolve, 3));
      return ++reads === 2
        ? packet(0, Buffer.from('result'), true)
        : packet(0, Buffer.alloc(0));
    });
    await expect(
      streamSandboxInvocation(
        connection.value,
        { ...request(), transportIdleMs: 1 },
        async () => undefined,
        (state) => states.push(state),
      ),
    ).resolves.toBe(0);
    expect(states).toContain('idle');
    expect(states.at(-1)).toBe('connected');
  });
  it('does not overwrite completed transport with idle when the clock advances between packet callbacks', async () => {
    let now = Date.now(),
      reads = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => (now += 5));
    const states: string[] = [];
    try {
      const connection = remote((p) =>
        p.operation === 'start'
          ? { accepted: true }
          : ++reads === 2
            ? packet(0, Buffer.from('result'), true)
            : packet(0, Buffer.alloc(0)),
      );
      await expect(
        streamSandboxInvocation(
          connection.value,
          { ...request(), transportIdleMs: 1 },
          async () => undefined,
          (state) => states.push(state),
        ),
      ).resolves.toBe(0);
      expect(states).toContain('idle');
      expect(states.at(-1)).toBe('connected');
    } finally {
      clock.mockRestore();
    }
  });
});
