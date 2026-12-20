import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

type Options = {
  analysisId: string;
  invocationId: string;
  directory: string;
  controlDirectory: string;
  deadline: number;
};
const observer = jest.requireActual<{
  observeContext: (
    context: unknown,
    options: Options,
    id: string,
  ) => Promise<{
    manifest: Record<string, unknown>;
    close: () => Promise<void>;
  }>;
  readCaptures: (directory: string) => Record<string, unknown>[];
  stopCaptures: (
    options: Options,
    timeout?: number,
  ) => Promise<{ state: string }>;
  writeJson: (
    file: string,
    value: unknown,
    deps?: { fs?: typeof fs; wait?: (milliseconds: number) => unknown },
  ) => void;
}>('../runtime/frontend-observability.cjs');

describe('temporary frontend evidence collection (public browser API contract)', () => {
  let root: string;
  let options: Options;
  let id: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-frontend-'));
    options = {
      analysisId: randomUUID(),
      invocationId: randomUUID(),
      directory: path.join(root, 'captures'),
      controlDirectory: path.join(root, 'control'),
      deadline: Date.now() + 10000,
    };
    id = 'browser-' + randomUUID();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  it('retries transient manifest rename locks without leaving temporary files', () => {
    const file = path.join(root, 'manifest.json');
    const wait = jest.fn();
    const renameSync = jest
      .fn<typeof fs.renameSync>()
      .mockImplementationOnce(() => {
        throw Object.assign(Error('locked'), { code: 'EPERM' });
      })
      .mockImplementation((temporary, destination) =>
        fs.renameSync(temporary, destination),
      );

    observer.writeJson(
      file,
      { state: 'recording' },
      { fs: { ...fs, renameSync }, wait },
    );

    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      state: 'recording',
    });
    expect(renameSync).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledWith(10);
    expect(
      fs.readdirSync(root).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });
  it('cleans up temporary manifests after persistent rename locks', () => {
    const file = path.join(root, 'manifest.json');
    const wait = jest.fn();
    const renameSync = jest.fn<typeof fs.renameSync>(() => {
      throw Object.assign(Error('locked'), { code: 'EPERM' });
    });

    expect(() =>
      observer.writeJson(
        file,
        { state: 'recording' },
        { fs: { ...fs, renameSync }, wait },
      ),
    ).toThrow('locked');
    expect(renameSync).toHaveBeenCalledTimes(8);
    expect(wait).toHaveBeenCalledTimes(7);
    expect(fs.existsSync(file)).toBe(false);
    expect(
      fs.readdirSync(root).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });
  it('serves the real official MCP protocol without launching a browser before a browser tool is used', async () => {
    fs.mkdirSync(options.controlDirectory);
    const config = path.join(root, 'playwright.json');
    const file = path.join(root, 'options.json');
    fs.writeFileSync(
      config,
      JSON.stringify({
        browser: {
          browserName: 'chromium',
          launchOptions: {
            executablePath: path.join(root, 'missing-browser.exe'),
          },
        },
      }),
    );
    fs.writeFileSync(
      file,
      JSON.stringify({ ...options, playwrightConfig: config }),
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        path.join(__dirname, '../runtime/frontend-observability.cjs'),
        'serve',
        file,
      ],
      stderr: 'pipe',
    });
    const client = new Client({
      name: 'offline-frontend-contract',
      version: '1',
    });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          'browser_navigate',
          'browser_run_code_unsafe',
          'browser_close',
        ]),
      );
      expect(observer.readCaptures(options.directory)).toEqual([]);
      expect(fs.existsSync(options.directory)).toBe(false);
    } finally {
      await client.close();
      await transport.close();
    }
  }, 15000);
  function context(flushFails = false) {
    const page = Object.assign(new EventEmitter(), {
      url: () => 'http://127.0.0.1/page',
      mainFrame: () => null,
    });
    const ctx = Object.assign(new EventEmitter(), {
      pages: () => [page],
      tracing: {
        start: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn(async (args: { path: string }) => {
          if (flushFails) throw Error('disconnected');
          fs.writeFileSync(args.path, 'trace archive');
        }),
      },
      close: jest.fn(async () => {
        fs.writeFileSync(
          path.join(options.directory, id, 'network.har'),
          '{"log":{}}',
        );
        ctx.emit('close');
      }),
    });
    return { ctx, page };
  }
  function request(url = 'http://127.0.0.1/api') {
    return {
      frame: () => ({ page: () => null }),
      redirectedFrom: () => null,
      method: () => 'GET',
      url: () => url,
      resourceType: () => 'fetch',
      failure: () => null,
      timing: () => ({ startTime: 1, responseEnd: 4 }),
    };
  }
  it('records request correlation, responses, console and exceptions, then flushes trace/HAR once', async () => {
    const { ctx, page } = context();
    const capture = await observer.observeContext(ctx, options, id);
    const req = request();
    ctx.emit('request', req);
    ctx.emit('response', {
      request: () => req,
      status: () => 200,
      headers: () => ({
        traceparent: 'observed-server-trace',
        authorization: 'not-copied-to-summary',
      }),
    });
    page.emit('console', {
      type: () => 'warning',
      text: () => 'application warning',
      location: () => ({ url: page.url(), lineNumber: 3 }),
    });
    page.emit('pageerror', Error('synthetic application error'));
    ctx.emit('requestfinished', req);
    await Promise.all([capture.close(), capture.close()]);
    const events = fs
      .readFileSync(path.join(options.directory, id, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const start = events.find((e) => e.event === 'request');
    const response = events.find((e) => e.event === 'response');
    expect(response.browserRequestId).toBe(start.browserRequestId);
    expect(response.correlation).toEqual({
      traceparent: 'observed-server-trace',
    });
    expect(
      events.some(
        (e) =>
          e.event === 'exception' &&
          e.message === 'synthetic application error',
      ),
    ).toBe(true);
    expect(events.some((e) => e.event === 'console')).toBe(true);
    expect(ctx.tracing.stop).toHaveBeenCalledTimes(1);
    expect(capture.manifest).toMatchObject({
      state: 'closed',
      captureFinalized: true,
      backendInternal: 'not_connected',
      distributedTrace: 'not_connected',
      requests: 1,
      finishedRequests: 1,
    });
    expect(observer.readCaptures(options.directory)).toHaveLength(1);
  });
  it.each(['flush', 'pending', 'limit'] as const)(
    'marks %s gaps as partial rather than complete',
    async (cause) => {
      const { ctx, page } = context(cause === 'flush');
      const capture = await observer.observeContext(ctx, options, id);
      if (cause === 'pending') ctx.emit('request', request());
      if (cause === 'limit')
        page.emit('console', {
          type: () => 'log',
          text: () => 'x'.repeat(4 * 1024 * 1024),
          location: () => ({}),
        });
      await capture.close();
      expect(capture.manifest).toMatchObject({
        state: 'partial',
        captureFinalized: false,
      });
      if (cause === 'limit')
        expect(capture.manifest.events).toMatchObject({ truncated: true });
    },
  );
  it('retains interrupted manifests and marks malformed manifests unreadable', async () => {
    const { ctx } = context();
    const capture = await observer.observeContext(ctx, options, id);
    ctx.emit('close');
    expect(capture.manifest).toMatchObject({
      state: 'interrupted',
      captureFinalized: false,
    });
    for (const content of ['{broken', 'null', '[]', '{}']) {
      fs.writeFileSync(
        path.join(options.directory, id, 'manifest.json'),
        content,
      );
      expect(observer.readCaptures(options.directory)).toEqual([
        { collectorId: id, state: 'unreadable', captureFinalized: false },
      ]);
      expect((await observer.stopCaptures(options, 0)).state).toBe('partial');
    }
  });
  it('distinguishes no browser use and cancellation without falsely confirming completeness', async () => {
    const status = await observer.stopCaptures(options, 50);
    expect(status.state).toBe('not_started');
    const { ctx } = context();
    const capture = await observer.observeContext(ctx, options, id);
    const timer = setTimeout(() => void capture.close(), 10);
    try {
      expect((await observer.stopCaptures(options, 500)).state).toBe(
        'finalized',
      );
    } finally {
      clearTimeout(timer);
    }
    expect(
      fs.existsSync(path.join(options.controlDirectory, 'frontend.stop')),
    ).toBe(true);
    await expect(
      observer.stopCaptures({ ...options, analysisId: 'forged' }),
    ).rejects.toThrow('configuration');
  });
  it('waits for capture export beyond the old 2.5-second grace period', async () => {
    const { ctx } = context();
    const capture = await observer.observeContext(ctx, options, id);
    jest.useFakeTimers();
    try {
      setTimeout(() => void capture.close(), 3000);
      const stopped = observer.stopCaptures(options);
      await jest.advanceTimersByTimeAsync(3100);
      expect((await stopped).state).toBe('finalized');
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });
});
