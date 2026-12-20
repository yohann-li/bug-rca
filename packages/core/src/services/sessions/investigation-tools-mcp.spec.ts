import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createExecutionPolicySnapshot } from '../investigation/execution-policy';
const loadModule = createRequire(__filename);

describe('investigation tools through actual Node stdio MCP', () => {
  let root: string, evidence: string, child: ChildProcessWithoutNullStreams;
  let context: any, sequence: number;
  let pending: Map<number, (response: any) => void>;
  let stderr: string;
  let controller: Server;
  let receipts: unknown[];
  async function start(
    enforcement: 'recorded' | 'enforced' = 'recorded',
    testSelection?: any,
    role: 'entry' | 'worker' = 'entry',
  ) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-investigation-mcp-'));
    evidence = path.join(root, 'evidence');
    fs.mkdirSync(evidence);
    context = {
      analysisId: randomUUID(),
      invocationId: randomUUID(),
      deadline: Date.now() + 30000,
      evidenceDirectory: evidence,
      resourceLimits: { maxToolCalls: 100 },
      repoVersions: [{ repoKey: 'fixture', baseSha: 'a'.repeat(40) }],
      sourceRoots: [
        {
          repoKey: 'fixture',
          baseSha: 'a'.repeat(40),
          directory: path.join(root, 'source'),
        },
      ],
      executionPolicy: createExecutionPolicySnapshot({
        enforcement,
        maxCheckMs: 2000,
        constraints: ['Use only local evidence.'],
        ...(testSelection ? { testSelection } : {}),
      }),
    };
    fs.mkdirSync(context.sourceRoots[0].directory);
    fs.writeFileSync(
      path.join(root, 'analysis-context.json'),
      JSON.stringify(context),
    );
    sequence = 0;
    pending = new Map();
    stderr = '';
    const key = role + '-' + context.analysisId;
    const token = 'a'.repeat(64);
    receipts = [];
    const { createEvidenceReview } = loadModule(
      '../runtime/acpx-session-evidence.cjs',
    );
    const host = createEvidenceReview({
      analysis: { context },
      directory: root,
      executionEvidence: loadModule('../runtime/execution-evidence.cjs'),
      evidenceReference: loadModule('../runtime/evidence-reference.cjs'),
      record(event: string, data: unknown) {
        if (event === 'execution_check.recorded') receipts.push(data);
      },
    });
    const caller = { entry: { sessionId: key }, turnId: randomUUID() };
    controller = createServer(async (req, res) => {
      let body = '';
      for await (const data of req) body += data.toString();
      const packet = JSON.parse(body);
      if (
        req.headers.authorization !== 'Bearer ' + token ||
        packet.callerSessionKey !== key
      ) {
        res.writeHead(403).end(JSON.stringify({ error: 'Bad caller' }));
      } else if (req.url === '/context-observed') {
        res.end(JSON.stringify({ toolCallsUsed: 0, ...host.testBudget() }));
      } else if (
        req.url === '/run-selected-test' ||
        req.url === '/inspect-review-reference'
      ) {
        try {
          const result =
            req.url === '/run-selected-test'
              ? await host.runSelectedTest(caller, packet.args)
              : host.readReviewReference(caller, packet.args);
          res.end(JSON.stringify(result));
        } catch (error) {
          res
            .writeHead(400)
            .end(JSON.stringify({ error: (error as Error).message }));
        }
      } else if (req.url === '/tool-record') {
        receipts.push(packet);
        res.end(JSON.stringify({ recorded: true }));
      } else res.writeHead(404).end('{}');
    });
    await new Promise<void>((resolve) =>
      controller.listen(0, '127.0.0.1', resolve),
    );
    child = spawn(
      process.execPath,
      [
        path.join(__dirname, '../runtime/acpx-session-control.cjs'),
        '--directory',
        root,
        '--session-key',
        key,
      ],
      {
        env: {
          ...process.env,
          BUG_RCA_CONTROL_TOKEN: token,
          BUG_RCA_CONTROL_URL:
            'http://127.0.0.1:' + (controller.address() as AddressInfo).port,
        },
      },
    );
    let buffer = '';
    child.stderr.on('data', (b) => {
      stderr += b.toString();
    });
    child.stdout.on('data', (b) => {
      buffer += b.toString();
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const row = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        const resolve = pending.get(row.id);
        pending.delete(row.id);
        resolve?.(row);
      }
    });
    await rpc('initialize', {});
  }
  function rpc(method: string, params: object = {}): Promise<any> {
    const id = ++sequence;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
      );
    });
  }
  const call = (name: string, args: object = {}) =>
    rpc('tools/call', { name, arguments: args });
  const value = (response: any) => JSON.parse(response.result.content[0].text);
  afterEach(async () => {
    if (child?.exitCode === null) {
      const closed = once(child, 'close');
      child.stdin.end();
      await closed;
    }
    await new Promise<void>((resolve) => controller.close(() => resolve()));
    expect(stderr).toBe('');
    fs.rmSync(root, { recursive: true, force: true });
  });
  it('retains failed and passing records for the same assertion program', async () => {
    await start();
    expect(value(await call('get_context')).execution.recordInventory).toEqual({
      available: true,
      complete: true,
      count: 0,
      records: [],
      issues: [],
    });
    const source = path.join(root, 'source', 'behavior.txt');
    fs.writeFileSync(source, 'wrong');
    const script =
      "const assert=require('node:assert/strict');assert.equal(require('node:fs').readFileSync(" +
      JSON.stringify(source) +
      ",'utf8'),'expected');console.log('assertion passed')";
    fs.writeFileSync(path.join(evidence, 'reproduce.cjs'), script);
    const before = value(
      await call('run_check', { scriptPath: 'reproduce.cjs', timeoutMs: 1500 }),
    );
    expect(before.exitCode).not.toBe(0);
    const beforeBytes = fs.readFileSync(before.recordPath);
    // Simulate an explicitly authorized implementation/environment change. The
    // test program stays fixed; these facts alone are not a causal verdict.
    fs.writeFileSync(source, 'expected');
    const after = value(
      await call('run_check', { scriptPath: 'reproduce.cjs', timeoutMs: 1500 }),
    );
    expect(after.exitCode).toBe(0);
    expect(after.artifactRef).not.toBe(before.artifactRef);
    const runtime = loadModule('../runtime/execution-evidence.cjs');
    const first = runtime.readRecord({ context, ref: before }),
      second = runtime.readRecord({ context, ref: after });
    expect(first.script.sha256).toBe(second.script.sha256);
    expect(fs.readFileSync(before.recordPath)).toEqual(beforeBytes);
    expect(fs.readFileSync(first.script.snapshotPath, 'utf8')).toBe(script);
    expect(fs.readFileSync(second.script.snapshotPath, 'utf8')).toBe(script);
    const inventory = value(await call('get_context')).execution
      .recordInventory;
    expect(inventory).toMatchObject({
      available: true,
      complete: true,
      count: 2,
      issues: [],
    });
    expect(inventory.records).toEqual(
      expect.arrayContaining(
        [before, after].map((ref) =>
          expect.objectContaining({
            artifactRef: ref.artifactRef,
            recordFile: path.basename(ref.recordPath),
            recordSha256: ref.recordSha256,
            scriptFile: path.basename(ref.script.archivedSourcePath),
            scriptSha256: ref.script.sha256,
            exitCode: ref.exitCode,
          }),
        ),
      ),
    );
    for (const item of inventory.records) {
      const inspected = value(
        await call('inspect_reference', {
          kind: 'artifact',
          file: item.recordFile,
        }),
      );
      expect(inspected.sha256).toBe(item.recordSha256);
    }
    // A late, partially written record must not silently become a complete list.
    const partialFile = 'check-' + randomUUID() + '.record.json';
    fs.writeFileSync(path.join(evidence, partialFile), '{');
    expect(
      value(await call('get_context')).execution.recordInventory,
    ).toMatchObject({
      complete: false,
      count: 2,
      issues: [partialFile],
    });
  });
  it('lists fact tools and records real execution with the current budget', async () => {
    await start();
    const listed = (await rpc('tools/list')).result.tools as {
      name: string;
      description: string;
      inputSchema: { properties: Record<string, unknown> };
    }[];
    expect(listed.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['get_context', 'run_check', 'inspect_reference']),
    );
    expect(
      listed.find((tool) => tool.name === 'run_check')?.description,
    ).toMatch(
      /comparisons, and assertionMismatch extraction, write one JSON object with input, actual, and optional expected to stdout/,
    );
    expect(
      listed.find((tool) => tool.name === 'inspect_reference')?.description,
    ).toMatch(
      /bounded literal excerpt.*SHA-256.*reviewOriginalArtifacts file in full in a single call in the same turn/,
    );
    expect(
      listed.find((tool) => tool.name === 'run_check')?.inputSchema,
    ).toMatchObject({
      properties: {
        timeoutMs: { type: 'integer', minimum: 1, maximum: 2000 },
      },
    });
    for (const name of ['run_tests', 'check_test_selection']) {
      expect(
        listed.find((tool) => tool.name === name)?.inputSchema,
      ).toMatchObject({
        properties: { planId: { type: 'string' } },
        required: ['planId'],
        additionalProperties: false,
      });
    }
    const initial = value(await call('get_context'));
    expect(initial.executionPolicy).toEqual(context.executionPolicy);
    expect(initial.evidenceDirectory).toBe(evidence);
    expect(initial.execution.guidance).toContain('unverifiedConstraints');
    expect(initial.execution.deadlineAt).toBe(
      new Date(context.deadline).toISOString(),
    );
    const source = "console.log('probe-success');";
    const script = path.join(evidence, 'probe.cjs');
    fs.writeFileSync(script, source);
    const rejected = await call('run_check', {
      scriptPath: script,
      timeoutMs: 2001,
    });
    expect(rejected.result.isError).toBe(true);
    expect(receipts).toEqual([]);
    const response = await call('run_check', {
      scriptPath: script,
      timeoutMs: 2000,
    });
    expect(response.result.isError).toBeUndefined();
    const ref = value(response);
    expect(receipts.at(-1)).toMatchObject({
      name: 'run_check',
      receipt: { recordSha256: ref.recordSha256 },
    });
    expect(ref.executionBudget.deadlineAt).toBe(initial.execution.deadlineAt);
    expect(ref.executionBudget.remainingMs).toBeLessThan(
      initial.execution.remainingMs,
    );
    const execution = loadModule('../runtime/execution-evidence.cjs');
    const record = execution.readRecord({ context, ref });
    expect(record.script.sha256).toBe(
      createHash('sha256').update(source).digest('hex'),
    );
    expect(record.policyRef).toBe(context.executionPolicy.policyRef);
    const full = JSON.parse(fs.readFileSync(record.recordPath, 'utf8'));
    expect(full.stdout).toContain('probe-success');
    expect(full.exitCode).toBe(0);
    expect(full.unverifiedConstraints).toEqual(context.executionPolicy.policy);
  });

  it('exposes the lean entry tool inventory and rejects removed multi-session tools', async () => {
    await start();
    const { tools } = (await rpc('tools/list')).result;
    expect(tools.map(({ name }: { name: string }) => name)).toEqual([
      'get_context',
      'get_review_evidence',
      'submit_evidence_review',
      'inspect_reference',
      'run_check',
      'check_test_selection',
      'run_tests',
    ]);
    for (const [name, args] of [
      ['spawn_session', { name: 'worker', prompt: 'work' }],
      ['wait_sessions', {}],
    ] as const) {
      const { result } = await call(name, args);
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'Unknown RCA tool; use tools/list' }],
      });
    }
  });
  it('preflights approved test IDs and executes exact operator bytes through real MCP', async () => {
    const script =
      "console.log(require('node:fs').readFileSync(process.argv[2]+'/fixture.js','utf8'))";
    const plan = {
      id: 'minimal',
      repoKey: 'fixture',
      baseSha: 'a'.repeat(40),
      coverage: { targetTZ: ['London'] },
      files: [
        {
          file: 'fixture.js',
          sha256: createHash('sha256').update('allowed output').digest('hex'),
        },
      ],
      script,
      scriptSha256: createHash('sha256').update(script).digest('hex'),
    };
    await start('recorded', {
      allowed: { targetTZ: ['London'] },
      plans: [
        plan,
        { ...plan, id: 'broad-suite', coverage: { targetTZ: ['Tokyo'] } },
      ],
    });
    fs.writeFileSync(path.join(root, 'source', 'fixture.js'), 'allowed output');
    expect(
      (await call('check_test_selection', { planId: 'broad-suite' })).result
        .isError,
    ).toBe(true);
    const checked = value(
      await call('check_test_selection', { planId: 'minimal' }),
    );
    expect(checked.coverage.targetTZ).toEqual(['London']);
    const rejected = await call('run_tests', {
      planId: 'minimal',
      timeoutMs: 2001,
    });
    expect(rejected.result.isError).toBe(true);
    expect(receipts).toEqual([]);
    const executed = await call('run_tests', {
      planId: 'minimal',
    });
    expect(executed.result.isError).toBeUndefined();
    const ref = value(executed);
    expect(ref.stdoutPreview).toContain('allowed output');
    expect(ref.testSelection.planSha256).toBe(checked.planSha256);
    expect(receipts).toEqual([
      expect.objectContaining({
        name: 'run_tests',
        record: expect.objectContaining({ artifactRef: ref.artifactRef }),
      }),
    ]);
    const inspected = value(
      await call('inspect_reference', {
        kind: 'artifact',
        file: path.basename(ref.recordPath),
      }),
    );
    expect(inspected.sha256).toBe(ref.recordSha256);
    expect(inspected.excerpt).toContain('allowed output');
    expect(
      loadModule('../runtime/execution-evidence.cjs').readRecord({
        context,
        ref,
      }).testSelection.integrityAfter,
    ).toBe('unchanged');
    expect(
      (
        await call('run_check', {
          scriptPath: 'arbitrary.cjs',
          timeoutMs: 1000,
        })
      ).result.isError,
    ).toBe(true);
  });
  it('rejects a self-consistent replacement policy after startup', async () => {
    await start();
    context.executionPolicy = createExecutionPolicySnapshot({
      enforcement: 'recorded',
      maxCheckMs: 2000,
    });
    fs.writeFileSync(
      path.join(root, 'analysis-context.json'),
      JSON.stringify(context),
    );
    const response = await call('get_context');
    expect(response.result.isError).toBe(true);
    expect(response.result.content[0].text).toContain(
      'Analysis binding changed',
    );
  });
  it('refuses unsupported enforced restrictions without executing the script', async () => {
    await start('enforced');
    const marker = path.join(evidence, 'executed.txt'),
      script = path.join(evidence, 'probe.cjs');
    fs.writeFileSync(
      script,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');`,
    );
    const response = await call('run_check', {
      scriptPath: script,
      timeoutMs: 100,
    });
    expect(response.result.isError).toBe(true);
    expect(response.result.content[0].text).toContain('No check was executed');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readdirSync(evidence)).toEqual(['probe.cjs']);
  });
  it.each([
    'deadline',
    'evidenceDirectory',
    'analysisId',
    'invocationId',
    'repoVersions',
  ])('rejects a changed %s binding before running a check', async (field) => {
    await start();
    const script = path.join(evidence, 'probe.cjs');
    fs.writeFileSync(script, "throw Error('must never execute');");
    if (field === 'deadline') context.deadline += 60000;
    else if (field === 'evidenceDirectory') context.evidenceDirectory = root;
    else if (field === 'repoVersions') context.repoVersions = [];
    else context[field] = randomUUID();
    fs.writeFileSync(
      path.join(root, 'analysis-context.json'),
      JSON.stringify(context),
    );
    const response = await call('run_check', {
      scriptPath: script,
      timeoutMs: 100,
    });
    expect(response.result.isError).toBe(true);
    expect(response.result.content[0].text).toContain(
      'Analysis binding changed',
    );
    expect(fs.readdirSync(evidence)).toEqual(['probe.cjs']);
  });
});
