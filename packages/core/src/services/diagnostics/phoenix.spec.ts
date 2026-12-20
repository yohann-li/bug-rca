import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildBugRcaPhoenixSpans, exportBugRcaToPhoenix } from './phoenix';

const ids = {
  analysisId: '11111111-1111-4111-8111-111111111111',
  traceId: 'a'.repeat(32),
  rootSpanId: 'b'.repeat(16),
};
const invocation = '22222222-2222-4222-8222-222222222222';
const timestamp = '2026-10-21T10:00:00.000Z';
const event = (event: string, rest: Record<string, unknown> = {}) => ({
  event,
  timestamp,
  ...rest,
});
const attrs = (span: ReturnType<typeof buildBugRcaPhoenixSpans>[number]) =>
  Object.fromEntries(
    span.attributes.map(({ key, value }) => [key, Object.values(value)[0]]),
  );
const actual = JSON.parse(
  readFileSync(
    path.join(__dirname, '../fixtures/glm-1308-response.json'),
    'utf8',
  ),
) as { body: unknown; headers: unknown; status: number };

describe('Phoenix RCA trace bridge', () => {
  afterEach(() => jest.restoreAllMocks());
  it('keeps a failed model call with a 1308 response even with no assistant output', () => {
    const spans = buildBugRcaPhoenixSpans({
      ...ids,
      events: [
        event('trace.start'),
        event('model.submit', { invocation, spanId: ids.rootSpanId }),
        event('analysis.result', { status: 'failed', stopReason: 'TIMEOUT' }),
        event('trace.end'),
      ],
      diagnostics: [
        {
          invocation,
          rows: [
            event('cli.invocation', {
              role: 'commander',
              sessionId: 'session-1',
            }),
            event('http.request', {
              requestId: 'r',
              method: 'POST',
              url: 'https://open.bigmodel.cn/api/anthropic/v1/messages',
            }),
            event('http.request_body', {
              requestId: 'r',
              body: { model: 'glm-5.3-flash', messages: [] },
            }),
            event('http.response', {
              requestId: 'r',
              status: actual.status,
              headers: actual.headers,
            }),
            event('http.response_body', {
              requestId: 'r',
              body: actual.body,
              complete: true,
            }),
          ],
        },
      ],
    });
    expect(spans).toHaveLength(3);
    const model = spans.find((span) => span.name === 'model.request')!;
    expect(model.status.code).toBe(2);
    expect(attrs(model)).toMatchObject({
      'http.response.status_code': '429',
      'llm.model_name': 'glm-5.3-flash',
      'rca.role': 'commander',
      'rca.response_complete': true,
    });
    expect(String(attrs(model)['output.value'])).toContain('1308');
    expect(spans.every((span) => span.traceId === ids.traceId)).toBe(true);
    expect(
      spans.find((span) => span.name === 'rca.analysis')?.status.code,
    ).toBe(2);
  });
  it('correlates observed model and tool IDs, keeping missing tool results visibly incomplete', () => {
    const spans = buildBugRcaPhoenixSpans({
      ...ids,
      events: [event('trace.start'), event('trace.end')],
      diagnostics: [
        {
          invocation,
          rows: [
            event('cli.invocation', { role: 'rootCause' }),
            event('http.request', { requestId: 'r' }),
            event('http.response', { requestId: 'r', status: 200 }),
            event('http.response_body', {
              requestId: 'r',
              complete: true,
              body: 'event: message_start\ndata: {"type":"message_start","message":{"id":"message-1","usage":{"input_tokens":10}}}\n\ndata: {"usage":{"output_tokens":3}}\n\n',
            }),
            event('cli.event', {
              data: {
                type: 'assistant',
                message: {
                  id: 'message-1',
                  content: [
                    {
                      type: 'tool_use',
                      id: 'call-1',
                      name: 'Read',
                      input: { file: 'a.ts' },
                    },
                    { type: 'tool_use', id: 'call-2', name: 'Bash', input: {} },
                  ],
                },
              },
            }),
            event('cli.event', {
              data: {
                type: 'user',
                message: {
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: 'call-1',
                      content: 'file data',
                    },
                  ],
                },
              },
            }),
          ],
        },
      ],
    });
    const model = spans.find((span) => span.name === 'model.request')!;
    expect(attrs(model)).toMatchObject({
      'llm.token_count.prompt': '10',
      'llm.token_count.completion': '3',
    });
    const read = spans.find((span) => span.name === 'Read')!,
      bash = spans.find((span) => span.name === 'Bash')!;
    expect(read.parentSpanId).toBe(model.spanId);
    expect(read.status.code).toBe(1);
    expect(bash.status.code).toBe(2);
    expect(attrs(bash)['rca.tool_completed']).toBe(false);
  });
  it('keeps stage relations for engines without HTTP diagnostics', () => {
    const stage = 'c'.repeat(16),
      span = 'd'.repeat(16);
    const spans = buildBugRcaPhoenixSpans({
      ...ids,
      diagnostics: [],
      events: [
        event('trace.start'),
        event('stage.start', { spanId: stage, name: 'classifying' }),
        event('span.start', {
          spanId: span,
          parentSpanId: stage,
          name: 'model.prompt',
        }),
        event('span.end', { spanId: span, outcome: 'success' }),
        event('stage.end', { spanId: stage }),
        event('trace.end'),
      ],
    });
    expect(spans.find((row) => row.spanId === span)?.parentSpanId).toBe(stage);
    expect(spans).toHaveLength(3);
  });
  it.each([200, 401, 503])(
    'persists replayable OTLP JSON before export and checks Collector HTTP %s',
    async (status) => {
      const root = mkdtempSync(path.join(tmpdir(), 'rca-phoenix-'));
      try {
        writeFileSync(
          path.join(root, 'trace.jsonl'),
          JSON.stringify(event('trace.start')) +
            '\n' +
            JSON.stringify(event('trace.end')),
        );
        const fetcher = jest
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response('{}', { status }));
        const exported = exportBugRcaToPhoenix(root, ids, {
          endpoint: 'http://collector:4318/v1/traces',
          project: 'rca-test',
          apiKey: 'contract-ingest-key',
        });
        if (status === 200)
          expect(await exported).toMatchObject({
            status: 'exported',
            spans: 1,
          });
        else await expect(exported).rejects.toThrow(`HTTP ${status}`);
        const file = readFileSync(
          path.join(root, 'phoenix-export.json'),
          'utf8',
        );
        expect(file).not.toContain('contract-ingest-key');
        expect(file).toContain('rca-test');
        expect(fetcher).toHaveBeenCalledWith(
          expect.any(URL),
          expect.objectContaining({
            redirect: 'error',
            headers: expect.objectContaining({
              authorization: 'Bearer contract-ingest-key',
            }),
          }),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('preserves request order and correlates interleaved responses across malformed lines', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'rca-phoenix-'));
    try {
      writeFileSync(
        path.join(root, 'trace.jsonl'),
        JSON.stringify(event('trace.start')),
      );
      writeFileSync(
        path.join(root, 'model-' + invocation + '.jsonl'),
        [
          event('cli.invocation'),
          event('http.request', { requestId: 'a' }),
          event('http.request', { requestId: 'b' }),
          event('http.response', { requestId: 'b', status: 429 }),
          event('http.response', { requestId: 'a', status: 200 }),
        ]
          .map((row) => JSON.stringify(row))
          .join('\r\n{broken\r\n\r\n'),
      );
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
      await exportBugRcaToPhoenix(root, ids, {
        endpoint: 'http://collector/v1/traces',
      });
      const data = JSON.parse(
        readFileSync(path.join(root, 'phoenix-export.json'), 'utf8'),
      );
      const spans: ReturnType<typeof buildBugRcaPhoenixSpans> =
        data.batches[0].resourceSpans[0].scopeSpans[0].spans;
      expect(
        spans.filter((span) => span.name === 'model.request').map(attrs),
      ).toMatchObject([
        { 'rca.http_attempt_id': 'a', 'http.response.status_code': '200' },
        { 'rca.http_attempt_id': 'b', 'http.response.status_code': '429' },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('does not treat a partial Collector rejection as complete export', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'rca-phoenix-'));
    try {
      writeFileSync(
        path.join(root, 'trace.jsonl'),
        JSON.stringify(event('trace.start')),
      );
      jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          new Response('{"partialSuccess":{"rejectedSpans":"1"}}'),
        );
      await expect(
        exportBugRcaToPhoenix(root, ids, {
          endpoint: 'http://collector/v1/traces',
        }),
      ).rejects.toThrow('partially rejected');
      expect(await exportBugRcaToPhoenix(root, ids, {})).toMatchObject({
        status: 'disabled',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
