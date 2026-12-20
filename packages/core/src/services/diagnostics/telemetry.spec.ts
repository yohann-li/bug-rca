import {
  BugRcaTelemetry,
  summarizeToolInput,
  telemetryFingerprint,
  type BugRcaMessage,
} from './telemetry';
import { BugRcaTrace, traceReference } from './trace';

describe('BugRcaTelemetry', () => {
  it('gives stable keyed equality fingerprints without including command/script or secret values', () => {
    const command =
      'node -e "Authorization=Bearer private-token"; git show HEAD:apps/pc/src/a.ts';
    const a = summarizeToolInput('bash', { command, password: 'password123' });
    expect(a).toMatchObject({
      executables: 'node,git',
      commandKind: 'git-inspection',
      commandChars: command.length,
    });
    expect(a.inputFingerprint).toBe(
      summarizeToolInput('bash', { command, password: 'password123' })
        .inputFingerprint,
    );
    expect(a.inputFingerprint).not.toBe(
      summarizeToolInput('bash', { command: command + ' changed' })
        .inputFingerprint,
    );
    expect(JSON.stringify(a)).not.toMatch(
      /Bearer|private-token|password123|HEAD/,
    );
    expect(telemetryFingerprint('x')).toBe(telemetryFingerprint('x'));
    expect(telemetryFingerprint({ b: 2, a: { d: 4, c: 3 } })).toBe(
      telemetryFingerprint({ a: { c: 3, d: 4 }, b: 2 }),
    );
  });
  it('keeps source paths and route shapes while dropping queries, ids, secrets and scripts', () => {
    expect(
      summarizeToolInput('read', {
        filePath: '/workspace/fixture-app/apps/pc/src/page.tsx',
      }),
    ).toMatchObject({ sourcePath: 'apps/pc/src/page.tsx' });
    for (const filePath of [
      '/workspace/fixture-app/apps/pc/.env.local',
      'apps/pc/../../secret',
      '/home/user/private.key',
    ]) {
      expect(summarizeToolInput('read', { filePath }).sourcePath).toBe(
        'withheld',
      );
    }
    expect(
      summarizeToolInput('playwright_browser_navigate', {
        url: 'https://example.invalid/api/v1/example/records/123456789?token=secret',
      }),
    ).toMatchObject({ requestPath: '/api/v1/example/records/:id' });
    expect(
      summarizeToolInput('playwright_browser_evaluate', {
        function: '() => fetch("secret")',
      }),
    ).toMatchObject({ scriptChars: 21 });
  });
  it('observes every completed tool turn plus its incomplete successor, with parent linkage and error classification', () => {
    const event = jest.fn(),
      progress = jest.fn();
    const observer = new BugRcaTelemetry({
      event,
      progress,
    } as unknown as BugRcaTrace);
    const rows: BugRcaMessage[] = [
      {
        info: {
          id: 'msg1',
          role: 'assistant',
          modelID: 'glm-5.3',
          providerID: 'zhipuai-coding-plan',
          time: { created: 100, completed: 300 },
          finish: 'tool-calls',
          tokens: { input: 42, output: 5, reasoning: 7 },
        },
        parts: [
          {
            type: 'tool',
            callID: 'call1',
            tool: 'bash',
            state: {
              status: 'error',
              input: { command: 'cat secret' },
              time: { start: 240, end: 280 },
              error: 'ENOENT private detail',
              output: 'private output',
            },
          },
        ],
      },
      {
        info: { id: 'msg2', role: 'assistant', time: { created: 301 } },
        parts: [],
      },
    ];
    observer.observe(
      'child',
      'parent',
      rows,
      { type: 'retry', attempt: 2, message: 'private retry error' },
      false,
    );
    const calls = event.mock.calls;
    expect(calls).toContainEqual([
      'session.observed',
      {
        session: traceReference('child'),
        parentSession: traceReference('parent'),
      },
    ]);
    expect(calls).toContainEqual([
      'model.round',
      expect.objectContaining({
        message: traceReference('msg1'),
        parentSession: traceReference('parent'),
        durationMs: 200,
        finish: 'tool-calls',
        inputTokens: 42,
        model: 'glm-5.3',
      }),
    ]);
    expect(calls).toContainEqual([
      'tool.state',
      expect.objectContaining({
        state: 'error',
        durationMs: 40,
        errorKind: 'not-found',
      }),
    ]);
    expect(progress).toHaveBeenCalledWith(
      'child',
      expect.objectContaining({
        completed: false,
        pendingTools: 0,
        retryAttempt: 2,
        sessionStatus: 'retry',
      }),
      false,
    );
    expect(JSON.stringify(calls)).not.toMatch(
      /private detail|private output|cat secret|private retry error/,
    );
    const count = event.mock.calls.length;
    observer.observe('child', 'parent', rows, { type: 'busy' }, true);
    expect(event.mock.calls).toHaveLength(count);
    rows[1].info.time!.completed = 500;
    rows[1].info.finish = 'stop';
    observer.observe('child', 'parent', rows, { type: 'idle' }, false);
    expect(event.mock.calls).toHaveLength(count + 1);
  });
});
