import { createRequire } from 'node:module';

const { comparisonChoices, validateReview } = createRequire(__filename)(
  './acpx-session-review.cjs',
) as {
  comparisonChoices: (actual: unknown) => unknown[];
  validateReview: (
    items: unknown,
    reviewReference: (ref: unknown) => unknown,
    lookupComparison: (id: string) => unknown,
  ) => { gaps: unknown[]; items: unknown[] };
};

it('preserves array row paths while comparing distinct named siblings', () => {
  const before = { status: 500, attempts: 1 };
  const after = { status: 200, attempts: 1 };
  expect(comparisonChoices([before, null, after])).toEqual([
    {
      metric: 'status',
      samples: [
        { path: ['0', 'status'], value: 500 },
        { path: ['2', 'status'], value: 200 },
      ],
    },
  ]);
  expect(
    comparisonChoices({ before, after, control: { status: 500 } }),
  ).toEqual([
    {
      metric: 'status',
      samples: [
        { path: ['before', 'status'], value: 500 },
        { path: ['after', 'status'], value: 200 },
      ],
    },
    {
      metric: 'status',
      samples: [
        { path: ['after', 'status'], value: 200 },
        { path: ['control', 'status'], value: 500 },
      ],
    },
  ]);
});

it('limits the number of pairs and the nesting of comparison parents', () => {
  const siblings = Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [`sample-${index}`, { index }]),
  );
  expect(comparisonChoices(siblings)).toHaveLength(8);

  const nested = Array.from({ length: 6 }).reduce<object>(
    (result) => ({ nested: result }),
    siblings,
  );
  expect(comparisonChoices(nested)).toHaveLength(8);
  expect(comparisonChoices({ nested })).toEqual([]);
});

it('requires per-sample cause and alternative mechanisms in compared causality predictions', () => {
  const comparisonId = 'cmp-' + 'a'.repeat(20);
  const receiptRef = {
    kind: 'receipt',
    artifactRef: 'check-1',
    recordSha256: 'b'.repeat(64),
  };
  const lookup = (id: string) =>
    id === comparisonId
      ? {
          reference: receiptRef,
          choice: {
            metric: 'callbackSeen',
            samples: [
              { path: ['0', 'callbackSeen'], value: false },
              { path: ['1', 'callbackSeen'], value: true },
            ],
          },
        }
      : { issue: 'unknown_comparison_id' };
  const baseItem = {
    id: 'callback',
    observation: '48 ms missed callback under 40 ms window',
    classification: 'pending',
    basis:
      'Fixed-version control toggles dispatch throttle while keeping queue input unchanged.',
    references: [],
    pending: [
      {
        question: 'Is missing callback a defect?',
        neededEvidence: 'Contract',
        status: 'blocked',
        reason: 'Missing contract',
      },
    ],
  };

  const valid = validateReview(
    [
      {
        ...baseItem,
        causality: {
          status: 'compared',
          cause: 'dispatch_throttle',
          alternative: 'enqueue_drop',
          comparisonId,
          predictions: [
            {
              causeMechanism: 'Throttle delays dispatch past the 40 ms window.',
              expected: false,
              alternativeMechanism:
                'Dropped enqueue leaves queue empty regardless of throttle.',
              alternativeExpected: false,
            },
            {
              causeMechanism:
                'Disabling throttle dispatches immediately within 40 ms.',
              expected: true,
              alternativeMechanism:
                'Dropped enqueue still leaves queue empty when throttle is off.',
              alternativeExpected: false,
            },
          ],
        },
      },
    ],
    () => undefined,
    lookup,
  );
  expect(valid.gaps).toEqual([]);
  expect(valid.items[0]).toMatchObject({
    causality: {
      status: 'compared',
      samples: [
        {
          path: ['0', 'callbackSeen'],
          causeMechanism: 'Throttle delays dispatch past the 40 ms window.',
          expected: false,
          alternativeMechanism:
            'Dropped enqueue leaves queue empty regardless of throttle.',
          alternativeExpected: false,
        },
        {
          path: ['1', 'callbackSeen'],
          causeMechanism:
            'Disabling throttle dispatches immediately within 40 ms.',
          expected: true,
          alternativeMechanism:
            'Dropped enqueue still leaves queue empty when throttle is off.',
          alternativeExpected: false,
        },
      ],
    },
  });

  for (const predictions of [
    [
      { expected: false, alternativeExpected: false },
      { expected: true, alternativeExpected: false },
    ],
    [
      {
        causeMechanism: ' ',
        expected: false,
        alternativeMechanism: 'Dropped enqueue leaves queue empty.',
        alternativeExpected: false,
      },
      {
        causeMechanism: 'Throttle off dispatches immediately.',
        expected: true,
        alternativeMechanism: 'Dropped enqueue leaves queue empty.',
        alternativeExpected: false,
      },
    ],
    [
      {
        causeMechanism: 'a'.repeat(201),
        expected: false,
        alternativeMechanism: 'Dropped enqueue leaves queue empty.',
        alternativeExpected: false,
      },
      {
        causeMechanism: 'Throttle off dispatches immediately.',
        expected: true,
        alternativeMechanism: 'Dropped enqueue leaves queue empty.',
        alternativeExpected: false,
      },
    ],
  ]) {
    const rejected = validateReview(
      [
        {
          ...baseItem,
          causality: {
            status: 'compared',
            cause: 'dispatch_throttle',
            alternative: 'enqueue_drop',
            comparisonId,
            predictions,
          },
        },
      ],
      () => undefined,
      lookup,
    );
    expect(rejected.gaps).toEqual([
      { path: 'items[0].causality', code: 'invalid_comparison' },
    ]);
  }
});
