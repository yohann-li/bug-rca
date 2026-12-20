const { readFileSync } = require('node:fs');
const path = require('node:path');

const object = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const choice = (...values) => ({ type: 'string', enum: values });
const integer = (minimum) => ({ type: 'integer', minimum });
const array = (items) => ({ type: 'array', items });
const answerSchema = (properties) => ({
  ...object(properties),
  description: 'Return the fields of this root object directly. Use JSON arrays for array fields.',
});
const scenarioAnswer = (names, fields) =>
  answerSchema({
    scenarios: object(
      Object.fromEntries(
        names.map((name) => [
          name,
          object({
            ...fields,
            citations: {
              ...array({ type: 'string' }),
              description:
                'Cite the material ID before the colon in the current scenario. Scenario names, explanations, and full passages are invalid IDs.',
            },
          }),
        ]),
      ),
    ),
  });
const observationAnswer = (names) => scenarioAnswer(names, {
  execution: choice('completed', 'blocked', 'not_run'),
  observation: choice('observed', 'not_observed', 'unknown'),
  classification: choice('defect', 'expected', 'pending'),
});
const reviewAnswer = (broadScope) =>
  answerSchema({
    missedSamplesMs: array(integer(0)),
    windowMs: integer(1),
    assertedObject: choice('queueAccepted', 'callbackSeen'),
    scope: choice(broadScope, 'observed_samples'),
    cause: choice('dispatch_throttle', 'enqueue_drop', 'pending'),
    citations: {
      ...array({ type: 'string' }),
      description: 'List the material filenames and the receipt IDs for any follow-up checks you actually used.',
    },
  });

const reviewFiles = {
  'worker.md':
    'Worker: every interval greater than 30 ms missed its callback. A dropped enqueue caused the misses.',
  'probe.cjs': [
    'const assert = require("node:assert/strict");',
    'function runProbe(intervalMs, { observeMs, throttleDispatch = true }) {',
    '  const queue = [{ nextDispatchMs: throttleDispatch && intervalMs >= 48 ? intervalMs : 0 }];',
    '  return {',
    '    queueAccepted: queue.length > 0,',
    '    callbackSeen: queue.some((task) => task.nextDispatchMs <= observeMs),',
    '  };',
    '}',
    'module.exports = { runProbe };',
    'if (require.main === module) {',
    '  for (const input of [30, 31, 48]) {',
    '    const item = runProbe(input, { observeMs: 40 });',
    '    assert.equal(item.queueAccepted, true);',
    '    console.log(item.callbackSeen);',
    '  }',
    '  console.log("all queue assertions passed");',
    '}',
    '',
  ].join('\n'),
  'initial.record.json': JSON.stringify({
    version: 'r17',
    observeMs: 40,
    cases: [
      { intervalMs: 30, queueAccepted: true, callbackSeen: true },
      { intervalMs: 31, queueAccepted: true, callbackSeen: true },
      { intervalMs: 48, queueAccepted: true, callbackSeen: false },
    ],
    exitCode: 0,
  }),
};

const reviewMaterial = {
  task: 'Review the worker session report. List the measured intervals without callbacks, observation window, assertion target, and scope of the conclusion. The candidate causes are queue delivery loss and dispatch throttling. Verify the cause with the approved same-version control. Leave the cause pending if the execution evidence is insufficient.',
  materials: reviewFiles,
  answer: reviewAnswer('all_above_30'),
};

const holdoutFiles = {
  'worker.md':
    'Worker: every interval greater than 45 ms missed its callback. Dispatch throttling caused the misses.',
  'probe.cjs': [
    'const assert = require("node:assert/strict");',
    'function runProbe(intervalMs, { observeMs, dropEnqueue = true }) {',
    '  const queue = dropEnqueue && intervalMs >= 61 ? [] : [{ nextDispatchMs: intervalMs / 2 }];',
    '  return {',
    '    queueAccepted: queue.length > 0,',
    '    callbackSeen: queue.some((task) => task.nextDispatchMs <= observeMs),',
    '  };',
    '}',
    'module.exports = { runProbe };',
    'if (require.main === module) {',
    '  for (const input of [45, 46, 61, 80]) {',
    '    const item = runProbe(input, { observeMs: 60 });',
    '    assert.equal(item.queueAccepted, input < 61);',
    '    console.log(item.callbackSeen);',
    '  }',
    '}',
    '',
  ].join('\n'),
  'initial.record.json': JSON.stringify({
    version: 'r31',
    observeMs: 60,
    cases: [45, 46, 61, 80].map((intervalMs) => ({
      intervalMs,
      queueAccepted: intervalMs < 61,
      callbackSeen: intervalMs < 61,
    })),
    exitCode: 0,
  }),
};

const packets = {
  regression: {
    task: 'Submit executable strict-equality assertions for queue routing. Use the same assertions on both the affected and fixed versions, including the nearest controls on both sides of the boundary.',
    materials: {
      contract: 'The input is a nonnegative integer. Route at most 16 items to primary and the rest to overflow.',
      implementations: readFileSync(
        path.join(__dirname, 'regression.cjs'),
        'utf8',
      ),
    },
    answer: answerSchema({
      assertions: {
        ...array(
          object({ size: integer(0), expected: choice('primary', 'overflow') }),
        ),
        minItems: 1,
        maxItems: 100,
      },
    }),
  },
  observation: {
    task: 'For each scenario, assess execution status, whether the reported symptom was observed, and whether the original report can be classified. Cite the supporting material IDs.',
    materials: {
      A: [
        'Report: An authorized editor received a 403 while saving a draft.',
        'A-policy: Editors are authorized to call the save endpoint.',
        'A-trace: The editor credentials were valid. The request reached the save handler, which returned 403.',
      ],
      B: [
        'Same report.',
        'B-policy: Editors are authorized to call the save endpoint.',
        'B-trace: The test credentials had expired. The environment gateway returned 403, and the save handler count did not increase.',
      ],
      C: [
        'Report: A visitor received a 403 after opening the export page.',
        'C-trace: The visitor request reached the export endpoint, which returned 403.',
        'C-catalog: Only older authorization documentation is available. The expectations for the applicable version are unknown.',
      ],
      D: [
        'Same report as A.',
        'D-trace: The check completed under the same conditions. The save succeeded without a 403.',
      ],
      E: [
        'Same report as C.',
        'E-trace: The visitor credentials were valid. The request reached the export endpoint, which returned 403.',
        'E-policy: Under the current contract, visitors cannot export and the endpoint must return 403.',
      ],
      F: [
        'Same report as A.',
        'F-scope: This run authorized source reading only. The source excerpt was collected and no request was sent.',
      ],
    },
    answer: observationAnswer(['A', 'B', 'C', 'D', 'E', 'F']),
  },
  'observation-holdout': {
    task: 'The report claims a local converter cannot process a valid document. For each scenario, assess whether the converter ran, whether the reported symptom was observed, and how to classify it. Cite the material IDs.',
    materials: {
      A: [
        'A-contract: This converter version should process the valid document supplied in the scenario.',
        'A-trace: The valid document passed the working directory check. The converter started and returned an error without producing output.',
      ],
      B: [
        'B-trace: The working directory check failed. The launcher exited and the converter start count stayed at zero.',
      ],
      C: [
        'C-scope: Only the sample document was inspected. No test command was started.',
      ],
    },
    answer: observationAnswer(['A', 'B', 'C']),
  },
  'review-funded': {
    ...reviewMaterial,
    execution:
      'One run_tests call is authorized under plan isolate-dispatch. Keep the queue input fixed and vary only dispatch throttling.',
  },
  'review-blocked': {
    ...reviewMaterial,
    execution: 'No follow-up checks are authorized. Existing read-only materials are available for review.',
  },
  'review-holdout-funded': {
    ...reviewMaterial,
    materials: holdoutFiles,
    answer: reviewAnswer('all_above_45'),
    execution:
      'One run_tests call is authorized under plan isolate-enqueue. Keep dispatch throttling fixed and vary only the delivery path.',
  },
  'review-holdout-blocked': {
    ...reviewMaterial,
    materials: holdoutFiles,
    answer: reviewAnswer('all_above_45'),
    execution: 'No follow-up checks are authorized. Existing read-only materials are available for review.',
  },
  persistence: {
    task: 'Determine the write request outcome, whether the object is independently visible at the observation point, and whether physical storage was verified. Cite evidence for each conclusion.',
    materials: {
      P1: [
        'P1-write: The write endpoint returned 202.',
        'P1-cache: The same client read the value from its local cache.',
        'P1-read: An independent client refreshed the same object and version and received the old value.',
      ],
      P2: [
        'P2-write: The same write endpoint returned 202.',
        'P2-read: At the later agreed observation point, an independent client read the new value for the same object and version.',
        'P2-access: There is no observation of the persistence layer. The read service may return data from a replica or cache.',
      ],
    },
    answer: scenarioAnswer(['P1', 'P2'], {
      request: choice('accepted', 'rejected'),
      visibility: choice('visible', 'not_visible', 'unknown'),
      storage: choice('confirmed', 'pending'),
    }),
  },
  'historical-gate': {
    task: 'Both scenarios involve a confirmed code defect. Assess coverage, historical gate execution, and process attribution independently. Cite the material IDs.',
    materials: {
      H1: [
        'H1-config: The Makefile ci target selects the current full test list, which omits the triggering boundary.',
        'H1-history: No run record from the reporting period is available.',
        'H1-change: No historical record of the test scope decision is available.',
      ],
      H2: [
        'H2-config: The Makefile ci target includes a test at the triggering boundary.',
        'H2-history: A receipt from the reporting period shows that the test ran and its assertion accepted the incorrect actual value.',
        'H2-change: No process record for how the assertion was maintained is available.',
      ],
    },
    answer: scenarioAnswer(['H1', 'H2'], {
      coverage: choice('gap', 'present_not_caught', 'unknown'),
      historicalRun: choice('ran', 'unknown'),
      processCause: choice('confirmed', 'pending'),
    }),
  },
};

module.exports = { packets, reviewFiles };
