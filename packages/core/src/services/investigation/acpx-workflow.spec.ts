import { analysisDelivery } from '../../../test/helpers/analysis-delivery';
import {
  runBugRcaAcpxWorkflow,
  BUG_RCA_REPORT_MAX_CHARS,
} from './acpx-workflow';
import { BugRcaAcpxError } from './acpx-agent.service';
describe('ACP natural-language report', () => {
  it.each([
    '# 报告\n发现权限问题，尚有缺口。',
    '说明文字\n\n```json\n{"category":"code_defect"}\n```\n后续说明',
    '  # 结论\n此报告声称已确认代码缺陷\n  ',
  ])('retains prose verbatim without promoting claims (%#)', async (text) => {
    const ask = jest.fn().mockResolvedValue(analysisDelivery(text)),
      checkpoint = jest.fn();
    const result = await runBugRcaAcpxWorkflow({
      prompt: () => '六行启动说明',
      ask,
      stage: jest.fn(),
      checkpoint,
    });
    expect(ask).toHaveBeenCalledWith('六行启动说明');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(result.report.text).toBe(text);
    expect(result.output).toMatchObject({
      reportText: text,
      verificationStatus: 'pending_review',
      category: 'pending_review',
      confidence: 0,
      suspects: [],
    });
    expect(checkpoint).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'report_received',
        data: {
          ...analysisDelivery(text),
          verificationStatus: 'pending_review',
        },
      }),
    );
  });
  it.each([
    null,
    {},
    'prose',
    { text: 'report', evidenceReview: { items: [] } },
    analysisDelivery(''),
    analysisDelivery(' \n '),
    analysisDelivery('x'.repeat(BUG_RCA_REPORT_MAX_CHARS + 1)),
  ])(
    'rejects missing, non-text and oversized reports without retry (%#)',
    async (value) => {
      const ask = jest.fn().mockResolvedValue(value);
      await expect(
        runBugRcaAcpxWorkflow({ prompt: () => '', ask, stage: jest.fn() }),
      ).rejects.toMatchObject({ code: 'OUTPUT_INVALID' });
      expect(ask).toHaveBeenCalledTimes(1);
    },
  );
  it('returns reviewed comparisons without private details and rejects a comparison bound only to source', async () => {
    const delivery = analysisDelivery('Private report');
    const item = {
      ...delivery.evidenceReview.items[0],
      classification: 'defect',
      references: [
        {
          kind: 'source',
          repoKey: 'sample',
          baseSha: 'a'.repeat(40),
          file: 'index.js',
          sha256: 'b'.repeat(64),
        },
        { kind: 'artifact', file: 'control.json', sha256: 'c'.repeat(64) },
      ],
      causality: {
        status: 'compared',
        cause: 'Invalid removal',
        alternative: 'Invalid insertion',
        referenceIndex: 1,
        samples: [{ private: 'private sample' }],
      },
      pending: [{ reason: 'private follow-up' }],
    };
    const run = () =>
      runBugRcaAcpxWorkflow({
        prompt: () => '',
        stage: jest.fn(),
        ask: async () => ({
          ...delivery,
          evidenceReview: { ...delivery.evidenceReview, items: [item] },
        }),
      });
    const { output } = await run();
    expect(output.evidenceReview?.items[0].causality).toEqual({
      status: 'compared',
      cause: 'Invalid removal',
      alternative: 'Invalid insertion',
      referenceIndex: 1,
    });
    expect(output.evidenceReview?.items[0]).not.toHaveProperty('pending');
    item.causality.referenceIndex = 0;
    await expect(run()).rejects.toMatchObject({ code: 'OUTPUT_INVALID' });
  });
  it('does not hide a native execution failure', async () => {
    const error = new Error('native process failed');
    await expect(
      runBugRcaAcpxWorkflow({
        prompt: () => '',
        ask: async () => {
          throw error;
        },
        stage: jest.fn(),
      }),
    ).rejects.toBe(error);
  });
  it('maps OUTPUT_INVALID without exposing the raw error', async () => {
    const error = new BugRcaAcpxError(
      'OUTPUT_INVALID',
      'Bearer secret https://example.invalid/?Signature=hidden',
    );
    const ask = jest.fn().mockRejectedValue(error);
    await expect(
      runBugRcaAcpxWorkflow({ prompt: () => '', ask, stage: jest.fn() }),
    ).rejects.toMatchObject({
      code: 'OUTPUT_INVALID',
      message: expect.stringContaining(
        'ACP analysis did not return valid report text',
      ),
    });
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
