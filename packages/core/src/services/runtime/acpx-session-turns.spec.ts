const { createSessionTurns } = jest.requireActual<{
  createSessionTurns: (deps: Record<string, unknown>) => {
    turnOutput: (
      handle: object,
      sessionId: string,
      turnId: string,
      prompt: string,
      attachments: unknown,
      onEvent: (event: unknown) => void,
      onPermissionRequest?: unknown,
    ) => Promise<string>;
  };
}>('./acpx-session-turns.cjs');

function makeTurns(events: Array<Record<string, unknown>>) {
  const controller = new AbortController();
  return createSessionTurns({
    getRuntime: () => ({
      startTurn: () => ({
        events: (async function* () {
          for (const event of events) yield event;
        })(),
        result: Promise.resolve({
          status: 'completed',
          stopReason: 'end_turn',
        }),
        cancel: async () => undefined,
      }),
    }),
    task: {},
    config: {},
    context: {},
    workspace: '.',
    sessions: new Map(),
    manifest: { sessions: [] },
    signal: controller.signal,
    check: () => undefined,
    remaining: () => 5_000,
    record: () => undefined,
    archiveManifest: () => undefined,
    applyTool: () => undefined,
  });
}

describe('ACP turn output streaming', () => {
  it('separates output segments interrupted by tool calls or thought chunks', async () => {
    const turns = makeTurns([
      { type: 'text_delta', stream: 'output', text: '进度说明结束。' },
      {
        type: 'tool_call',
        toolCallId: 't1',
        title: 'run_check',
        status: 'completed',
      },
      { type: 'text_delta', stream: 'thought', text: 'preparing final block' },
      { type: 'text_delta', stream: 'output', text: '' },
      { type: 'text_delta', stream: 'output', text: '```json\n' },
      {
        type: 'text_delta',
        stream: 'output',
        text: '{"observed":true}\n```',
      },
    ]);

    const output = await turns.turnOutput(
      {},
      's1',
      'turn-1',
      'p',
      undefined,
      () => undefined,
    );
    expect(output).toBe('进度说明结束。\n\n```json\n{"observed":true}\n```');
  });

  it('does not insert breaks across status updates or duplicate existing newlines', async () => {
    const turns = makeTurns([
      { type: 'text_delta', stream: 'output', text: 'Hello' },
      { type: 'status', tag: 'usage_update', text: 'usage' },
      { type: 'text_delta', stream: 'output', text: ' world\n' },
      {
        type: 'tool_call',
        toolCallId: 't2',
        title: 'Read',
        status: 'completed',
      },
      { type: 'text_delta', stream: 'output', text: 'Next line' },
      {
        type: 'tool_call',
        toolCallId: 't3',
        title: 'Read',
        status: 'completed',
      },
      { type: 'text_delta', stream: 'output', text: '\nAlready broken' },
    ]);

    const output = await turns.turnOutput(
      {},
      's1',
      'turn-2',
      'p',
      undefined,
      () => undefined,
    );
    expect(output).toBe('Hello world\nNext line\nAlready broken');
  });
});
