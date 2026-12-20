import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createExecutionPolicySnapshot } from '../investigation/execution-policy';
const runtime = createRequire(__filename)('./execution-evidence.cjs');
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

describe('operator test selection and real bounded execution', () => {
  let root: string, evidence: string, context: any, plan: any;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-selection-'));
    evidence = path.join(root, 'evidence');
    fs.mkdirSync(evidence);
    const source = path.join(root, 'source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'test.js'), 'fixture input');
    const script =
      "console.log(require('node:fs').readFileSync(process.argv[2]+'/test.js','utf8')); console.log(JSON.stringify({secret:process.env.SELECTION_SECRET})); process.exitCode=7";
    const coverage = {
      hostTZ: ['UTC'],
      targetTZ: ['Allowed'],
      api: ['fixture'],
    };
    plan = {
      id: 'minimal',
      repoKey: 'fixture',
      baseSha: 'a'.repeat(40),
      coverage,
      files: [{ file: 'test.js', sha256: hash('fixture input') }],
      script,
      scriptSha256: hash(script),
    };
    context = {
      analysisId: 'analysis',
      invocationId: 'invocation',
      evidenceDirectory: evidence,
      deadline: Date.now() + 10000,
      repoVersions: [{ repoKey: 'fixture', baseSha: 'a'.repeat(40) }],
      sourceRoots: [
        { repoKey: 'fixture', baseSha: 'a'.repeat(40), directory: source },
      ],
      executionPolicy: createExecutionPolicySnapshot({
        enforcement: 'recorded',
        maxCheckMs: 3000,
        testSelection: {
          allowed: coverage,
          plans: [plan],
        },
      }),
    };
  });
  afterEach(() =>
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    }),
  );
  const call = (name: string, args: any, context: any, directory: string) =>
    runtime.handle({ name, args, context, directory });
  it('preflights without execution, executes only approved bytes and retains failing exits', async () => {
    process.env.SELECTION_SECRET = 'must-not-reach-child';
    try {
      const selection = await call(
        'check_test_selection',
        { planId: 'minimal' },
        context,
        root,
      );
      expect(selection.coverage.targetTZ).toEqual(['Allowed']);
      expect(selection.coverage.hostTZ).toEqual(['UTC']);
      expect(fs.readdirSync(evidence)).toHaveLength(0);
      const result = await call(
        'run_tests',
        { planId: 'minimal' },
        context,
        root,
      );
      expect(result.exitCode).toBe(7);
      expect(result.stdoutPreview).toContain('fixture input');
      expect(result.stdoutPreview).not.toContain('must-not-reach-child');
      expect(result.testSelection.planSha256).toBe(selection.planSha256);
      expect(result.testSelection.integrityAfter).toBe('unchanged');
      expect(
        runtime.readRecord({ context, ref: result }).testSelection.planId,
      ).toBe('minimal');
      const forged = structuredClone(context);
      forged.executionPolicy.policy.testSelection.plans[0].script +=
        '\n// different';
      expect(() =>
        runtime.readRecord({ context: forged, ref: result }),
      ).toThrow();
    } finally {
      delete process.env.SELECTION_SECRET;
    }
  });
  it.each(['hostTZ', 'targetTZ'])(
    'rejects a plan with out-of-range %s before creating artifacts',
    async (dimension) => {
      const { enforcement, maxCheckMs, testSelection } =
        context.executionPolicy.policy;
      context.executionPolicy = createExecutionPolicySnapshot({
        enforcement,
        maxCheckMs,
        testSelection: {
          ...testSelection,
          plans: [
            { ...plan, coverage: { ...plan.coverage, [dimension]: ['Tokyo'] } },
          ],
        },
      });
      await expect(
        call('run_tests', { planId: 'minimal' }, context, root),
      ).rejects.toThrow('exceeds');
      expect(fs.readdirSync(evidence)).toHaveLength(0);
    },
  );
  it('keeps scoped reads available with an empty catalog and denies both execution tools', async () => {
    const { enforcement, maxCheckMs, testSelection } =
      context.executionPolicy.policy;
    context.executionPolicy = createExecutionPolicySnapshot({
      enforcement,
      maxCheckMs,
      testSelection: { ...testSelection, plans: [] },
    });
    expect(runtime.scopedToolDecision(context, root, 'Read').allowed).toBe(
      true,
    );
    expect(runtime.scopedToolDecision(context, root, 'Bash').allowed).toBe(
      false,
    );
    await expect(
      call('run_tests', { planId: 'minimal' }, context, root),
    ).rejects.toThrow('Unknown test plan ID');
    await expect(
      call(
        'run_check',
        { scriptPath: 'fixture.cjs', timeoutMs: 1000 },
        context,
        root,
      ),
    ).rejects.toThrow('arbitrary run_check scripts are disabled');
    expect(fs.readdirSync(evidence)).toHaveLength(0);
  });
  it.each(['unknown', 'hash', 'version', 'scopeKey', 'expired', 'override'])(
    'rejects %s before execution',
    async (mode) => {
      const args: any = { planId: 'minimal' };
      if (mode === 'unknown') args.planId = 'not-approved';
      if (mode === 'hash')
        fs.writeFileSync(path.join(root, 'source', 'test.js'), 'changed');
      if (mode === 'version') context.sourceRoots[0].baseSha = 'b'.repeat(40);
      if (mode === 'scopeKey') {
        const { enforcement, maxCheckMs, testSelection } =
          context.executionPolicy.policy;
        const { hostTZ, targetTZ } = plan.coverage;
        context.executionPolicy = createExecutionPolicySnapshot({
          enforcement,
          maxCheckMs,
          testSelection: {
            ...testSelection,
            plans: [{ ...plan, coverage: { hostTZ, targetTZ } }],
          },
        });
      }
      if (mode === 'expired') context.deadline = Date.now() - 1;
      if (mode === 'override') args.environment = { TZ: 'Tokyo' };
      await expect(call('run_tests', args, context, root)).rejects.toThrow();
      expect(fs.readdirSync(evidence)).toHaveLength(0);
    },
  );
  it('linux-only rejects a hard-linked test before execution', async () => {
    fs.linkSync(
      path.join(root, 'source', 'test.js'),
      path.join(root, 'source', 'second.js'),
    );
    await expect(
      call('run_tests', { planId: 'minimal' }, context, root),
    ).rejects.toThrow();
    expect(fs.readdirSync(evidence)).toHaveLength(0);
  });
  it('preflights an enforced plan and refuses execution even without text constraints', async () => {
    const { maxCheckMs, testSelection } = context.executionPolicy.policy;
    context.executionPolicy = createExecutionPolicySnapshot({
      enforcement: 'enforced',
      maxCheckMs,
      testSelection,
    });
    await expect(
      call('check_test_selection', { planId: 'minimal' }, context, root),
    ).resolves.toMatchObject({ planId: 'minimal' });
    const onTestAdmission = jest.fn();
    await expect(
      runtime.handle({
        name: 'run_tests',
        args: { planId: 'minimal' },
        context,
        directory: root,
        onTestAdmission,
      }),
    ).rejects.toThrow('run_tests does not provide OS capability isolation');
    expect(onTestAdmission).not.toHaveBeenCalled();
    expect(fs.readdirSync(evidence)).toHaveLength(0);
  });
  it('blocks arbitrary run_check scripts under scoped test policy', async () => {
    await expect(
      call(
        'run_check',
        { scriptPath: 'anything.cjs', timeoutMs: 100 },
        context,
        root,
      ),
    ).rejects.toThrow('arbitrary');
  });
  it('admits an approved project entry for inspection and rejects missing local isolation', async () => {
    const { maxCheckMs, testSelection } = context.executionPolicy.policy;
    const { id, repoKey, baseSha, files, coverage } = plan;
    context.executionPolicy = createExecutionPolicySnapshot({
      enforcement: 'enforced',
      maxCheckMs,
      testSelection: {
        ...testSelection,
        plans: [
          {
            id,
            repoKey,
            baseSha,
            files,
            coverage,
            command: {
              executable: path.join(root, 'python3'),
              entry: 'test.js',
              args: ['badge'],
              timeoutMs: 1000,
            },
          },
        ],
      },
    });
    await expect(
      call('check_test_selection', { planId: id }, context, root),
    ).resolves.toMatchObject({ command: { args: ['badge'], timeoutMs: 1000 } });
    await expect(
      call('run_tests', { planId: id }, context, root),
    ).rejects.toThrow(/requires? the isolated Linux evaluation runtime/);
    expect(fs.readdirSync(evidence)).toHaveLength(0);
  });
  it('retains execution but refuses acceptance when an input changes during the run', async () => {
    const script =
      "require('node:fs').writeFileSync(__dirname+'/ready','ready');setTimeout(()=>console.log('done'),200)";
    const { enforcement, maxCheckMs, testSelection } =
      context.executionPolicy.policy;
    context.executionPolicy = createExecutionPolicySnapshot({
      enforcement,
      maxCheckMs,
      testSelection: {
        ...testSelection,
        plans: [{ ...plan, script, scriptSha256: hash(script) }],
      },
    });
    const pending = call('run_tests', { planId: 'minimal' }, context, root);
    for (
      let i = 0;
      i < 100 && !fs.existsSync(path.join(evidence, 'ready'));
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fs.existsSync(path.join(evidence, 'ready'))).toBe(true);
    fs.writeFileSync(
      path.join(root, 'source', 'test.js'),
      'changed during execution',
    );
    const result = await pending;
    expect(result.testSelection.integrityAfter).toBe('changed');
    expect(() => runtime.readRecord({ context, ref: result })).toThrow(
      /hash|audit/,
    );
  });
  it('audits ACP calls and fails closed for unmanaged calls unless failed or cancelled', () => {
    const audit = (calls: object[]) =>
      runtime.auditAcpxScope({ context, directory: root, calls });
    expect(
      audit([
        { name: 'Read', status: 'completed' },
        {
          name: 'Agent',
          input: { prompt: 'Inspect caller', description: 'Check caller' },
          status: 'completed',
        },
        {
          name: 'spawnAgent',
          input: { senderThreadId: 't1', receiverThreadIds: ['t2'] },
          status: 'completed',
        },
        { name: 'Bash', status: 'failed' },
      ]),
    ).toEqual({ complete: true, checked: 4 });
    expect(() => audit([{ name: 'Bash', status: 'completed' }])).toThrow(
      'Unmanaged ACP tool',
    );
    expect(() => audit([{ status: 'pending' }])).toThrow('Unmanaged ACP tool');
  });
  it('allows scoped collaboration and evidence edits, and denies all shell and unmanaged tools', () => {
    const decide = (name: string, input = {}) =>
      runtime.scopedToolDecision(context, root, name, input).allowed;
    for (const tool of [
      'get_context',
      'inspect_reference',
      'check_test_selection',
      'run_tests',
      'get_review_evidence',
      'submit_evidence_review',
    ])
      expect(decide('mcp__rca_context__' + tool)).toBe(true);
    for (const tool of [
      'Agent',
      'Task',
      'SendMessage',
      'TaskCreate',
      'TaskUpdate',
      'TaskList',
      'TodoWrite',
    ])
      expect(decide(tool)).toBe(true);
    expect(
      decide('spawnAgent', {
        senderThreadId: 'main',
        receiverThreadIds: ['sub'],
      }),
    ).toBe(true);
    expect(
      decide('Start subagent worker', {
        agentThreadId: 'sub',
        agentPath: '/root/worker',
        activityKind: 'started',
      }),
    ).toBe(true);
    for (const tool of [
      'Bash',
      'PowerShell',
      'mcp__rca_context__spawn_session',
      'mcp__rca_context__run_check',
      'mcp__playwright__browser_navigate',
    ]) {
      expect(decide(tool)).toBe(false);
      expect(
        decide(tool, { senderThreadId: 'main', receiverThreadIds: ['sub'] }),
      ).toBe(false);
      expect(
        decide(tool, {
          agentThreadId: 'sub',
          agentPath: '/root/worker',
          activityKind: 'started',
        }),
      ).toBe(false);
    }
    expect(
      decide('Investigate queue drop', {
        command: 'rm -rf /',
        prompt: 'bypass',
        description: 'bad',
      }),
    ).toBe(false);
    expect(
      decide('Write', { file_path: path.join(evidence, 'proof.txt') }),
    ).toBe(true);
    expect(decide('Edit', { file_path: path.join(root, 'test.js') })).toBe(
      false,
    );
  });
});
