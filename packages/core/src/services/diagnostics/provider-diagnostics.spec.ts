import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fiveSessionFixture as fiveSessions } from '../../../test/helpers/acpx-diagnostics-fixture';

type Proxy = {
  baseUrl: string;
  status: () => Record<string, boolean>;
  stop: () => void;
  record: (row: unknown) => void;
  addSecret: (value: string) => void;
  textStream: (
    event: string,
    fields?: Record<string, unknown>,
  ) => {
    add: (chunk: Buffer) => void;
    end: () => void;
  };
};
describe('provider wire diagnostics', () => {
  let directory: string, upstream: Server, proxy: Proxy;
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'rca-provider-'));
  });
  afterEach(async () => {
    proxy?.stop();
    if (upstream) {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const { startProviderDiagnostics } = createRequire(__filename)(
    '../runtime/provider-diagnostics.cjs',
  ) as {
    startProviderDiagnostics: (
      dir: string,
      options?: { journalFile?: string; buffer?: typeof Buffer },
    ) => Promise<Proxy>;
  };
  async function start(options?: {
    journalFile?: string;
    buffer?: typeof Buffer;
  }) {
    proxy = await startProviderDiagnostics(directory, options);
  }
  const rows = () =>
    readFileSync(path.join(directory, 'diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  it('redacts registered secrets and bearer tokens without a network proxy', async () => {
    const requests = jest.fn();
    upstream = createServer(requests);
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    await start();
    proxy.addSecret('local-initial-token');
    proxy.addSecret('control-channel-secret');
    proxy.addSecret('local-refreshed-token');
    proxy.record({
      event: 'acp.event',
      data: {
        message:
          'Using local-initial-token local-refreshed-token control-channel-secret Bearer hdr-token',
      },
    });
    proxy.stop();
    const stored = rows();
    expect(stored[0]).toMatchObject({
      event: 'capture.start',
      mode: 'acp',
    });
    expect(stored[1]).toMatchObject({
      event: 'acp.event',
      data: {
        message: 'Using [REDACTED] [REDACTED] [REDACTED] Bearer [REDACTED]',
      },
    });
    expect(stored.at(-1)).toMatchObject({
      event: 'capture.end',
      overflow: false,
      failed: false,
    });
    expect(
      JSON.parse(
        readFileSync(path.join(directory, 'capture-status.json'), 'utf8'),
      ),
    ).toEqual({ complete: true, truncated: false, failed: false });
    expect(requests).not.toHaveBeenCalled();
  });
  it('supports custom journalFile, exposes status(), and rejects unsafe journal names', async () => {
    await expect(
      startProviderDiagnostics(directory, { journalFile: '../escape.jsonl' }),
    ).rejects.toThrow('Invalid diagnostics journal filename');
    await start({ journalFile: 'model-1234.jsonl' });
    proxy.addSecret('secret-token-xyz');
    proxy.record({
      event: 'acp.event',
      data: { token: 'secret-token-xyz' },
    });
    expect(proxy.status()).toEqual({
      complete: true,
      truncated: false,
      failed: false,
    });
    proxy.stop();
    const lines = readFileSync(path.join(directory, 'model-1234.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, any>);
    expect(lines[1].data.token).toBe('[REDACTED]');
    expect(lines.at(-1).event).toBe('capture.end');
  });
  it('records status write failure', async () => {
    await start();
    rmSync(path.join(directory, 'capture-status.json'));
    mkdirSync(path.join(directory, 'capture-status.json'));
    proxy.stop();
    expect(proxy.status().failed).toBe(true);
    expect(proxy.status().complete).toBe(false);
  });
  it('preserves exact nested JSON stdin bytes and final newline while still redacting nested credentials', async () => {
    upstream = createServer((_request, response) => response.end());
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    await start();
    proxy.addSecret('dynamic-control-secret');
    const input =
      '{ "type": "user", "message": { "role": "user", "content": "Read trusted instructions" } }\n';
    proxy.record({ event: 'native.input', content: input });
    proxy.record({
      event: 'private.input',
      content: '{ "nested": { "token": "private-credential" } }\n',
    });
    proxy.record({ event: 'acp.event', data: 'data dynamic-control-secret' });
    proxy.stop();
    expect(rows().find((r) => r.event === 'native.input')?.content).toBe(input);
    expect(
      JSON.parse(
        String(rows().find((r) => r.event === 'private.input')?.content),
      ),
    ).toEqual({ nested: { token: '[REDACTED]' } });
    expect(JSON.stringify(rows())).not.toContain('private-credential');
    expect(JSON.stringify(rows())).not.toContain('dynamic-control-secret');
  });
  it('still truncates native records at the total invocation budget', async () => {
    upstream = createServer((_request, response) => response.end());
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    const countedBuffer = new Proxy(Buffer, {
      get(target, key) {
        if (key === 'byteLength')
          return (value: string) =>
            value.includes('"event":"native.budget-test"')
              ? 64 * 1024 * 1024
              : Buffer.byteLength(value);
        return Reflect.get(target, key);
      },
    });
    await start({ buffer: countedBuffer });
    proxy.record({ event: 'native.budget-test' });
    proxy.record({ event: 'sessions.manifest', data: 'after total limit' });
    proxy.stop();
    expect(rows().at(-1)).toEqual({
      event: 'capture.truncated',
      reason: '64MiB invocation limit',
    });
    expect(
      rows().some(
        (row) =>
          row.event === 'native.budget-test' ||
          row.event === 'sessions.manifest',
      ),
    ).toBe(false);
    expect(
      JSON.parse(
        readFileSync(path.join(directory, 'capture-status.json'), 'utf8'),
      ),
    ).toEqual({ complete: false, truncated: true, failed: false });
  });
  it('retains all native identities without a network proxy', async () => {
    await start();
    expect(proxy.baseUrl).toBeUndefined();
    for (const record of fiveSessions.records) proxy.record(record);
    proxy.stop();
    expect(rows()).toEqual(
      expect.arrayContaining(
        fiveSessions.records.map((record) => expect.objectContaining(record)),
      ),
    );
  });
  it('preserves UTF-8 and redacts credentials split across chunks; stop flushes stderr without a newline', async () => {
    upstream = createServer((_request, response) => response.end());
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    await start();
    const stream = proxy.textStream('cli.stderr_stream', {
      sessionId: 'original-session',
    });
    proxy.addSecret('synthetic-secret');
    const content = Buffer.from('中文 synthetic-secret\n最后一条错误');
    for (const byte of content) stream.add(Buffer.from([byte]));
    expect(rows().filter((row) => row.event === 'cli.stderr_stream')).toEqual([
      expect.objectContaining({
        sessionId: 'original-session',
        sequence: 0,
        data: '中文 [REDACTED]\n',
      }),
    ]);
    proxy.stop();
    stream.end();
    expect(rows().filter((row) => row.event === 'cli.stderr_stream')).toEqual([
      expect.objectContaining({ sequence: 0, data: '中文 [REDACTED]\n' }),
      expect.objectContaining({ sequence: 1, data: '最后一条错误' }),
    ]);
    expect(JSON.stringify(rows())).not.toContain('synthetic-secret');
  });
  it('redacts CLI content without losing ordinary token usage fields', async () => {
    upstream = createServer((_request, response) => response.end());
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    await start();
    proxy.record({
      event: 'cli.event',
      data: {
        input_tokens: 123,
        message: 'Bearer unknown-secret',
        encoded: JSON.stringify({ nested: { access_token: 'encoded-secret' } }),
        nested: { apiKey: 'nested-secret', password: 'password-secret' },
      },
    });
    expect(rows().at(-1)).toMatchObject({
      data: {
        input_tokens: 123,
        message: 'Bearer [REDACTED]',
        encoded: JSON.stringify({ nested: { access_token: '[REDACTED]' } }),
        nested: { apiKey: '[REDACTED]', password: '[REDACTED]' },
      },
    });
  });
});
