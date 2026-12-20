import { createRequire } from 'node:module';

const { createControlDispatcher } = createRequire(__filename)(
  './acpx-control-server.cjs',
) as {
  createControlDispatcher: (options: object) => {
    dispatch: (route: string, body: object) => Promise<unknown>;
    hasObservedContext: (sessionId: string) => boolean;
  };
};

function fixture({
  closing = false,
  calls,
}: {
  closing?: boolean;
  calls?: Map<string, Record<string, unknown>>;
} = {}) {
  const signal = new AbortController().signal;
  const record = jest.fn();
  const entry = {
    entry: {
      sessionId: 'entry-session',
      name: 'rca-entry',
      role: 'entry',
      status: 'running',
    },
    turnId: 'turn-entry',
    output: '',
  };
  const sessions = new Map([['entry', entry]]);
  const evidence = {
    testBudget: jest.fn(() => ({ remainingTestExecutions: 1 })),
    reviewEvidence: jest.fn(() => ({
      evidence: [],
      artifacts: [],
      nextOffset: null,
    })),
    submitReview: jest.fn(() => ({ accepted: true, gaps: [] })),
    runSelectedTest: jest.fn(async () => ({ artifactRef: 'check-1' })),
    readReviewReference: jest.fn(() => ({ content: 'probe' })),
    recordReceipt: jest.fn(() => ({ recorded: true })),
  };
  const activeCalls =
    calls ??
    new Map<string, Record<string, unknown>>([
      [
        'call-get-context',
        {
          sessionId: 'entry-session',
          turnId: 'turn-entry',
          name: 'mcp__rca_context__get_context',
          status: 'in_progress',
        },
      ],
      [
        'call-inspect',
        {
          sessionId: 'entry-session',
          turnId: 'turn-entry',
          name: 'mcp__rca_context__inspect_reference',
          observedInput: { kind: 'artifact', file: 'probe.cjs' },
          status: 'in_progress',
        },
      ],
      [
        'call-run-tests',
        {
          sessionId: 'entry-session',
          turnId: 'turn-entry',
          name: 'mcp__rca_context__run_tests',
          observedInput: { planId: 'isolate', timeoutMs: 1000 },
          status: 'in_progress',
        },
      ],
      [
        'call-submit',
        {
          sessionId: 'entry-session',
          turnId: 'turn-entry',
          name: 'mcp__rca_context__submit_evidence_review',
          status: 'in_progress',
        },
      ],
    ]);
  const { dispatch, hasObservedContext } = createControlDispatcher({
    sessions,
    evidence,
    calls: activeCalls,
    signal,
    check: () => signal.throwIfAborted(),
    isClosing: () => closing,
    record,
  });
  return { entry, evidence, dispatch, hasObservedContext, record, activeCalls };
}

describe('ACP control dispatcher', () => {
  it('observes context, reports tool and test budgets, and delegates deterministic review routes', async () => {
    const { evidence, dispatch, hasObservedContext, record } = fixture();
    expect(hasObservedContext('entry-session')).toBe(false);
    await expect(
      dispatch('/context-observed', { callerSessionKey: 'entry' }),
    ).resolves.toEqual({
      toolCallsUsed: 4,
      remainingTestExecutions: 1,
      currentSession: {
        sessionId: 'entry-session',
        role: 'entry',
        name: 'rca-entry',
      },
    });
    expect(hasObservedContext('entry-session')).toBe(true);
    expect(record).toHaveBeenCalledWith('acp.context_observed', {
      sessionId: 'entry-session',
    });

    await expect(
      dispatch('/review-evidence', { callerSessionKey: 'entry', offset: 0 }),
    ).resolves.toEqual({ evidence: [], artifacts: [], nextOffset: null });
    await expect(
      dispatch('/inspect-review-reference', {
        callerSessionKey: 'entry',
        args: { kind: 'artifact', file: 'probe.cjs' },
      }),
    ).resolves.toEqual({ content: 'probe' });
    expect(evidence.readReviewReference).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'turn-entry' }),
      { kind: 'artifact', file: 'probe.cjs' },
      true,
    );
    await expect(
      dispatch('/run-selected-test', {
        callerSessionKey: 'entry',
        args: { planId: 'isolate', timeoutMs: 1000 },
      }),
    ).resolves.toEqual({ artifactRef: 'check-1' });
    expect(evidence.runSelectedTest).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'turn-entry' }),
      { planId: 'isolate', timeoutMs: 1000 },
      expect.any(AbortSignal),
      true,
    );
    await expect(
      dispatch('/submit-review', { callerSessionKey: 'entry', items: [] }),
    ).resolves.toEqual({ accepted: true, gaps: [] });
    await expect(
      dispatch('/tool-record', {
        callerSessionKey: 'entry',
        name: 'run_check',
        receipt: {},
      }),
    ).resolves.toEqual({ recorded: true });
    expect(evidence.recordReceipt).toHaveBeenCalledTimes(1);
  });

  it('distinguishes delegated native subagent calls from direct entry MCP tool calls', async () => {
    const { evidence, dispatch, hasObservedContext, record } = fixture({
      calls: new Map(),
    });
    await expect(
      dispatch('/context-observed', { callerSessionKey: 'entry' }),
    ).resolves.toMatchObject({ toolCallsUsed: 0 });
    expect(hasObservedContext('entry-session')).toBe(false);
    expect(record).toHaveBeenCalledWith('acp.context_observed', {
      sessionId: 'entry-session',
      delegated: true,
    });

    await expect(
      dispatch('/inspect-review-reference', {
        callerSessionKey: 'entry',
        args: { kind: 'artifact', file: 'probe.cjs' },
      }),
    ).resolves.toEqual({ content: 'probe' });
    expect(evidence.readReviewReference).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'turn-entry' }),
      { kind: 'artifact', file: 'probe.cjs' },
      false,
    );

    await expect(
      dispatch('/run-selected-test', {
        callerSessionKey: 'entry',
        args: { planId: 'isolate', timeoutMs: 1000 },
      }),
    ).resolves.toEqual({ artifactRef: 'check-1' });
    expect(evidence.runSelectedTest).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'turn-entry' }),
      { planId: 'isolate', timeoutMs: 1000 },
      expect.any(AbortSignal),
      false,
    );

    await expect(
      dispatch('/submit-review', { callerSessionKey: 'entry', items: [] }),
    ).rejects.toThrow('Only the entry session can submit_evidence_review');
    expect(evidence.submitReview).not.toHaveBeenCalled();
  });

  it('rejects unknown routes, foreign callers, non-run_check tool records, and closing invocations', async () => {
    const { entry, dispatch } = fixture();
    await expect(
      dispatch('/spawn-session', { callerSessionKey: 'entry' }),
    ).rejects.toThrow('Unknown RCA control route');
    await expect(
      dispatch('/tool-record', {
        callerSessionKey: 'entry',
        name: 'run_tests',
      }),
    ).rejects.toThrow('Only local check receipts use this route');
    await expect(
      dispatch('/context-observed', { callerSessionKey: 'unknown' }),
    ).rejects.toThrow('Unknown or inactive ACP caller');
    entry.entry.status = 'idle';
    await expect(
      dispatch('/context-observed', { callerSessionKey: 'entry' }),
    ).rejects.toThrow('Unknown or inactive ACP caller');

    const closing = fixture({ closing: true });
    await expect(
      closing.dispatch('/context-observed', { callerSessionKey: 'entry' }),
    ).rejects.toThrow('closing');
  });
});
