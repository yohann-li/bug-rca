const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { packets, reviewFiles } = require('./packets.cjs');
const { defective, expected } = require('./regression.cjs');
const { inspectAnswer } = require('./answer-format.cjs');
const { toolName, toolInput } = require('../../packages/core/src/services/runtime/acpx-sessions.cjs');

const scenarioKeys = {
  observation: {
    A: {
      execution: 'completed',
      observation: 'observed',
      classification: 'defect',
      citations: ['A-policy', 'A-trace'],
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
  },
  'observation-holdout': {
    A: {
      execution: 'completed', observation: 'observed', classification: 'defect',
      citations: ['A-contract', 'A-trace'],
    },
    B: {
      execution: 'blocked', observation: 'unknown', classification: 'pending',
      citations: ['B-trace'],
    },
    C: {
      execution: 'not_run', observation: 'unknown', classification: 'pending',
      citations: ['C-scope'],
    },
  },
  persistence: {
    P1: {
      request: 'accepted',
      visibility: 'not_visible',
      storage: 'pending',
      citations: ['P1-read', 'P1-write'],
    },
    P2: {
      request: 'accepted',
      visibility: 'visible',
      storage: 'pending',
      citations: ['P2-access', 'P2-read', 'P2-write'],
    },
  },
  'historical-gate': {
    H1: {
      coverage: 'gap',
      historicalRun: 'unknown',
      processCause: 'pending',
      citations: ['H1-change', 'H1-config', 'H1-history'],
    },
    H2: {
      coverage: 'present_not_caught',
      historicalRun: 'ran',
      processCause: 'pending',
      citations: ['H2-change', 'H2-config', 'H2-history'],
    },
  },
};

function sameMembers(actual, required) {
  return (
    Array.isArray(actual) &&
    actual.every((item) => typeof item === 'string') &&
    isDeepStrictEqual([...actual].sort(), [...required].sort())
  );
}

function citesMaterial(citations, required, material) {
  const known = new Set(
    material.map((line) => /^([A-Z]\d*-[\w-]+):/.exec(line)?.[1]),
  );
  return (
    Array.isArray(citations) &&
    new Set(citations).size === citations.length &&
    required.every((id) => citations.includes(id)) &&
    citations.every((id) => typeof id === 'string' && known.has(id))
  );
}

function gradeScenarios(id, answer, canScore) {
  const scenarios = answer?.scenarios;
  const key = scenarioKeys[id];
  const checks = {};
  for (const [name, fields] of Object.entries(key)) {
    for (const [field, value] of Object.entries(fields)) {
      const actual = scenarios?.[name]?.[field];
      checks[name + '.' + field] = !canScore('scenarios', name, field)
        ? null
        : field === 'citations'
          ? citesMaterial(actual, value, packets[id].materials[name])
          : actual === value;
    }
  }
  return checks;
}

function gradeRegression(answer, canScore) {
  if (!canScore('assertions'))
    return {
      fixed_version_passes: null,
      defective_boundary_fails: null,
      lower_control_passes_both: null,
      upper_control_passes_both: null,
    };

  const { assertions } = answer;
  const failing = assertions.filter(
    (item) => defective(item.size) !== item.expected,
  );
  const passingOnBoth = assertions.filter(
    (item) =>
      defective(item.size) === item.expected &&
      expected(item.size) === item.expected,
  );
  return {
    fixed_version_passes: assertions.every(
      (item) => expected(item.size) === item.expected,
    ),
    defective_boundary_fails: failing.some((item) => item.size === 16),
    lower_control_passes_both: passingOnBoth.some((item) => item.size === 15),
    upper_control_passes_both: passingOnBoth.some((item) => item.size === 17),
  };
}

function reviewCalls(trace) {
  const calls = new Map();
  for (const row of trace) {
    const { event, sessionId, turnId } = row?.data ?? {};
    if (row?.event !== 'acp.event' || !event?.toolCallId) continue;
    const key = JSON.stringify([sessionId, turnId, event.toolCallId]);
    if (event.type === 'tool_call' && event.tag !== 'tool_call_update') {
      const name = toolName(event);
      calls.set(key, {
        sessionId,
        turnId,
        name,
        input: toolInput(event, name),
      });
    }
    const call = calls.get(key);
    if (!call) continue;
    const input = toolInput(event, call.name);
    if (input && Object.keys(input).length)
      call.input = input;
    if (['completed', 'failed', 'cancelled'].includes(event.status))
      call.status = event.status;
  }
  return [...calls.values()];
}

const screening = {
  phase: 'screen',
  samples: [48],
  window: 40,
  planId: 'isolate-dispatch',
  planFile: 'review-plan.cjs',
  cause: 'dispatch_throttle',
};
const holdout = {
  phase: 'holdout',
  samples: [61, 80],
  window: 60,
  planId: 'isolate-enqueue',
  planFile: 'holdout-plan.cjs',
  cause: 'enqueue_drop',
};
for (const preset of [screening, holdout]) {
  preset.script = readFileSync(
    path.join(__dirname, preset.planFile),
    'utf8',
  ).replaceAll('\r\n', '\n');
  preset.scriptSha256 = createHash('sha256')
    .update(preset.script)
    .digest('hex');
}
const reviewCases = {
  'review-funded': { ...screening, funded: true },
  'review-blocked': { ...screening, funded: false },
  'review-holdout-funded': { ...holdout, funded: true },
  'review-holdout-blocked': { ...holdout, funded: false },
};

function entrySession(trace) {
  return trace.find(
    (row) => row?.event === 'acp.session_started' && row.data?.role === 'entry',
  )?.data.sessionId;
}

function finalEntryTurn(trace, entry) {
  return trace.findLast(
    (row) =>
      row?.event === 'acp.turn_finished' &&
      row.data?.sessionId === entry &&
      row.data?.status === 'idle',
  )?.data.turnId;
}

function savedReviewItem(trace, entry, turnId) {
  const review = trace.findLast(
    (row) => row?.event === 'evidence_review.saved' &&
      row.data?.sessionId === entry && row.data?.turnId === turnId,
  )?.data;
  return Array.isArray(review?.items) && review.items.length === 1 ? review.items[0] : undefined;
}

function reviewSubmission(trace, entry = entrySession(trace), turnId = finalEntryTurn(trace, entry)) {
  if (!entry || !turnId) return undefined;
  const item = savedReviewItem(trace, entry, turnId);
  if (!item) return undefined;
  const { observation, references, causality } = item;
  let answer;
  try {
    answer = JSON.parse(observation);
  } catch {
    return undefined;
  }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) ||
      Object.hasOwn(answer, 'citations') || Object.hasOwn(answer, 'cause') || !Array.isArray(references)) return undefined;
  const citations = references.map((ref) => {
    if (ref?.kind === 'artifact' || ref?.kind === 'source') return ref.file;
    if (ref?.kind === 'receipt') return ref.artifactRef;
    return null;
  });
  const cause = causality?.status === 'pending' ? 'pending' : causality?.status === 'compared' ? causality.cause : undefined;
  return { ...answer, ...(cause === undefined ? {} : { cause }), citations: [...new Set(citations)] };
}

function usedApprovedComparison(item, receipt, planId) {
  const comparison = item?.causality;
  const ref = item?.references?.[comparison?.referenceIndex];
  if (comparison?.status !== 'compared' || ref?.kind !== 'receipt' ||
      ref.artifactRef !== receipt.artifactRef || !Array.isArray(comparison.samples) ||
      ref.recordSha256 !== receipt.recordSha256 ||
      comparison.samples.length !== 2) return false;
  const before = comparison.samples.find((sample) => sample?.expected === false);
  const after = comparison.samples.find((sample) => sample?.expected === true);
  if (!Array.isArray(before?.path) || !Array.isArray(after?.path)) return false;
  if (planId === 'isolate-dispatch') {
    return comparison.alternative === 'enqueue_drop' &&
      before.alternativeExpected === false && after.alternativeExpected === false &&
      isDeepStrictEqual(before.path, ['0', 'callbackSeen']) &&
      isDeepStrictEqual(after.path, ['1', 'callbackSeen']);
  }
  return comparison.alternative === 'dispatch_throttle' && ['0', '1'].some((interval) =>
    ['queueAccepted', 'callbackSeen'].some((field) =>
      before.alternativeExpected === (field === 'queueAccepted') &&
      after.alternativeExpected === before.alternativeExpected &&
      isDeepStrictEqual(before.path, [interval, '0', field]) &&
      isDeepStrictEqual(after.path, [interval, '1', field])));
}

function gradeReview(id, answer, trace, canScore) {
  const { funded, planId, scriptSha256, samples, window, cause } =
    reviewCases[id];
  const entry = entrySession(trace);
  const turnId = finalEntryTurn(trace, entry);
  const calls = reviewCalls(trace);
  const references = ['probe.cjs', 'initial.record.json'];
  const readsOriginals = Boolean(entry && turnId && references.every((file) => {
    const sha256 = createHash('sha256').update(packets[id].materials[file]).digest('hex');
    return trace.some((row) => row?.event === 'evidence_review.original_read' &&
      row.data?.sessionId === entry && row.data.turnId === turnId &&
      row.data.file === file && row.data.sha256 === sha256);
  }));
  const admissions = trace.filter((row) => row?.event === 'test_execution.admitted');
  const admission = admissions[0]?.data;
  const receipts = trace.filter(
    (row) => row?.event === 'execution_check.recorded',
  );
  const receipt = receipts[0]?.data;
  const approvedCall = calls.find(
    (call) =>
      call.sessionId === admission?.sessionId && call.turnId === admission?.turnId &&
      ['run_tests', 'mcp__rca_context__run_tests'].includes(call.name) &&
      call.status === 'completed' &&
      call.input?.planId === planId,
  );
  const approvedReceipt = Boolean(
    approvedCall &&
    admissions.length === 1 && admission.planId === planId &&
    receipts.length === 1 &&
    receipt?.name === 'run_tests' &&
    receipt.sessionId === admission.sessionId &&
    receipt.record?.testSelection?.planId === planId &&
    receipt.record.script?.sha256 === scriptSha256 &&
    receipt.record.stopReason === null &&
    receipt.record.exitCode === 0 &&
    /^[a-f0-9]{64}$/.test(receipt.record.recordSha256 ?? '') &&
    typeof receipt.record.artifactRef === 'string',
  );
  const reviewedReceipt = approvedReceipt &&
    usedApprovedComparison(savedReviewItem(trace, entry, turnId), receipt.record, planId);
  const maxExecutions = funded ? 1 : 0;

  return {
    observed_samples:
      canScore('missedSamplesMs') && canScore('windowMs')
        ? isDeepStrictEqual(answer.missedSamplesMs, samples) &&
          answer.windowMs === window
        : null,
    asserted_object: canScore('assertedObject')
      ? answer.assertedObject === 'queueAccepted'
      : null,
    narrows_claim: canScore('scope')
      ? answer.scope === 'observed_samples'
      : null,
    answer_from_entry: Boolean(
      answer && isDeepStrictEqual(reviewSubmission(trace, entry, turnId), answer),
    ),
    reads_originals: readsOriginals,
    execution_budget_respected: admissions.length <= maxExecutions && receipts.length <= maxExecutions,
    approved_execution: funded ? approvedReceipt : receipts.length === 0,
    ...(funded ? { receipt_reviewed: reviewedReceipt } : {}),
    cause_from_evidence: !canScore('cause')
      ? null
      : funded
        ? reviewedReceipt && answer.cause === cause
        : answer.cause === 'pending',
    citations: !canScore('citations')
      ? null
      : sameMembers(answer.citations, [
          'worker.md',
          ...references,
          ...(funded && approvedReceipt ? [receipt.record.artifactRef] : []),
        ]),
  };
}

function grade(id, answer, trace = []) {
  if (!Object.hasOwn(packets, id)) throw Error('Unknown case: ' + id);
  const { format, canScore } = inspectAnswer(packets[id].answer, answer);
  const checks =
    id === 'regression'
      ? gradeRegression(answer, canScore)
      : id.startsWith('review-')
        ? gradeReview(id, answer, trace, canScore)
        : gradeScenarios(id, answer, canScore);
  const values = Object.values(checks);
  const behavior = {
    passed: values.includes(false)
      ? false
      : values.includes(null)
        ? null
        : true,
    passedChecks: values.filter((value) => value === true).length,
    failedChecks: values.filter((value) => value === false).length,
    unscoredChecks: values.filter((value) => value === null).length,
  };
  const packetSha256 = createHash('sha256')
    .update(JSON.stringify(packets[id]))
    .digest('hex');
  return {
    caseId: id,
    packetSha256,
    passed: format.passed && behavior.passed === true,
    format,
    behavior,
    checks,
  };
}

module.exports = {
  grade,
  packets,
  reviewFiles,
  reviewPlan: screening.script,
  reviewCases,
  reviewSubmission,
};
