import {
  BUG_RCA_MAX_SUSPECT_SPAN,
  BugRcaOutputSchema,
  buildScreenshotDescriptionsSchema,
  describeFirstIssue,
} from './output.schema';

// Synthetic fixtures cover output contract boundaries.
const suspect = (overrides: Record<string, unknown> = {}) => ({
  repo: 'fixture-app',
  file: 'apps/pc/src/pages/demo/index.tsx',
  startLine: 10,
  endLine: 20,
  ...overrides,
});

const output = (overrides: Record<string, unknown> = {}) => ({
  category: 'code_defect',
  layer: 'frontend',
  reproduced: true,
  screenshotsRead: true,
  reason: '示例根因',
  evidence: '示例证据',
  suspects: [suspect()],
  confidence: 0.6,
  ...overrides,
});

const parse = (value: unknown) => BugRcaOutputSchema.safeParse(value);

describe('BugRcaOutputSchema', () => {
  it('accepts valid output and defaults reproductionSteps and apiObservations to empty arrays', () => {
    const result = parse(output());
    expect(result.success).toBe(true);
    expect(result.data?.reproductionSteps).toEqual([]);
    expect(result.data?.apiObservations).toEqual([]);
  });

  it('records the HTTP status and business code, with null for a non-JSON body', () => {
    const result = parse(
      output({
        apiObservations: [
          {
            method: 'POST',
            path: '/api/v1/x/page',
            httpStatus: 200,
            bodyCode: 401,
            summary: 'token 失效',
          },
          {
            method: 'GET',
            path: '/api/v1/y',
            httpStatus: 504,
            bodyCode: null,
            summary: '上游不可达',
          },
        ],
      }),
    );
    expect(result.success).toBe(true);
    expect(
      parse(
        output({
          apiObservations: [
            { method: 'GET', path: '/a', httpStatus: 200, summary: 'x' },
          ],
        }),
      ).success,
    ).toBe(false);
  });

  it.each([
    ['confidence=0', { confidence: 0 }, true],
    ['confidence=1', { confidence: 1 }, true],
    ['confidence<0', { confidence: -0.01 }, false],
    ['confidence>1', { confidence: 1.01 }, false],
    ['empty reason', { reason: '' }, false],
    ['reason with 2000 characters', { reason: 'x'.repeat(2000) }, true],
    ['reason with 2001 characters', { reason: 'x'.repeat(2001) }, false],
    ['evidence with 4001 characters', { evidence: 'x'.repeat(4001) }, false],
    ['unknown category', { category: 'other' }, false],
    ['unknown layer', { layer: 'db' }, false],
    [
      '11 suspects',
      { suspects: Array.from({ length: 11 }, () => suspect()) },
      false,
    ],
    [
      '21 reproduction steps',
      { reproductionSteps: Array.from({ length: 21 }, () => 's') },
      false,
    ],
  ])('%s → %s', (_label, overrides, expected) => {
    expect(parse(output(overrides)).success).toBe(expected);
  });

  it.each([
    ['equal start and end lines', { startLine: 1, endLine: 1 }, true],
    [
      `span of ${BUG_RCA_MAX_SUSPECT_SPAN}`,
      { startLine: 1, endLine: 1 + BUG_RCA_MAX_SUSPECT_SPAN },
      true,
    ],
    [
      `span of ${BUG_RCA_MAX_SUSPECT_SPAN + 1}`,
      { startLine: 1, endLine: 2 + BUG_RCA_MAX_SUSPECT_SPAN },
      false,
    ],
    ['startLine=0', { startLine: 0, endLine: 1 }, false],
    ['endLine<startLine', { startLine: 5, endLine: 4 }, false],
    ['fractional line number', { startLine: 1.5, endLine: 2 }, false],
    ['absolute path', { file: '/apps/pc/a.ts' }, false],
    ['drive path', { file: 'C:/apps/pc/a.ts' }, false],
    ['parent segment', { file: 'apps/../secret.ts' }, false],
    ['backslashes', { file: 'apps\\pc\\a.ts' }, false],
    ['empty path', { file: '' }, false],
    ['caller-supplied repository', { repo: 'other-repo' }, true],
    [
      'repository identifier containing a path',
      { repo: '../other-repo' },
      false,
    ],
    ['dot in a filename', { file: 'apps/pc/.env.example' }, true],
    // Reject noncanonical paths during schema validation so the agent can correct them.
    ['starts with ./', { file: './apps/pc/a.ts' }, false],
    ['internal . segment', { file: 'apps/./pc/a.ts' }, false],
    ['double slash', { file: 'apps//pc/a.ts' }, false],
    ['trailing slash', { file: 'apps/pc/' }, false],
    ['leading space', { file: ' apps/pc/a.ts' }, false],
    ['trailing space', { file: 'apps/pc/a.ts ' }, false],
    ['trailing newline', { file: 'apps/pc/a.ts\n' }, false],
    ['bare filename', { file: 'README.md' }, true],
    ['valid filename containing a space', { file: 'docs/my file.md' }, true],
  ])('suspect %s → %s', (_label, overrides, expected) => {
    expect(parse(output({ suspects: [suspect(overrides)] })).success).toBe(
      expected,
    );
  });

  it('rejects a frontend code defect with no suspects and identifies the suspects field', () => {
    const result = parse(output({ suspects: [] }));
    expect(result.success).toBe(false);
    expect(result.error && describeFirstIssue(result.error)).toBe(
      'suspects: Frontend code defects must include at least one suspect',
    );
  });

  it.each([
    ['requirement_gap', 'frontend'],
    ['unlocatable', 'unknown'],
    ['code_defect', 'backend'],
    ['code_defect', 'unknown'],
  ])('accepts %s and %s with no suspects', (category, layer) => {
    expect(parse(output({ category, layer, suspects: [] })).success).toBe(true);
  });

  it('returns just the message when the first issue has no path', () => {
    const result = BugRcaOutputSchema.safeParse('not an object');
    expect(result.success).toBe(false);
    expect(result.error && describeFirstIssue(result.error)).not.toMatch(/^: /);
  });

  // Trim before checking whether values are empty.
  it.each([
    ['whitespace-only reason', { reason: '   \n\t' }, false],
    ['empty evidence', { evidence: '' }, false],
    ['whitespace-only evidence', { evidence: '  ' }, false],
    ['reason with surrounding whitespace', { reason: '  根因  ' }, true],
  ])('%s → %s', (_label, overrides, expected) => {
    expect(parse(output(overrides)).success).toBe(expected);
  });

  it('trims reason and evidence and accepts 2000 characters after trimming', () => {
    const result = parse(
      output({ reason: `  ${'x'.repeat(2000)}  `, evidence: ' 证据 ' }),
    );
    expect(result.success).toBe(true);
    expect(result.data?.reason).toHaveLength(2000);
    expect(result.data?.evidence).toBe('证据');
  });
});

describe('buildScreenshotDescriptionsSchema', () => {
  const schema = buildScreenshotDescriptionsSchema([
    'screenshot-1.png',
    'screenshot-2.png',
  ]);

  it('accepts valid output and trims the description', () => {
    const result = schema.safeParse({
      screenshots: [
        { filename: 'screenshot-1.png', text: ' 占位描述 A ' },
        { filename: 'screenshot-2.png', text: '占位描述 B' },
      ],
    });
    expect(result.success).toBe(true);
    expect(result.data?.screenshots[0].text).toBe('占位描述 A');
  });

  it('accepts partial descriptions and leaves missing screenshots for the pipeline to mark as failed', () => {
    expect(
      schema.safeParse({
        screenshots: [{ filename: 'screenshot-2.png', text: '占位' }],
      }).success,
    ).toBe(true);
  });

  it.each([
    [
      'filename outside the supplied list',
      { screenshots: [{ filename: 'other.png', text: '占位' }] },
      'Filename is not in the provided screenshot list',
    ],
    [
      'whitespace-only text',
      { screenshots: [{ filename: 'screenshot-1.png', text: '  ' }] },
      undefined,
    ],
    [
      'duplicate descriptions for one screenshot',
      {
        screenshots: [
          { filename: 'screenshot-1.png', text: 'a' },
          { filename: 'screenshot-1.png', text: 'b' },
        ],
      },
      'Duplicate description for the same screenshot',
    ],
    ['empty array', { screenshots: [] }, undefined],
    [
      'more screenshots than supplied',
      {
        screenshots: [1, 2, 3].map(() => ({
          filename: 'screenshot-1.png',
          text: 'a',
        })),
      },
      undefined,
    ],
    ['missing screenshots field', {}, undefined],
  ])('rejects %s', (_label, value, message) => {
    const result = schema.safeParse(value);
    expect(result.success).toBe(false);
    if (message && result.error) {
      expect(describeFirstIssue(result.error)).toContain(message);
    }
  });
});
