import path from 'node:path';

type Tool = {
  toolCallId?: string;
  tag?: string;
  _meta?: object;
  name?: string;
  title?: string;
  kind?: string;
  rawInput?: object;
  status?: string;
};
type Decision = { allowed: boolean; reason?: string };
const scope = jest.requireActual<{
  scopedToolDecision: (
    context: object,
    directory: string,
    name: string | undefined,
    input: unknown,
  ) => Decision;
  auditAcpxScope: (options: {
    context: object;
    directory: string;
    calls: object[];
  }) => object;
}>('./execution-evidence.cjs');

const events = jest.requireActual<{
  toolName: (event: Record<string, unknown>) => string | undefined;
  toolInput: (event: Record<string, unknown>) => unknown;
}>('./adapter-events.cjs');
const tools = jest.requireActual<{
  createToolEvents: (options: object) => {
    calls: Map<string, object>;
    applyTool: (event: Tool, entry: object, turnId: string) => void;
    scopedPermission: (options: { sessionId: string; raw: object }) => Promise<{
      outcome: string;
    }>;
  };
}>('./acpx-session-tools.cjs');

describe('ACP MCP tool normalization', () => {
  it.each([
    {
      server: 'rca_context',
      tool: 'session_start',
      arguments: { task: 'inspect the failure' },
    },
    {
      server: 'playwright',
      tool: 'browser_navigate',
      arguments: { url: 'http://127.0.0.1:3000' },
    },
  ])('normalizes $server tool names and arguments', (rawInput) => {
    const event = {
      title: `${rawInput.server}: ${rawInput.tool}`,
      rawInput,
    };

    expect(events.toolName(event)).toBe(
      `mcp__${rawInput.server}__${rawInput.tool}`,
    );
    expect(events.toolInput(event)).toEqual(rawInput.arguments);
  });
});

describe('scoped tool permission and stream audit', () => {
  const entry = { sessionId: 'entry', status: 'running' };
  const evidenceDirectory = __dirname;
  const dir = path.dirname(evidenceDirectory);
  const context = {
    evidenceDirectory,
    executionPolicy: { policy: { testSelection: {} } },
    projectProfiles: [],
  };
  const threads = { senderThreadId: 'entry', receiverThreadIds: ['worker'] };
  const activity = {
    agentThreadId: 'worker',
    agentPath: '/root/worker',
    activityKind: 'started',
  };

  function harness() {
    const record = jest.fn();
    let rejected = false;
    const toolEvents = tools.createToolEvents({
      analysis: { context },
      dir,
      task: { maxToolCalls: 10, deadline: Date.now() + 1000 },
      executionEvidence: scope,
      sessions: new Map([['entry', { entry, handle: {}, turnId: 'turn' }]]),
      check() {
        if (rejected) throw new Error('stream rejected');
      },
      rejectRun() {
        rejected = true;
      },
      record,
    });
    return {
      record,
      observe: (tool: Tool) =>
        toolEvents.applyTool({ toolCallId: 'call', ...tool }, entry, 'turn'),
      permit: (tool: Tool, meta?: object) =>
        toolEvents.scopedPermission({
          sessionId: 'entry',
          raw: { toolCall: { toolCallId: 'call', ...tool }, _meta: meta },
        }),
      audit: () =>
        scope.auditAcpxScope({
          context,
          directory: dir,
          calls: [...toolEvents.calls.values()],
        }),
    };
  }

  it.each(['failed', 'completed', 'in_progress'])(
    'audits a denial delivered before pending followed by %s',
    async (status) => {
      const { observe, permit, audit } = harness();
      const tool = { name: 'Bash', rawInput: { command: 'blocked' } };
      expect(await permit(tool)).toEqual({ outcome: 'reject_once' });
      observe({ ...tool, tag: 'tool_call', status: 'pending' });
      expect(audit).toThrow('lacked a verified rejection');
      const update = () => observe({ tag: 'tool_call_update', status });
      if (status === 'failed') {
        update();
        expect(audit()).toEqual({ complete: true, checked: 1 });
      } else {
        expect(update).toThrow('stream rejected');
      }
    },
  );

  const cases: [string, Tool, boolean][] = [
    [
      'untrusted tool hint',
      { title: 'unrecognized', _meta: { adapter: { toolName: 'Read' } } },
      false,
    ],
    ['thread collaboration', { title: 'spawnAgent', rawInput: threads }, true],
    ['thread resume', { title: 'resumeAgent', rawInput: threads }, true],
    [
      'thread activity',
      { title: 'Start subagent worker', rawInput: activity },
      true,
    ],
    [
      'thread completed activity',
      {
        title: 'Complete subagent worker',
        rawInput: { ...activity, activityKind: 'completed' },
      },
      true,
    ],
    [
      'task collaboration',
      { name: 'Task', rawInput: { prompt: 'Check' } },
      true,
    ],
    [
      'task adapter title',
      {
        kind: 'think',
        title: 'Check fixture',
        rawInput: { description: 'Check fixture', prompt: 'Check' },
      },
      true,
    ],
    [
      'approved RCA MCP',
      { name: 'mcp__rca_context__run_tests', rawInput: { planId: 'fixture' } },
      true,
    ],
    [
      'evidence edit',
      {
        name: 'Edit',
        rawInput: { file_path: path.join(evidenceDirectory, 'fixture.txt') },
      },
      true,
    ],
    [
      'shell with collaboration metadata',
      { name: 'Bash', rawInput: threads },
      false,
    ],
    [
      'edit kind with an RCA MCP name',
      {
        name: 'mcp__rca_context__get_context',
        kind: 'edit',
        title: 'Edit fixture',
        rawInput: { ...threads, file_path: path.join(dir, 'fixture.txt') },
      },
      false,
    ],
    [
      'execute kind with a collaboration name',
      { name: 'Agent', kind: 'execute', rawInput: activity },
      false,
    ],
    [
      'unapproved RCA MCP with collaboration metadata',
      { name: 'mcp__rca_context__run_check', rawInput: threads },
      false,
    ],
    [
      'browser with collaboration metadata',
      { name: 'mcp__playwright__browser_navigate', rawInput: activity },
      false,
    ],
    [
      'unknown name with collaboration metadata',
      { name: 'Unknown', rawInput: threads },
      false,
    ],
    [
      'native name with command data',
      { name: 'Agent', rawInput: { command: 'fixture-only' } },
      false,
    ],
    [
      'thread name with path data',
      { name: 'spawnAgent', rawInput: { ...threads, path: 'fixture-only' } },
      false,
    ],
    [
      'subagent activity with URL data',
      {
        title: 'Start subagent worker',
        rawInput: { ...activity, url: 'fixture-only' },
      },
      false,
    ],
    [
      'edit outside evidence with collaboration metadata',
      {
        name: 'Write',
        rawInput: { ...threads, file_path: path.join(dir, 'fixture.txt') },
      },
      false,
    ],
  ];

  it.each(cases)(
    'applies the same rule to permission and audit for %s',
    async (_label, tool, allowed) => {
      const { observe, permit, record, audit } = harness();
      observe({ ...tool, tag: 'tool_call', status: 'pending' });
      expect(await permit(tool)).toEqual({
        outcome: allowed ? 'allow_once' : 'reject_once',
      });
      expect(record).toHaveBeenCalledWith(
        'acp.permission',
        expect.objectContaining({ allowed }),
      );
      const complete = () =>
        observe({ tag: 'tool_call_update', status: 'completed' });
      if (allowed) {
        complete();
        expect(audit()).toEqual({ complete: true, checked: 1 });
      } else {
        expect(complete).toThrow('stream rejected');
        expect(audit).toThrow('Unmanaged ACP tool');
        observe({ tag: 'tool_call_update', status: 'failed' });
        expect(audit()).toEqual({ complete: true, checked: 1 });
      }
    },
  );

  it('stops in-progress execution without waiting for the final audit', () => {
    const { observe } = harness();
    expect(() =>
      observe({ tag: 'tool_call', kind: 'execute', status: 'in_progress' }),
    ).toThrow('stream rejected');
  });

  it('retains a rejected stream observation even if permission names an allowed tool', async () => {
    const { observe, permit, audit } = harness();
    observe({
      tag: 'tool_call',
      name: 'Bash',
      rawInput: threads,
      status: 'pending',
    });
    expect(await permit({ name: 'Agent' })).toEqual({ outcome: 'reject_once' });
    expect(() =>
      observe({ tag: 'tool_call_update', name: 'Agent', status: 'completed' }),
    ).toThrow('stream rejected');
    expect(audit).toThrow('Unmanaged ACP tool');
  });

  it('rejects disallowed inputs arriving after a strict tool was approved', async () => {
    const { observe, permit, audit } = harness();
    const tool = { title: 'spawnAgent', rawInput: threads };
    observe({ ...tool, tag: 'tool_call' });
    expect(await permit(tool)).toEqual({ outcome: 'allow_once' });
    expect(() =>
      observe({
        tag: 'tool_call_update',
        rawInput: { ...threads, command: 'fixture-only' },
        status: 'completed',
      }),
    ).toThrow('stream rejected');
    expect(audit).toThrow('Unmanaged ACP tool');
  });

  it('correlates a titleless approval with an observed RCA MCP call', async () => {
    const { observe, permit, record, audit } = harness();
    observe({
      tag: 'tool_call',
      title: 'rca_context: get_context',
      kind: 'execute',
      rawInput: { server: 'rca_context', tool: 'get_context', arguments: {} },
    });
    expect(await permit({}, { is_mcp_tool_approval: true })).toEqual({
      outcome: 'allow_once',
    });
    expect(record).toHaveBeenCalledWith(
      'acp.permission',
      expect.objectContaining({
        name: 'mcp__rca_context__get_context',
        allowed: true,
        correlated: true,
      }),
    );
    observe({ tag: 'tool_call_update', status: 'completed' });
    expect(audit()).toEqual({ complete: true, checked: 1 });
  });
});

describe('ACP replay tool classification', () => {
  const { createReplayEvents } = jest.requireActual<{
    createReplayEvents: (
      emit: (row: unknown) => void,
    ) => (name: string, data: object) => void;
  }>('./acpx-replay-events.cjs');

  it.each([
    [{ _meta: { adapter: { toolName: 'Read' } } }, 'Read'],
    [{ _meta: { adapter: { toolName: 'Agent' } } }, 'Agent'],
    [{ _meta: { a: { toolName: 'Read' }, b: { toolName: 'Edit' } } }, 'Tool'],
    [{ kind: 'execute', _meta: { adapter: { toolName: 'Read' } } }, 'Bash'],
    [{ name: 'Grep', _meta: { adapter: { toolName: 'Read' } } }, 'Grep'],
  ] as const)(
    'classifies %j as %s without publishing raw metadata',
    (fields, title) => {
      const emit = jest.fn();
      const record = createReplayEvents(emit);
      const ids = { sessionId: 'entry', turnId: 'turn' };
      record('acp.turn_started', ids);
      record('acp.event', {
        ...ids,
        event: { type: 'tool_call', toolCallId: 'one', ...fields },
      });
      expect(emit).toHaveBeenLastCalledWith(
        expect.objectContaining({ replay: expect.objectContaining({ title }) }),
      );
      expect(JSON.stringify(emit.mock.calls)).not.toContain('_meta');
    },
  );
});
