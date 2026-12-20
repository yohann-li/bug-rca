import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalProcessInvoker } from '../../../test/local-invoker';
import { probeRunner } from '../sandbox/sandbox-transport';
import { createExecutionPolicySnapshot } from '../investigation/execution-policy';

it('runs a fixed monitor, rejects conflicting input, and seals incremental journals on cancel', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'rca-runner-cli-'));
  const root = path.join(workspace, '.rca/runtime/transport');
  const invoker = new LocalProcessInvoker(workspace, root, {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    BUG_RCA_ACP_AGENT_COMMAND: JSON.stringify([
      process.execPath,
      path.resolve(__dirname, '../../../test/fixtures/acpx-agent.cjs'),
    ]),
    BUG_RCA_AGENT: 'fixture-agent',
  });
  const invocation = randomUUID();
  const cli = async (
    op: Parameters<typeof invoker.execRunner>[0],
    fields: object = {},
  ) =>
    JSON.parse(
      (
        await invoker.execRunner(
          op,
          Buffer.from(JSON.stringify({ invocation, ...fields })),
          {
            timeoutMs: 30_000,
            maxBuffer: 1024 * 1024,
          },
        )
      ).stdout,
    );
  const mode = 'acpx-sessions';
  const input = JSON.stringify({
    mode: 'analysis',
    invocationId: invocation,
    analysisId: randomUUID(),
    prompt: 'analysis hang',
    deadline: Date.now() + 20_000,
    maxToolCalls: 100,
    repoVersions: [],
    projectProfiles: [],
    executionPolicy: createExecutionPolicySnapshot({
      enforcement: 'recorded',
      maxCheckMs: 3000,
    }),
  });
  try {
    expect(await cli('probe', { protocol: 999 })).toEqual({
      ready: false,
      code: 'protocol',
    });
    await expect(probeRunner(invoker, 15_000)).resolves.toMatchObject({
      protocol: 1,
      node: process.version,
      agent: 'fixture-agent',
      adapter: 'configured',
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      dependencies: { acpx: expect.stringMatching(/^\d+\.\d+\.\d+/) },
    });
    expect(await cli('list-diagnostics')).toEqual([]);
    expect(await cli('read', { cursor: 0 })).toEqual({ state: 'missing' });
    expect(
      await cli('start', { mode, input, monitorProgram: 'forbidden' }),
    ).toEqual({ protocolError: true });
    const requests = await Promise.all([
      cli('start', { mode, input, role: 'entry' }),
      cli('start', { mode, input, role: 'entry' }),
    ]);
    expect(requests).toEqual([{ accepted: true }, { accepted: true }]);
    expect(await cli('start', { mode, input: '{}', role: 'entry' })).toEqual({
      protocolError: true,
    });
    const dir = path.join(root, invocation);
    const request = JSON.parse(
      await readFile(path.join(dir, 'request.json'), 'utf8'),
    );
    expect(request).toMatchObject({
      invocation,
      mode,
      role: 'entry',
      workspace,
      runtimeModulesDir: null,
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(
      (await readdir(dir)).filter((name) => name.endsWith('.cjs')),
    ).toEqual([]);
    expect(await cli('list-diagnostics')).toEqual([
      { id: invocation, finished: false },
    ]);
    let cursor = 0;
    let report = '';
    const deadline = Date.now() + 12_000;
    while (!report.includes('sessions.started') && Date.now() < deadline) {
      const packet = await cli('read', { cursor, diagnosticCursor: 0 });
      expect(packet).toMatchObject({ cursor, state: 'running' });
      cursor = packet.next;
      report += Buffer.from(packet.data, 'base64').toString();
      if (!cursor) await delay(50);
    }
    expect(report).toContain('sessions.started');
    expect(await cli('cancel')).toEqual({ cancelled: true });
    expect(await cli('start', { mode, input, role: 'entry' })).toEqual({
      accepted: true,
    });
    const final = await cli('read', { cursor, diagnosticCursor: 0 });
    expect(final).toMatchObject({
      state: 'finished',
      cursor,
      code: 143,
      eof: true,
      diagnostic: { cursor: 0 },
    });
    expect(Buffer.from(final.data, 'base64').toString()).toContain(
      'sessions.failure',
    );
    expect(await cli('read', { cursor: final.next + 1 })).toEqual({
      protocolError: true,
    });
    const diagnostic = await cli('diagnostics', { cursor: 0 });
    expect(diagnostic).toMatchObject({
      available: true,
      cursor: 0,
      eof: true,
      captureStatus: { complete: true },
    });
    const diagnosticText = Buffer.from(diagnostic.data, 'base64').toString();
    expect(diagnosticText).toContain('capture.end');
    expect(diagnosticText).not.toContain('fixture-key');
    expect(await cli('diagnostics', { cursor: diagnostic.next })).toMatchObject(
      { data: '', eof: true },
    );
    expect(await cli('list-diagnostics')).toEqual([
      { id: invocation, finished: true },
    ]);
  } finally {
    await cli('cancel').catch(() => undefined);
    await rm(workspace, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 50,
    });
  }
}, 45_000);

it('distinguishes runtime and adapter startup errors before accepting an invocation', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'rca-runner-readiness-'));
  try {
    const invoker = new LocalProcessInvoker(workspace, workspace, {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      BUG_RCA_ACP_AGENT_COMMAND: JSON.stringify([
        path.join(workspace, 'absent-adapter'),
      ]),
      BUG_RCA_AGENT: 'fixture-agent',
    });
    await expect(probeRunner(invoker, 15_000)).rejects.toThrow(
      'Runner ACP initialization failed.',
    );
    await expect(
      probeRunner(
        {
          execRunner: async () => ({
            stdout: '{"ready":false,"code":"acpx_runtime"}',
          }),
        },
        15_000,
      ),
    ).rejects.toThrow('cannot load acpx/runtime');
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}, 20_000);
it('probes a configured ACP agent without exposing the local login or host tokens', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'rca-probe-env-'));
  try {
    const script = `
      const env = process.env;
      if (!env.HOME || !require('node:path').basename(env.HOME).startsWith('.rca-probe-') ||
          require('node:fs').readdirSync(env.HOME).length || env.NO_BROWSER ||
          env.USERPROFILE !== env.HOME || env.GITHUB_TOKEN)
        process.exit(1);
      process.stdin.once('data', data => {
        const {id, method, params} = JSON.parse(data);
        if (method !== 'initialize' || params.protocolVersion !== 1) process.exit(1);
        console.log(JSON.stringify({jsonrpc: '2.0', id, result: {protocolVersion: 1}}));
      });
    `;
    const invoker = new LocalProcessInvoker(workspace, workspace, {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      BUG_RCA_AGENT: 'fixture-agent',
      HOME: workspace,
      USERPROFILE: workspace,
      GITHUB_TOKEN: 'synthetic-host-token',
      BUG_RCA_ACP_AGENT_COMMAND: JSON.stringify([
        process.execPath,
        '-e',
        script,
      ]),
    });
    await expect(probeRunner(invoker, 15000)).resolves.toMatchObject({
      agent: 'fixture-agent',
      adapter: 'configured',
    });
    expect(
      (await readdir(workspace)).filter((name) =>
        name.startsWith('.rca-probe-'),
      ),
    ).toEqual([]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}, 20000);

it.each([
  ['incompatible version', 2, 0],
  ['oversized UTF-8 message', 1, 24000],
] as const)(
  'rejects an ACP probe with %s',
  async (_, protocolVersion, size) => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'rca-invalid-probe-'));
    try {
      const script = `
      process.stdin.once('data', data => {
        const { id } = JSON.parse(data);
        const result = {protocolVersion: ${protocolVersion}, _meta: {padding: '中'.repeat(${size})}};
        console.log(JSON.stringify({jsonrpc: '2.0', id, result}));
      });
    `;
      const invoker = new LocalProcessInvoker(workspace, workspace, {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        BUG_RCA_AGENT: 'fixture-agent',
        BUG_RCA_ACP_AGENT_COMMAND: JSON.stringify([
          process.execPath,
          '-e',
          script,
        ]),
      });
      await expect(probeRunner(invoker, 15000)).rejects.toThrow(
        'Runner ACP initialization failed.',
      );
      expect(await readdir(workspace)).not.toContainEqual(
        expect.stringMatching(/^\.rca-probe-/),
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  },
  20000,
);
