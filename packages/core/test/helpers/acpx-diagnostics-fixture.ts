import { randomUUID } from 'node:crypto';
import type {
  AcpxSession,
  AcpxSessionManifest,
} from '../../src/services/sessions/acpx-manifest';

export function acpxDiagnosticsFixture(
  turns = 2,
  options: {
    analysisId?: string;
    traceId?: string;
    invocationId?: string;
    entrySessionId?: string;
    prompt?: string;
  } = {},
) {
  const analysisId = options.analysisId ?? randomUUID();
  const traceId = options.traceId ?? 'a'.repeat(32);
  const invocationId = options.invocationId ?? randomUUID();
  const entrySessionId = options.entrySessionId ?? randomUUID();
  const prompt = options.prompt ?? '分析合成 Bug，自主协作并核对证据';
  const createdAt = new Date(Date.UTC(2026, 10, 2, 10, 0, 0)).toISOString();
  const entry: AcpxSession = {
    sessionKey: 'entry-' + analysisId,
    sessionId: entrySessionId,
    name: 'ACP 入口',
    role: 'entry',
    createdAt,
    status: 'idle',
    turns,
    lastOutputPreview: '',
    error: null,
  };
  const manifest: AcpxSessionManifest = {
    analysisId,
    invocationId,
    entrySessionId,
    sessions: [entry],
  };
  const records: Record<string, unknown>[] = [
    { event: 'archive.scope', data: { analysisId, traceId, invocationId } },
    { event: 'sessions.manifest', data: manifest },
    { event: 'cli.input', input: { prompt } },
    {
      event: 'acp.session_started',
      data: { ...entry, analysisId, invocationId },
    },
  ];
  const acpEvent = (sessionId: string, event: object, turnId = 'turn') => ({
    event: 'acp.event',
    data: { sessionId, turnId, event },
  });
  for (let index = 0; index < turns; index++) {
    const turnId = 'turn-' + index;
    records.push(
      {
        event: 'acp.turn_started',
        data: {
          sessionId: entrySessionId,
          turnId,
          prompt: index === 0 ? prompt : '继续复核证据',
        },
      },
      acpEvent(
        entrySessionId,
        {
          type: 'text_delta',
          stream: 'output',
          text: '入口输出 ' + index,
        },
        turnId,
      ),
      acpEvent(
        entrySessionId,
        {
          type: 'tool_call',
          tag: 'tool_call',
          title: 'Agent',
          toolCallId: 'collab-id-' + index,
          rawInput: {
            description: 'Inspect module ' + index,
            prompt: 'Inspect module ' + index,
            subagent_type: 'Explore',
          },
        },
        turnId,
      ),
      acpEvent(
        entrySessionId,
        {
          type: 'tool_call',
          tag: 'tool_call',
          title: 'Read',
          toolCallId: 'same-read-id',
          rawInput: { file_path: 'src/' + index + '.ts' },
        },
        turnId,
      ),
      acpEvent(
        entrySessionId,
        {
          type: 'tool_call',
          tag: 'tool_call_update',
          toolCallId: 'same-read-id',
          status: 'completed',
          rawOutput: '源码 ' + index,
        },
        turnId,
      ),
    );
  }
  const archive = () => ({
    analysisId,
    traceId,
    invocation: invocationId,
    text: records.map((row) => JSON.stringify(row)).join('\n'),
  });
  return {
    manifest,
    records,
    archive,
    acpEvent,
    analysisId,
    traceId,
    invocationId,
  };
}

export const fiveSessionFixture = acpxDiagnosticsFixture(4);
