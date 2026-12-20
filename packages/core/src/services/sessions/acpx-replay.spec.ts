import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AcpxReplay } from './acpx-replay';

describe('ACP Replay bundle receipts', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'rca-replay-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('keeps an empty failed invocation without inventing a session or an attempt', async () => {
    const replay = new AcpxReplay(randomUUID(), randomUUID());
    const directory = await replay.publish(root, 'failed');
    expect(await readdir(root)).toEqual([path.basename(directory)]);
    const read = async (file: string) =>
      JSON.parse(await readFile(path.join(directory, file), 'utf8'));
    expect(await read('manifest.json')).toMatchObject({
      status: 'failed',
      sessions: [],
    });
    expect(await read('projections/steps.json')).toEqual([]);
    expect(await read('flow.json')).toMatchObject({
      startAt: '',
      nodes: {},
      edges: [],
    });
  });

  it('rejects unsafe run identity and ignores unattributed lifecycle records', async () => {
    expect(() => new AcpxReplay('../outside', randomUUID())).toThrow(
      'Invalid replay scope',
    );
    const replay = new AcpxReplay(randomUUID(), randomUUID());
    const at = new Date().toISOString();
    const sessionId = randomUUID();
    replay.observe({ kind: 'session', at, role: 'entry', sessionId });
    replay.observe({
      kind: 'turn',
      at,
      sessionId: randomUUID(),
      turnId: randomUUID(),
    });
    replay.observe({ kind: 'turn', at, sessionId, turnId: 'wrong' });
    const turnId = randomUUID();
    replay.observe({ kind: 'turn', at, sessionId, turnId });
    const directory = await replay.publish(root, 'timed_out');
    const state = JSON.parse(
      await readFile(path.join(directory, 'projections/run.json'), 'utf8'),
    );
    expect(state.status).toBe('timed_out');
    expect(state.statusDetail).toContain('Replay records are incomplete');
    expect(state.steps).toHaveLength(1);
    expect(state.steps[0]).toMatchObject({
      outcome: 'timed_out',
      output: { acpSessionId: sessionId, turnId },
      trace: {
        conversation: {
          eventStartSeq: 1,
          eventEndSeq: 1,
          messageStart: 0,
          messageEnd: 0,
        },
      },
    });
  });

  it('records native Agent tool categories and collaborating agent IDs while ignoring legacy worker roles', async () => {
    const replay = new AcpxReplay(randomUUID(), randomUUID());
    const at = new Date().toISOString();
    const sessionId = randomUUID();
    const workerId = randomUUID();
    const collabId = randomUUID();
    const turnId = randomUUID();
    replay.observe({ kind: 'session', at, role: 'entry', sessionId });
    replay.observe({
      kind: 'session',
      at,
      role: 'worker',
      sessionId: workerId,
    });
    replay.observe({ kind: 'turn', at, sessionId, turnId });
    replay.observe({
      kind: 'tool',
      at,
      sessionId,
      turnId,
      tool: 1,
      title: 'Agent',
      status: 'completed',
      agentIds: [collabId, sessionId],
    });
    replay.observe({ kind: 'finish', at, sessionId, turnId, status: 'idle' });
    const directory = await replay.publish(root, 'completed');
    const manifest = JSON.parse(
      await readFile(path.join(directory, 'manifest.json'), 'utf8'),
    );
    const steps = JSON.parse(
      await readFile(
        path.join(directory, manifest.paths.stepsProjection),
        'utf8',
      ),
    );
    expect(manifest.sessions).toHaveLength(1);
    expect(steps[0].output).toMatchObject({
      acpSessionId: sessionId,
      collaboratingAgentIds: [collabId],
    });
    expect(
      await readFile(
        path.join(directory, manifest.sessions[0].eventsPath),
        'utf8',
      ),
    ).toContain('"Agent"');
  });
});
