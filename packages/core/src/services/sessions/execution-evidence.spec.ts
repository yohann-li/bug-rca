import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createExecutionPolicySnapshot } from '../investigation/execution-policy';
const {
  handle,
  checkEnvironment,
  tools,
  readRecord,
  verifyReceiptRecord,
  recordInventory,
  renderExecutionReceipts,
} = createRequire(__filename)('../runtime/execution-evidence.cjs');
const { assembleReport } = createRequire(__filename)(
  '../runtime/acpx-session-report.cjs',
);

describe('recorded Node execution evidence (real offline process)', () => {
  let root: string;
  let context: any;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-check-'));
    context = {
      analysisId: 'analysis',
      invocationId: 'invocation',
      evidenceDirectory: root,
      deadline: Date.now() + 10000,
      repoVersions: [{ repoKey: 'fixture', baseSha: 'a'.repeat(40) }],
      executionPolicy: createExecutionPolicySnapshot({
        enforcement: 'recorded',
        maxCheckMs: 5000,
        constraints: ['Use only the fixture as input.'],
      }),
    };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = (body: string) =>
    fs.writeFileSync(path.join(root, 'probe.cjs'), body);
  const run = (args: any = { scriptPath: 'probe.cjs', timeoutMs: 3000 }) =>
    handle({ directory: root, context, name: 'run_check', args });
  it('does not pass host search paths to checks', () => {
    expect(checkEnvironment(root)).not.toHaveProperty('PATH');
  });
  it('renders actual success and failure once and counts a signal separately', async () => {
    script('console.log("ok");');
    const pass = await run();
    script('process.exitCode = 1;');
    const fail = await run();
    const stopped = {
      ...pass,
      artifactRef: 'check-00000000-0000-0000-0000-000000000000',
      exitCode: null,
      signal: 'SIGTERM',
      stopReason: 'timeout',
      outputTruncated: true,
    };
    const text = renderExecutionReceipts([pass, fail, stopped, fail]);
    expect(text).toContain(
      '3 execution receipts verified against native tool calls',
    );
    expect(text).toContain('1 exit 0, 1 nonzero, 1 without exit code');
    expect(text).toContain('| `' + pass.artifactRef + '` | 0 |');
    expect(text.split(fail.artifactRef)).toHaveLength(2);
    expect(text).toContain('| `' + fail.artifactRef + '` | 1 |');
    expect(text).toContain('| — | SIGTERM | timeout | yes |');
  });
  it('returns and archives the same executed samples and E02 counterexample', async () => {
    const fixture = path.resolve(
      __dirname,
      '../../../test/fixtures/array-move-f3645e5',
    );
    for (const name of ['index.js', 'check.cjs'])
      fs.copyFileSync(path.join(fixture, name), path.join(root, name));
    context.repoVersions = [
      {
        repoKey: 'array-move',
        baseSha: 'f3645e5b3ac7ad1d8fe42d380365a4c58c0b66b4',
      },
    ];
    const result = await run({ scriptPath: 'check.cjs', timeoutMs: 3000 });
    expect(result.exitCode).toBe(0);
    const record = JSON.parse(fs.readFileSync(result.recordPath, 'utf8'));
    expect(record.outputTruncated).toBe(false);
    expect(result.stdoutPreview).toBe(record.stdout);
    const { observations, matched, counterexamples } = JSON.parse(
      record.stdout,
    );
    expect(matched).toEqual(['M06', 'E02']);
    expect(counterexamples).toEqual(['E02']);
    expect(
      observations.find((row: { id: string }) => row.id === 'E02'),
    ).toEqual({
      id: 'E02',
      input: { array: [], from: -1, to: 0 },
      observed: 'return',
      returned: [{ type: 'undefined' }],
      assertionPassed: true,
    });
  });
  it('records actual exit/output, source binding and immutable hashes without inherited credentials', async () => {
    process.env.RCA_CHECK_SECRET = 'must-not-reach-child';
    try {
      script(
        "console.log(JSON.stringify({secret:process.env.RCA_CHECK_SECRET,nodeOptions:process.env.NODE_OPTIONS}));console.error('observed stderr');process.exitCode=7",
      );
      const result = await run();
      expect(result.exitCode).toBe(7);
      expect(result.stdoutPreview.trim()).toBe('{}');
      expect(result.stderrPreview).toContain('observed stderr');
      expect(result.sourceVersions).toEqual(context.repoVersions);
      expect(result.executionMode).toBe('recorded');
      expect(result.unverifiedConstraints).toEqual(
        context.executionPolicy.policy,
      );
      expect(result.stopReason).toBeNull();
      const bytes = fs.readFileSync(result.recordPath);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(
        result.recordSha256,
      );
      const record = JSON.parse(bytes.toString());
      expect(record.executionMode).toBe('recorded');
      expect(record.unverifiedConstraints).toEqual(
        context.executionPolicy.policy,
      );
      expect(
        createHash('sha256')
          .update(fs.readFileSync(result.script.snapshotPath))
          .digest('hex'),
      ).toBe(result.script.sha256);
      expect(path.dirname(result.recordPath)).toBe(root);
      expect(tools.map((t: any) => t.name)).toEqual([
        'run_check',
        'check_test_selection',
        'run_tests',
      ]);
    } finally {
      delete process.env.RCA_CHECK_SECRET;
    }
  });
  it('does not execute a marker script when enforced policy contains arbitrary text constraints', async () => {
    const marker = path.join(root, 'executed-marker');
    script(
      `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed')`,
    );
    context.executionPolicy = createExecutionPolicySnapshot({
      enforcement: 'enforced',
      maxCheckMs: 5000,
      constraints: ['Only inspect approved business records'],
    });
    await expect(run()).rejects.toThrow('No check was executed');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readdirSync(root)).toEqual(['probe.cjs']);
  });
  it('runs an enforced check with only the timeout limit and binds its receipt', async () => {
    script("console.log('observed')");
    context.executionPolicy = createExecutionPolicySnapshot({
      enforcement: 'enforced',
      maxCheckMs: 5000,
    });
    const ref = await run();
    expect(ref.exitCode).toBe(0);
    expect(readRecord({ context, ref })).toMatchObject({
      policyRef: context.executionPolicy.policyRef,
      policySha256: context.executionPolicy.sha256,
      executionMode: 'enforced',
      unverifiedConstraints: { schemaVersion: 1, constraints: [] },
    });
  });
  it('rejects traversal, extra command/env args and expired/cancelled runs', async () => {
    script('console.log(1)');
    await expect(
      run({ scriptPath: '../probe.cjs', timeoutMs: 100 }),
    ).rejects.toThrow('flat');
    await expect(
      run({ scriptPath: 'probe.cjs', timeoutMs: 100, env: { KEY: 'x' } }),
    ).rejects.toThrow('without command');
    context.deadline = Date.now() - 1;
    await expect(run()).rejects.toThrow('expired');
    context.deadline = Date.now() + 10000;
    fs.writeFileSync(root + '.cancel', '');
    try {
      await expect(run()).rejects.toThrow('cancelled');
    } finally {
      fs.unlinkSync(root + '.cancel');
    }
  });
  it('bounds output and records the actual truncation reason', async () => {
    script("process.stdout.write('x'.repeat(400000));setInterval(()=>{},1000)");
    const result = await run();
    expect(result.outputTruncated).toBe(true);
    expect(result.stopReason).toBe('output_limit');
    expect(
      Buffer.byteLength(result.stdoutPreview) +
        Buffer.byteLength(result.stderrPreview),
    ).toBeLessThanOrEqual(262144);
  });
  it('terminates an unfinished child under the original deadline', async () => {
    script('setInterval(()=>{},1000)');
    const result = await run({ scriptPath: 'probe.cjs', timeoutMs: 100 });
    expect(result.stopReason).toBe('timeout');
    expect(result.elapsedMs).toBeLessThan(4000);
    expect(result.exitCode).not.toBe(0);
  });
  it('uses the global deadline even when the requested check timeout is longer', async () => {
    script('setInterval(()=>{},1000)');
    context.deadline = Date.now() + 150;
    const result = await run();
    expect(result.stopReason).toBe('deadline');
    expect(result.effectiveTimeoutMs).toBeLessThanOrEqual(150);
  });
  it('observes cancellation after a child has started', async () => {
    script('setInterval(()=>{},1000)');
    const signal = setTimeout(
      () => fs.writeFileSync(root + '.cancel', ''),
      150,
    );
    try {
      const result = await run();
      expect(result.stopReason).toBe('cancelled');
      expect(result.elapsedMs).toBeLessThan(4000);
    } finally {
      clearTimeout(signal);
      if (fs.existsSync(root + '.cancel')) fs.unlinkSync(root + '.cancel');
    }
  });
  it('linux-only rejects a hard-linked script', async () => {
    script('console.log(1)');
    fs.linkSync(path.join(root, 'probe.cjs'), path.join(root, 'linked.cjs'));
    await expect(run()).rejects.toThrow('single-link');
  });
  it('linux-only refuses linked evidence roots before spawning a check', async () => {
    script('console.log(1)');
    const link = path.join(root, 'linked-root');
    fs.symlinkSync(root, link, 'dir');
    context.evidenceDirectory = link;
    await expect(run()).rejects.toThrow('Unsafe evidence directory');
  });
  it('blocks child-process creation instead of relying on cleaning already-orphaned descendants', async () => {
    script(
      "try{require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)']);console.log('unexpected')}catch(e){console.log(e.code)}",
    );
    const result = await run();
    expect(result.stdoutPreview.trim()).toBe('ERR_ACCESS_DENIED');
    expect(result.runtime.argv).toContain('--permission');
    expect(result.exitCode).toBe(0);
  });
  it('keeps the actual check child attached to the invocation process group', async () => {
    const childProcess = createRequire(__filename)('node:child_process');
    const spawn = jest.spyOn(childProcess, 'spawn');
    try {
      script("console.log('attached')");
      const result = await run();
      expect(result.exitCode).toBe(0);
      expect(spawn).toHaveBeenCalledWith(
        process.execPath,
        expect.arrayContaining(['--permission']),
        expect.objectContaining({ detached: false }),
      );
    } finally {
      spawn.mockRestore();
    }
  });
  it('records snapshot mutation and archives the original executed bytes separately', async () => {
    script(
      "const fs=require('node:fs');fs.chmodSync(__filename,0o600);fs.writeFileSync(__filename,'mutated');console.log('done')",
    );
    const result = await run();
    expect(result.script.postExecutionIntegrity).toBe('changed_or_unsafe');
    expect(
      createHash('sha256')
        .update(fs.readFileSync(result.script.archivedSourcePath))
        .digest('hex'),
    ).toBe(result.script.sha256);
    expect(fs.readFileSync(result.script.snapshotPath, 'utf8')).toBe('mutated');
  });
  it('rejects wrong JSON argument types and unknown fields before creating artifacts', async () => {
    script('console.log(1)');
    for (const args of [
      null,
      [],
      { scriptPath: 'probe.cjs', timeoutMs: '100' },
      { scriptPath: 'probe.cjs', timeoutMs: 1.2 },
      { scriptPath: 'probe.cjs', timeoutMs: 100, args: [] },
    ]) {
      await expect(run(args)).rejects.toThrow('Provide scriptPath');
    }
    expect(fs.readdirSync(root)).toEqual(['probe.cjs']);
  });
  it('validates native record hashes, run/source bindings and original archived bytes independently', async () => {
    script("console.log('observed')");
    const ref = await run();
    const checked = readRecord({ context, ref });
    expect(checked.artifactRef).toBe(ref.artifactRef);
    expect(checked).not.toHaveProperty('stdout');
    expect(recordInventory(context)).toMatchObject({
      available: true,
      complete: true,
      count: 1,
      issues: [],
    });
    for (const changed of [
      { ...context, analysisId: 'foreign' },
      { ...context, invocationId: 'foreign' },
      { ...context, repoVersions: [] },
      {
        ...context,
        executionPolicy: { ...context.executionPolicy, sha256: 'c'.repeat(64) },
      },
      {
        ...context,
        executionPolicy: createExecutionPolicySnapshot({
          enforcement: 'recorded',
          maxCheckMs: 5000,
        }),
      },
    ]) {
      expect(() => readRecord({ context: changed, ref })).toThrow('mismatch');
      expect(recordInventory(changed)).toMatchObject({
        available: true,
        complete: false,
        count: 0,
        issues: [path.basename(ref.recordPath)],
      });
    }
    expect(() =>
      readRecord({
        context,
        ref: { ...ref, recordPath: path.join(root, '..', 'foreign.json') },
      }),
    ).toThrow('path');
    expect(() =>
      readRecord({ context, ref: { ...ref, recordSha256: '0'.repeat(64) } }),
    ).toThrow('hash');
    fs.chmodSync(ref.script.archivedSourcePath, 0o600);
    fs.writeFileSync(ref.script.archivedSourcePath, 'tampered');
    expect(() => readRecord({ context, ref })).toThrow('source hash');
    expect(recordInventory(context)).toMatchObject({
      complete: false,
      count: 0,
      issues: [path.basename(ref.recordPath)],
    });
  });
  it('rejects a rewritten receipt carrying a legacy policy field even with the updated record hash', async () => {
    script("console.log('observed')");
    const ref = await run();
    const record = JSON.parse(fs.readFileSync(ref.recordPath, 'utf8'));
    record.unverifiedConstraints.network = 'deny';
    const updated = JSON.stringify(record);
    fs.chmodSync(ref.recordPath, 0o600);
    fs.writeFileSync(ref.recordPath, updated);
    expect(() =>
      readRecord({
        context,
        ref: {
          ...ref,
          recordSha256: createHash('sha256').update(updated).digest('hex'),
        },
      }),
    ).toThrow('policy');
  });
  it('reports an unavailable inventory', async () => {
    expect(
      recordInventory({
        ...context,
        evidenceDirectory: path.join(root, 'absent'),
      }),
    ).toMatchObject({ available: false, complete: false, count: 0 });
  });
  it('linux-only rejects linked records without reading them', async () => {
    script('console.log(1)');
    const ref = await run();
    const alias = path.join(
      root,
      'check-00000000-0000-0000-0000-000000000000.record.json',
    );
    fs.linkSync(ref.recordPath, alias);
    expect(recordInventory(context)).toMatchObject({
      complete: false,
      count: 0,
      issues: expect.arrayContaining([
        path.basename(alias),
        path.basename(ref.recordPath),
      ]),
    });
  });
  it('refuses record tampering and changed snapshots even when metadata claims unchanged', async () => {
    script('console.log(1)');
    const ref = await run();
    fs.chmodSync(ref.script.snapshotPath, 0o600);
    fs.writeFileSync(ref.script.snapshotPath, 'changed');
    expect(() => readRecord({ context, ref })).toThrow('snapshot changed');
    fs.chmodSync(ref.recordPath, 0o600);
    fs.writeFileSync(ref.recordPath, '{}');
    expect(() => readRecord({ context, ref })).toThrow('record hash');
  });

  it('renders inline observations for command-plan receipts only when spawnError is null', () => {
    const receipt = (spawnError: string | null | undefined) => ({
      name: 'run_tests',
      sessionId: 'entry-session',
      record: {
        artifactRef: 'check-11111111-1111-4111-8111-111111111111',
        recordSha256: 'a'.repeat(64),
        exitCode: 0,
        signal: null,
        stopReason: null,
        spawnError,
        outputTruncated: false,
        sourceVersions: context.repoVersions,
        testSelection: {
          planId: 'observe-command',
          coverage: { scenario: ['smoke'] },
        },
        script: {
          sha256: 'b'.repeat(64),
          postExecutionIntegrity: 'unchanged',
        },
        stdout: JSON.stringify({
          input: 'sum()',
          actual: { raised: 'ValueError' },
        }),
        stderr: '',
      },
    });
    const review = {
      items: [
        {
          id: 'item-1',
          observation: 'Observed ValueError',
          classification: 'defect',
          basis: 'Receipt verified.',
          references: [],
          causality: { status: 'pending' },
          pending: [],
        },
      ],
    };
    const sessions = [
      {
        entry: { sessionId: 'entry-session', status: 'idle', turns: 1 },
        output: 'Completed.',
      },
    ];
    const withNull = assembleReport(sessions, [receipt(null)], review);
    expect(withNull).toContain('**Reproduction Input**');
    expect(withNull).toContain('**Actual Output (stdout)**');
    const withoutField = assembleReport(sessions, [receipt(undefined)], review);
    expect(withoutField).toContain(
      'Execution did not leave complete verifiable output',
    );
  });

  it('rejects command plans without injected BUG_RCA_LOCAL_PROJECT and records verified receipt when isolated execution runs', async () => {
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(repoDir);
    const entry = '.ci/test.py';
    fs.mkdirSync(path.join(repoDir, '.ci'));
    const scriptText = 'print(1)\n';
    fs.writeFileSync(path.join(repoDir, entry), scriptText);
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    execFileSync('git', ['init', '--quiet'], { cwd: repoDir, env: gitEnv });
    execFileSync('git', ['add', entry], { cwd: repoDir, env: gitEnv });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-q',
        '-m',
        'init',
      ],
      { cwd: repoDir, env: gitEnv },
    );
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      env: gitEnv,
      encoding: 'utf8',
    }).trim();
    const entrySha = createHash('sha256').update(scriptText).digest('hex');
    const commandContext = {
      analysisId: 'analysis',
      invocationId: 'invocation',
      evidenceDirectory: root,
      deadline: Date.now() + 10_000,
      repoVersions: [{ repoKey: 'fixture', baseSha }],
      sourceRoots: [{ repoKey: 'fixture', baseSha, directory: repoDir }],
      executionPolicy: createExecutionPolicySnapshot({
        enforcement: 'enforced',
        maxCheckMs: 5000,
        testSelection: {
          allowed: { scenario: ['smoke'] },
          maxExecutions: 1,
          plans: [
            {
              id: 'cmd-plan',
              repoKey: 'fixture',
              baseSha,
              coverage: { scenario: ['smoke'] },
              files: [{ file: entry, sha256: entrySha }],
              command: {
                executable: '/usr/bin/python3',
                entry,
                args: [],
                timeoutMs: 3000,
              },
            },
          ],
        },
      }),
    };
    const previous = process.env.BUG_RCA_LOCAL_PROJECT;
    delete process.env.BUG_RCA_LOCAL_PROJECT;
    try {
      await expect(
        handle({
          directory: root,
          context: commandContext,
          name: 'run_tests',
          args: { planId: 'cmd-plan' },
          env: { PATH: process.env.PATH },
        }),
      ).rejects.toThrow('isolated Linux evaluation runtime');
      const admissions = jest.fn();
      const isolatedCalls: unknown[] = [];
      const result = await handle({
        directory: root,
        context: commandContext,
        name: 'run_tests',
        args: { planId: 'cmd-plan' },
        onTestAdmission: admissions,
        env: { BUG_RCA_LOCAL_PROJECT: '1', PATH: process.env.PATH },
        runIsolated: async (command: unknown, options: any) => {
          isolatedCalls.push({
            command,
            cwd: options.cwd,
            timeoutMs: options.timeoutMs,
          });
          options.beforeRun();
          return {
            interpreter: '/usr/bin/python3',
            version: 'Python 3.14.4',
            exitCode: 0,
            signal: null,
            stopped: undefined,
            stdout: '{"input":"x","actual":{"ok":true}}\n',
            stderr: '',
            outputBytes: 35,
          };
        },
      });
      expect(admissions).toHaveBeenCalledTimes(1);
      expect(isolatedCalls).toHaveLength(1);
      expect(result).toMatchObject({
        exitCode: 0,
        spawnError: null,
        stopReason: null,
        runtime: {
          isolation: 'bubblewrap',
          executable: '/usr/bin/python3',
          commit: baseSha,
        },
        testSelection: { planId: 'cmd-plan', integrityAfter: 'unchanged' },
        script: { sha256: entrySha, postExecutionIntegrity: 'unchanged' },
      });
      expect(fs.existsSync(result.script.archivedSourcePath)).toBe(true);
      const verified = readRecord({
        context: commandContext,
        ref: {
          artifactRef: result.artifactRef,
          recordPath: result.recordPath,
          recordSha256: result.recordSha256,
        },
        includeOutput: true,
      });
      expect(verified.stdout).toContain('"ok":true');
    } finally {
      if (previous !== undefined) process.env.BUG_RCA_LOCAL_PROJECT = previous;
    }
  });

  it('rejects run_tests calls carrying extra parameters such as runIsolated', async () => {
    await expect(
      handle({
        directory: root,
        context,
        name: 'run_tests',
        args: { planId: 'plan-1', runIsolated: 'bad' },
      }),
    ).rejects.toThrow('Provide only an operator test plan ID');
  });

  it('verifyReceiptRecord validates complete command-plan and Node receipts and rejects tampered fields', () => {
    const scriptBytes = Buffer.from('print("ok")\n', 'utf8');
    const scriptSha = createHash('sha256').update(scriptBytes).digest('hex');
    const baseSha = 'b'.repeat(40);
    const commandPlan = {
      id: 'cmd-1',
      repoKey: 'repo',
      baseSha,
      coverage: { suite: ['unit'] },
      files: [{ file: '.ci/test.py', sha256: scriptSha }],
      command: {
        executable: '/usr/bin/python3',
        entry: '.ci/test.py',
        args: [],
        timeoutMs: 5000,
      },
    };
    const policySnapshot = createExecutionPolicySnapshot({
      enforcement: 'enforced',
      maxCheckMs: 5000,
      testSelection: {
        allowed: { suite: ['unit'] },
        maxExecutions: 1,
        plans: [commandPlan],
      },
    });
    const baseRecord = {
      schemaVersion: 1,
      artifactRef: 'check-1',
      analysisId: 'a1',
      invocationId: 'i1',
      policyRef: policySnapshot.policyRef,
      policySha256: policySnapshot.sha256,
      executionMode: 'enforced',
      unverifiedConstraints: policySnapshot.policy,
      sourceVersions: [{ repoKey: 'repo', baseSha }],
      testSelection: {
        planId: 'cmd-1',
        coverage: { suite: ['unit'] },
        files: [{ file: '.ci/test.py', sha256: scriptSha }],
        scriptSha256: scriptSha,
        integrityAfter: 'unchanged',
      },
      script: {
        sha256: scriptSha,
        bytes: scriptBytes.length,
        postExecutionIntegrity: 'unchanged',
      },
      runtime: {
        executable: '/usr/bin/python3',
        commit: baseSha,
        isolation: 'bubblewrap',
        argv: ['.ci/test.py'],
        version: 'Python 3.14.4',
      },
      stdout: '{}',
      stderr: '',
      exitCode: 0,
      signal: null,
      stopReason: null,
      spawnError: null,
      outputTruncated: false,
    };
    expect(
      verifyReceiptRecord(baseRecord, {
        analysisId: 'a1',
        policySnapshot,
        repoVersions: [{ repoKey: 'repo', baseSha }],
        plan: commandPlan,
        expectedScriptSha256: scriptSha,
        archivedSourceBytes: scriptBytes,
        requireArchivedSource: true,
        requireComplete: true,
      }),
    ).toBe(baseRecord);

    for (const mutate of [
      (r: any) => ({ ...r, schemaVersion: 2 }),
      (r: any) => ({ ...r, policySha256: '0'.repeat(64) }),
      (r: any) => ({ ...r, sourceVersions: [{ repoKey: 'other', baseSha }] }),
      (r: any) => ({
        ...r,
        testSelection: { ...r.testSelection, integrityAfter: 'changed' },
      }),
      (r: any) => ({
        ...r,
        runtime: { ...r.runtime, isolation: 'none' },
      }),
      (r: any) => ({ ...r, outputTruncated: true }),
      (r: any) => ({ ...r, spawnError: 'spawn_failed' }),
    ]) {
      expect(() =>
        verifyReceiptRecord(mutate(baseRecord), {
          analysisId: 'a1',
          policySnapshot,
          repoVersions: [{ repoKey: 'repo', baseSha }],
          plan: commandPlan,
          expectedScriptSha256: scriptSha,
          archivedSourceBytes: scriptBytes,
          requireArchivedSource: true,
          requireComplete: true,
        }),
      ).toThrow();
    }

    expect(() =>
      verifyReceiptRecord(baseRecord, {
        analysisId: 'a1',
        requireArchivedSource: true,
      }),
    ).toThrow('Missing archived executed source');
  });
});
