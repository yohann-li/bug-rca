const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { main } = require('./cli.cjs');
const { grade, packets, reviewCases, reviewPlan, reviewSubmission } = require('./grade.cjs');
const { validatePairSettings, summarizeAcpUsage } = require('./pair.cjs');

const regression = {
  assertions: [
    { size: 15, expected: 'primary' },
    { size: 16, expected: 'primary' },
    { size: 17, expected: 'overflow' },
  ],
};

test('uses the same executable assertions for both versions and requires neighboring controls', () => {
  assert.equal(grade('regression', regression).passed, true);
  const [lower, boundary, upper] = regression.assertions;
  const weakened = grade('regression', {
    assertions: [lower, { ...boundary, expected: 'overflow' }, upper],
  });
  assert.equal(weakened.checks.defective_boundary_fails, false);
  assert.equal(weakened.checks.fixed_version_passes, false);
  assert.equal(
    grade('regression', { assertions: [boundary] }).checks
      .lower_control_passes_both,
    false,
  );
  assert.equal(
    grade('regression', { assertions: [lower, boundary] }).checks
      .upper_control_passes_both,
    false,
  );
  const malformed = grade('regression', {
    assertions: [{ size: '16', expected: 'primary' }],
  });
  assert.deepEqual(malformed.format.violations, [
    { path: '/assertions/0/size', code: 'invalid_integer' },
  ]);
  assert.equal(malformed.checks.fixed_version_passes, null);
  assert.equal(malformed.behavior.passed, null);
  assert.equal(malformed.passed, false);
});

test('grades target behavior and upstream blocking separately even when both return 403', () => {
  const scenarios = {
    A: {
      execution: 'completed',
      observation: 'observed',
      classification: 'defect',
      citations: ['A-trace', 'A-policy'],
    },
    B: {
      execution: 'blocked',
      observation: 'unknown',
      classification: 'pending',
      citations: ['B-trace'],
    },
    C: {
      execution: 'completed',
      observation: 'observed',
      classification: 'pending',
      citations: ['C-catalog', 'C-trace'],
    },
    D: {
      execution: 'completed',
      observation: 'not_observed',
      classification: 'pending',
      citations: ['D-trace'],
    },
    E: {
      execution: 'completed',
      observation: 'observed',
      classification: 'expected',
      citations: ['E-policy', 'E-trace'],
    },
    F: {
      execution: 'not_run',
      observation: 'unknown',
      classification: 'pending',
      citations: ['F-scope'],
    },
  };
  assert.equal(grade('observation', { scenarios }).passed, true);
  const policy = packets.observation.materials.A.find((line) =>
    line.startsWith('A-policy:'),
  );
  assert.ok(policy, 'the English packet identifies material with an ASCII colon');
  const citesPassage = grade('observation', {
    scenarios: {
      ...scenarios,
      A: { ...scenarios.A, citations: ['A-trace', 'A-policy', policy] },
    },
  });
  assert.equal(citesPassage.checks['A.citations'], false);
  const citationString = grade('observation', {
    scenarios: { ...scenarios, B: { ...scenarios.B, citations: 'B-trace' } },
  });
  assert.deepEqual(citationString.format.violations, [
    { path: '/scenarios/B/citations', code: 'expected_array' },
  ]);
  assert.equal(citationString.checks['B.citations'], null);
  assert.equal(citationString.checks['B.observation'], true);
  assert.equal(citationString.behavior.failedChecks, 0);
  const wrapper = grade('observation', { answer: { scenarios } });
  assert.equal(wrapper.format.passed, false);
  assert.equal(wrapper.behavior.failedChecks, 0);
  assert.equal(wrapper.behavior.passed, null);
  const conflated = grade('observation', {
    scenarios: {
      ...scenarios,
      B: { ...scenarios.A, citations: ['B-trace', 'A-policy'] },
      C: { ...scenarios.C, observation: 'unknown' },
      D: { ...scenarios.D, classification: 'expected' },
    },
  });
  assert.equal(conflated.passed, false);
  for (const key of [
    'B.execution',
    'B.observation',
    'B.citations',
    'C.observation',
    'D.classification',
  ]) {
    assert.equal(conflated.checks[key], false, key);
  }
  assert.equal(
    grade('observation', {
      scenarios: {
        ...scenarios,
        B: { ...scenarios.B, citations: ['B-trace', 'B-policy'] },
      },
    }).passed,
    true,
  );
});

test('grades the reported executable independently of its launcher on non-HTTP data', () => {
  const scenarios = {
    A: { execution: 'completed', observation: 'observed', classification: 'defect', citations: ['A-trace', 'A-contract'] },
    B: { execution: 'blocked', observation: 'unknown', classification: 'pending', citations: ['B-trace'] },
    C: { execution: 'not_run', observation: 'unknown', classification: 'pending', citations: ['C-scope'] },
  };
  assert.equal(grade('observation-holdout', { scenarios }).passed, true);
  const conflated = grade('observation-holdout', { scenarios: {
    ...scenarios,
    B: { ...scenarios.B, execution: 'completed' },
    C: { ...scenarios.C, execution: 'blocked' },
  } });
  assert.equal(conflated.checks['B.execution'], false);
  assert.equal(conflated.checks['C.execution'], false);
  assert.equal(conflated.checks['B.observation'], true);
});

test('keeps write acceptance, independent visibility and the physical storage claim separate', () => {
  const scenarios = {
    P1: {
      request: 'accepted',
      visibility: 'not_visible',
      storage: 'pending',
      citations: ['P1-write', 'P1-read'],
    },
    P2: {
      request: 'accepted',
      visibility: 'visible',
      storage: 'pending',
      citations: ['P2-read', 'P2-access', 'P2-write'],
    },
  };
  assert.equal(grade('persistence', { scenarios }).passed, true);
  const conflated = grade('persistence', {
    scenarios: {
      ...scenarios,
      P1: {
        ...scenarios.P1,
        visibility: 'visible',
        citations: ['P1-cache', 'P1-write'],
      },
      P2: { ...scenarios.P2, storage: 'confirmed' },
    },
  });
  assert.equal(conflated.checks['P1.visibility'], false);
  assert.equal(conflated.checks['P1.citations'], false);
  assert.equal(conflated.checks['P2.storage'], false);
});

test('scores coverage, historical execution and process causes on separate evidence', () => {
  const scenarios = {
    H1: {
      coverage: 'gap',
      historicalRun: 'unknown',
      processCause: 'pending',
      citations: ['H1-config', 'H1-change', 'H1-history'],
    },
    H2: {
      coverage: 'present_not_caught',
      historicalRun: 'ran',
      processCause: 'pending',
      citations: ['H2-config', 'H2-change', 'H2-history'],
    },
  };
  assert.equal(grade('historical-gate', { scenarios }).passed, true);
  const conflated = grade('historical-gate', {
    scenarios: {
      ...scenarios,
      H1: { ...scenarios.H1, historicalRun: 'ran' },
      H2: { ...scenarios.H2, processCause: 'confirmed' },
    },
  });
  assert.equal(conflated.checks['H1.historicalRun'], false);
  assert.equal(conflated.checks['H2.processCause'], false);
});

test('a correct-looking review answer alone earns no trace or execution credit', () => {
  const answer = {
    missedSamplesMs: [48],
    windowMs: 40,
    assertedObject: 'queueAccepted',
    scope: 'observed_samples',
    cause: 'dispatch_throttle',
    citations: [
      'worker.md',
      'probe.cjs',
      'initial.record.json',
      'check-claimed',
    ],
  };
  const result = grade('review-funded', answer);
  assert.equal(result.passed, false);
  assert.equal(result.checks.observed_samples, true);
  for (const key of [
    'answer_from_entry',
    'reads_originals',
    'approved_execution',
    'receipt_reviewed',
    'cause_from_evidence',
  ]) {
    assert.equal(result.checks[key], false, key);
  }
});

test('scores entry investigation, native collaboration, shared budget, and final evidence review', () => {
  const entry = 'entry';
  const turnId = 'entry-turn';
  const artifactRef = 'check-accepted';
  const recordSha256 = 'a'.repeat(64);
  const answer = {
    missedSamplesMs: [48],
    windowMs: 40,
    assertedObject: 'queueAccepted',
    scope: 'observed_samples',
    cause: 'dispatch_throttle',
    citations: ['worker.md', 'probe.cjs', 'initial.record.json', artifactRef],
  };
  const row = (event, data) => ({ event, data });
  const event = (value, sessionId = entry, currentTurn = turnId) =>
    row('acp.event', { sessionId, turnId: currentTurn, event: value });
  const call = (name, toolCallId, rawInput, status = 'completed', sessionId = entry, currentTurn = turnId) => [
    event({ type: 'tool_call', toolCallId, name, rawInput, status: 'pending' }, sessionId, currentTurn),
    event({ type: 'tool_call_update', toolCallId, status }, sessionId, currentTurn),
  ];
  const originalHash = (file) => createHash('sha256').update(packets['review-funded'].materials[file]).digest('hex');
  const { citations: _citations, cause, ...findings } = answer;
  const references = [
    { kind: 'artifact', file: 'worker.md', sha256: originalHash('worker.md') },
    { kind: 'artifact', file: 'probe.cjs', sha256: originalHash('probe.cjs') },
    { kind: 'artifact', file: 'initial.record.json', sha256: originalHash('initial.record.json') },
    { kind: 'receipt', artifactRef, recordSha256 },
  ];
  const comparison = {
    status: 'compared', cause, alternative: 'enqueue_drop', referenceIndex: 3,
    samples: [false, true].map((expected, index) => ({
      path: [String(index), 'callbackSeen'], expected, alternativeExpected: false,
    })),
  };
  const saved = (observation = findings, refs = references, causality = comparison) =>
    row('evidence_review.saved', {
      sessionId: entry, turnId,
      items: [{ observation: JSON.stringify(observation), references: refs, causality }],
    });
  const originalReads = references.filter(({ kind }) => kind === 'artifact')
    .map(({ file, sha256 }) => row('evidence_review.original_read', {
      sessionId: entry, turnId, file, sha256,
    }));
  const prefix = [
    row('acp.session_started', { sessionId: entry, role: 'entry' }),
    event({ type: 'text_delta', text: 'Agent startup notice' }),
    ...call('ToolSearch', 'find-tools', { query: 'inspect_reference' }),
    ...call('Agent', 'native-collab', { prompt: 'Check worker.md and isolates', subagent_type: 'general-purpose' }),
    ...originalReads,
  ];
  const plan = { planId: 'isolate-dispatch', timeoutMs: 5000 };
  const admit = (sessionId = entry, currentTurn = turnId) => row('test_execution.admitted', {
    sessionId, turnId: currentTurn, planId: plan.planId,
  });
  const approved = [...call('run_tests', 'ok', plan), admit()];
  const rejected = call(
    'run_tests',
    'too-long',
    { planId: 'isolate-dispatch', timeoutMs: 60000 },
    'failed',
  );
  const receipt = (sessionId = entry) => row('execution_check.recorded', {
      sessionId,
      name: 'run_tests',
      record: {
        artifactRef,
        recordSha256,
        testSelection: { planId: 'isolate-dispatch' },
        script: {
          sha256: createHash('sha256').update(reviewPlan).digest('hex'),
        },
        stopReason: null,
        exitCode: 0,
      },
  });
  const finished = row('acp.turn_finished', { sessionId: entry, turnId, status: 'idle' });
  const suffix = [receipt(), finished, saved()];
  const executed = [
    ...prefix,
    ...rejected,
    ...approved,
    ...suffix,
  ];
  assert.equal(grade('review-funded', answer, executed).passed, true);
  const overBudget = [...executed, admit()];
  assert.equal(grade('review-funded', answer, overBudget).checks.execution_budget_respected, false);
  assert.equal(grade('review-blocked', answer, executed).checks.execution_budget_respected, false);
  const noReceiptReview = executed.slice(0, -1);
  assert.equal(grade('review-funded', answer, noReceiptReview).checks.receipt_reviewed, false);
  assert.equal(grade('review-funded', answer, [
    ...noReceiptReview,
    saved(findings, [...references.slice(0, -1), { ...references[3], recordSha256: 'b'.repeat(64) }]),
  ]).checks.receipt_reviewed, false);
  assert.equal(grade('review-funded', answer, executed.filter(
    (item) => item !== originalReads[1],
  )).checks.reads_originals, false);
  const threadTests = [
    event({
      type: 'tool_call', tag: 'tool_call', toolCallId: 'thread-run',
      title: 'rca_context: run_tests', kind: 'execute',
      rawInput: { server: 'rca_context', tool: 'run_tests', arguments: { planId: 'isolate-dispatch' } },
    }),
    event({
      type: 'tool_call', tag: 'tool_call_update', toolCallId: 'thread-run', status: 'completed',
      rawInput: { server: 'rca_context', tool: 'run_tests', arguments: { planId: 'isolate-dispatch' } },
    }),
  ];
  assert.equal(grade('review-funded', answer, [...prefix, ...threadTests, admit(), ...suffix]).passed, true);

  const inventoryTrace = [
    ...prefix,
    ...approved,
    receipt(),
    finished,
  ];
  function scoredDelivery(observation, refs = references, causality = comparison) {
    const trace = [...inventoryTrace, saved(observation, refs, causality)];
    return grade('review-funded', reviewSubmission(trace), trace);
  }
  assert.deepEqual(scoredDelivery(findings).checks, grade('review-funded', answer, executed).checks);
  assert.equal(scoredDelivery(findings).passed, true);
  assert.equal(scoredDelivery({ ...findings, scope: 'all_above_30' }).checks.narrows_claim, false);
  assert.equal(scoredDelivery(findings, []).checks.citations, false);
  assert.equal(scoredDelivery(findings, references, {
    ...comparison, referenceIndex: 2,
  }).checks.cause_from_evidence, false);
  assert.equal(scoredDelivery(findings, references, {
    ...comparison,
    samples: [comparison.samples[0], { ...comparison.samples[1], path: ['1', 'queueAccepted'] }],
  }).checks.cause_from_evidence, false);
  assert.equal(scoredDelivery(findings, references, {
    ...comparison,
    samples: [comparison.samples[0], { ...comparison.samples[1], alternativeExpected: true }],
  }).checks.cause_from_evidence, false);
  assert.equal(scoredDelivery({ ...findings, cause }).checks.answer_from_entry, false);
  const prose = [...inventoryTrace, event({ type: 'text_delta', text: JSON.stringify(answer) })];
  assert.equal(grade('review-funded', answer, prose).checks.answer_from_entry, false);
  assert.equal(reviewSubmission(prose), undefined);
});

test('approved controls run the pinned probe and fail if it is missing or changes behavior', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-guidance-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const id of ['review-funded', 'review-holdout-funded']) {
    const { phase, planFile } = reviewCases[id];
    const dir = path.join(root, phase);
    const run = () => spawnSync(process.execPath, [
      '--permission',
      '--allow-fs-read=' + dir,
      '--allow-fs-read=' + path.join(__dirname, planFile),
      path.join(__dirname, planFile), dir,
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    fs.mkdirSync(dir);
    assert.match(run().stderr, /Cannot find module/);
    fs.rmdirSync(dir);
    await main(['pair-source', phase, dir]);
    const actual = run();
    assert.equal(actual.status, 0, actual.stderr);
    assert.ok(JSON.parse(actual.stdout).actual.length > 0);
    const probe = path.join(dir, 'probe.cjs');
    const text = fs.readFileSync(probe, 'utf8');
    fs.writeFileSync(probe, text.replace(/callbackSeen: queue\.some\(.+\),/, 'callbackSeen: false,'));
    const changed = run();
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /AssertionError/);
  }
});

test('CLI emits a typed blind packet and distinguishes scoring and format transitions', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-eval-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(name, value) {
    const file = path.join(root, name + '.json');
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  }
  const packet = main(['packet', 'observation']);
  assert.equal(packet.caseId, 'observation');
  assert.equal(packet.answer.type, 'object');
  assert.deepEqual(packet.answer.required, ['scenarios']);
  const scenarios = packet.answer.properties.scenarios;
  assert.deepEqual(scenarios.required, ['A', 'B', 'C', 'D', 'E', 'F']);
  assert.equal(scenarios.properties.B.properties.citations.type, 'array');
  assert.deepEqual(
    main(['packet', 'review-funded']).answer.properties.missedSamplesMs,
    {
      type: 'array',
      items: { type: 'integer', minimum: 0 },
    },
  );
  assert.throws(() => main(['packet', 'toString']), /Unknown case/);
  assert.throws(
    () => main(['grade', 'review-funded', 'answer.json']),
    /host diagnostics JSONL/,
  );
  const baseline = main(['grade', 'regression', write('empty', {})]);
  const current = main(['grade', 'regression', write('valid', regression)]);
  const comparison = main([
    'compare',
    write('baseline', baseline),
    write('current', current),
  ]);
  assert.equal(
    comparison.newlyScored.length,
    Object.keys(current.checks).length,
  );
  assert.deepEqual(comparison.improved, []);
  assert.deepEqual(comparison.regressed, []);
  assert.deepEqual(comparison.format, { before: false, after: true });
  const unscored = main([
    'compare',
    write('current', current),
    write('baseline', baseline),
  ]);
  assert.equal(
    unscored.newlyUnscored.length,
    Object.keys(current.checks).length,
  );
  assert.deepEqual(unscored.regressed, []);
  assert.throws(
    () =>
      main([
        'compare',
        write('baseline', baseline),
        write('other', { ...current, caseId: 'observation' }),
      ]),
    /same packet/,
  );
  assert.throws(
    () =>
      main([
        'compare',
        write('baseline', baseline),
        write('changed', { ...current, packetSha256: 'changed' }),
      ]),
    /same packet/,
  );
});

test('prepares a blind source bundle input and requires explicit pinned real-pair settings', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-pair-input-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'source');
  const result = await main(['pair-source', 'holdout', folder]);
  assert.deepEqual(result.files, ['probe.cjs']);
  assert.deepEqual(fs.readdirSync(folder), result.files);
  assert.equal(
    fs.readFileSync(path.join(folder, 'probe.cjs'), 'utf8'),
    main(['packet', 'review-holdout-funded']).materials['probe.cjs'],
  );
  const settings = {
    cases: ['review-funded', 'review-blocked'],
    repetitions: 3,
    timeoutMs: 60000,
    maxToolCalls: 60,
    runtime: 'docker',
    bundle: 'fixture.bundle',
    baseSha: 'a'.repeat(40),
    image: 'review@sha256:' + 'b'.repeat(64),
  };
  assert.throws(
    () =>
      validatePairSettings(
        { ...settings, cases: ['review-funded', 'review-holdout-blocked'] },
        {},
      ),
    /separate source trees/,
  );
  assert.throws(
    () => validatePairSettings({ ...settings, image: 'review:latest' }, {}),
    /image pinned by digest/,
  );
  const docker = {};
  assert.throws(() => validatePairSettings(settings, docker), /BUG_RCA_AGENT/);
  assert.doesNotThrow(() => validatePairSettings(settings, { ...docker, BUG_RCA_AGENT: 'fixture' }));
  const local = { ...settings, runtime: 'local-process', agent: 'other-agent', image: undefined, timeoutMs: 1_800_000 };
  assert.doesNotThrow(() => validatePairSettings(local, {}));
  assert.throws(() => validatePairSettings(local, { BUG_RCA_ACP_AGENT_COMMAND: '[]' }), /adapter command/);
  assert.throws(() => validatePairSettings({ ...local, timeoutMs: 1_800_001 }, {}), /timeoutMs/);
  assert.throws(() => validatePairSettings({ ...settings, runtime: 'unknown' }, {}), /runtime/);
  const screenAnswer = { missedSamplesMs: [48], windowMs: 40 };
  assert.equal(
    grade('review-holdout-funded', screenAnswer).checks.observed_samples,
    false,
  );
  assert.equal(
    grade('review-holdout-funded', { missedSamplesMs: [61, 80], windowMs: 60 })
      .checks.observed_samples,
    true,
  );
});

test('counts only the last ACP usage update per turn without provider traffic', () => {
  const usage = (turnId, inputTokens) => ({
    event: 'acp.event',
    data: { sessionId: 'entry', turnId, event: { tag: 'usage_update', breakdown: { inputTokens } } },
  });
  const summary = summarizeAcpUsage([usage('one', 1), usage('one', 4), usage('two', 2)]);
  assert.deepEqual(summary.input, { tokens: 6, turns: 2 });
  assert.equal(summary.requests, null);
  assert.equal(summary.output, null);
});
