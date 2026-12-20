import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

describe('read-only ACP work reports (actual Node CLI)', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-reports-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const chunk = (id: string | null, messageId: string, text: string) => ({
    params: {
      sessionId: id,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: { type: 'text', text },
      },
    },
  });
  function read(rows: unknown[], sessionId = 'worker-a') {
    const log = rows
      .map((r) => (typeof r === 'string' ? r : JSON.stringify(r)))
      .join('\n');
    const file = path.join(root, 'stdout.log');
    fs.writeFileSync(file, log);
    const result = spawnSync(
      process.execPath,
      [
        path.join(__dirname, '../runtime/acp-reports.cjs'),
        '--input',
        file,
        '--session',
        sessionId,
      ],
      { encoding: 'utf8' },
    );
    expect(fs.readFileSync(file, 'utf8')).toBe(log);
    return result;
  }
  it('keeps complete, repeated and interleaved body chunks despite trailing metadata', () => {
    const result = read([
      { id: 1, method: 'session/prompt', params: { sessionId: 'worker-a' } },
      { id: 2, method: 'session/prompt', params: { sessionId: 'worker-b' } },
      chunk('worker-a', 'progress', '已核验保存调用链。'),
      chunk('worker-b', 'other', '另一会话，不得混入。'),
      chunk('worker-a', 'final', '备注位置待澄清。'),
      chunk('worker-a', 'final', '备注位置待澄清。'),
      { id: 1, result: { stopReason: 'end_turn' } },
      { id: 2, result: { stopReason: 'end_turn' } },
      {
        params: {
          sessionId: 'worker-a',
          update: { sessionUpdate: 'usage_update', used: 123 },
        },
      },
    ]);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout).sessions[0];
    expect(report.sessionId).toBe('worker-a');
    expect(report.body).toBe(
      '已核验保存调用链。备注位置待澄清。备注位置待澄清。',
    );
    expect(
      report.messages.map((m: { messageId: string }) => m.messageId),
    ).toEqual(['progress', 'final']);
    expect(report.messages[1].chunks).toHaveLength(2);
    expect(report.complete).toBe(true);
  });
  it.each(['unfinished', 'error', 'unattributed'])(
    'retains partial evidence but does not mark %s output complete',
    (state) => {
      const rows: unknown[] = [
        { id: 1, method: 'session/prompt', params: { sessionId: 'worker-a' } },
        chunk('worker-a', 'm', '阶段证据'),
        'stderr: native warning',
      ];
      if (state !== 'unfinished')
        rows.push({ id: 1, result: { stopReason: 'end_turn' } });
      if (state === 'error')
        rows.push({ id: 1, error: { message: 'transport failed' } });
      if (state === 'unattributed')
        rows.push(chunk(null, 'missing', '不能猜会话身份'));
      const result = read(rows);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.sessions[0].body).toBe('阶段证据');
      expect(parsed.sessions[0].complete).toBe(false);
      expect(parsed.unparsedLines).toEqual([3]);
    },
  );
  it('rejects an unknown session instead of using the last observed identity', () => {
    const result = read([chunk('worker-b', 'm', '不可替代')]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Specified real sessionId was not found');
  });
});
