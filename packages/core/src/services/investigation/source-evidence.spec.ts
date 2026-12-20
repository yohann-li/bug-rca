import { buildBugRcaSourceEvidence } from './source-evidence';

describe('native source materials', () => {
  it('preserves the supplied observation and the full report as independent source text', () => {
    const source = buildBugRcaSourceEvidence(
      '预期应隐藏，实际上仍展示',
      '仍展示',
    );
    expect(source).toEqual({
      scope: 'actual_section',
      text: '仍展示',
      reportText: '预期应隐藏，实际上仍展示',
    });
  });

  it('retains full source text when the caller does not supply a separate observation', () => {
    expect(buildBugRcaSourceEvidence('  原文\n  证据 ', ' ')).toEqual({
      scope: 'full_report',
      text: '原文 证据',
      reportText: '原文 证据',
    });
  });
});
