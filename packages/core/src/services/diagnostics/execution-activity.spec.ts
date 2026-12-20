import { describeBugRcaActivity } from './execution-activity';

describe('execution audit wording', () => {
  it('distinguishes absent audit from no execution', () => {
    expect(describeBugRcaActivity()).toContain('cannot assert from this alone');
  });
  it('distinguishes observed zero calls from successful reproduction', () => {
    const description = describeBugRcaActivity({
      businessToolCalls: 0,
      completedToolCalls: 0,
      failedToolCalls: 0,
      tools: [],
    });
    expect(description).toContain('0 business tool calls');
    expect(description).toContain('tools: none');
    expect(description).toContain('do not prove a defect was reproduced');
  });
});
