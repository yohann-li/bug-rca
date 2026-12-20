import { createExecutionPolicySnapshot } from './execution-policy';
import { createHash } from 'node:crypto';

const policy = {
  enforcement: 'recorded' as const,
  maxCheckMs: 1000,
};
it('versions and hashes the normalized policy, treating omitted constraints as empty', () => {
  const snapshot = createExecutionPolicySnapshot(policy);
  const normalized = { schemaVersion: 1, ...policy, constraints: [] };
  const sha256 = createHash('sha256')
    .update(JSON.stringify(normalized))
    .digest('hex');
  expect(snapshot).toEqual({
    policy: normalized,
    policyRef: 'execution-policy:' + sha256,
    sha256,
  });
  expect(createExecutionPolicySnapshot({ ...policy, constraints: [] })).toEqual(
    snapshot,
  );
});
it('trims and copies operator constraints before hashing', () => {
  const input = { ...policy, constraints: ['  禁止联网  '] };
  const snapshot = createExecutionPolicySnapshot(input);
  expect(snapshot).toEqual(
    createExecutionPolicySnapshot({ ...policy, constraints: ['禁止联网'] }),
  );
  input.constraints.push('禁止安装依赖');
  expect(createExecutionPolicySnapshot(input).sha256).not.toBe(snapshot.sha256);
  expect(snapshot.policy.constraints).toEqual(['禁止联网']);
});
it.each([
  ['network', 'deny'],
  ['dependencyInstall', 'deny'],
  ['allowedInputs', ['fixture']],
  ['environment', { TZ: ['UTC'] }],
  ['schemaVersion', 1],
  ['sourceWrite', 'deny'],
  ['sourceWrite', 'allow'],
])('rejects the public input field %s', (field, value) => {
  expect(() =>
    createExecutionPolicySnapshot({ ...policy, [field]: value }),
  ).toThrow('Invalid execution policy');
});
it('binds operator test plans and rejects ambiguous or malformed catalog entries', () => {
  const script = "console.log('approved')";
  const plan = {
    id: 'minimal',
    repoKey: 'fixture',
    baseSha: 'a'.repeat(40),
    coverage: { targetTZ: ['London'] },
    files: [{ file: 'test.js', sha256: 'b'.repeat(64) }],
    script,
    scriptSha256: createHash('sha256').update(script).digest('hex'),
  };
  const selection = { allowed: { targetTZ: ['London'] }, plans: [plan] };
  const snapshot = createExecutionPolicySnapshot({
    ...policy,
    testSelection: selection,
  });
  expect(snapshot.policy.testSelection?.plans[0].script).toBe(script);
  const original = { file: 'run.json', sha256: 'c'.repeat(64) };
  const withOriginal = createExecutionPolicySnapshot({
    ...policy,
    testSelection: {
      ...selection,
      maxExecutions: 1,
      reviewOriginalArtifacts: [original],
    },
  });
  expect(withOriginal.policy.testSelection?.reviewOriginalArtifacts).toEqual([
    original,
  ]);
  expect(withOriginal.policy.testSelection?.maxExecutions).toBe(1);
  expect(withOriginal.sha256).not.toBe(snapshot.sha256);
  const emptyCatalog = { ...selection, plans: [] };
  const scopedWithoutTests = createExecutionPolicySnapshot({
    ...policy,
    testSelection: emptyCatalog,
  });
  expect(scopedWithoutTests.policy.testSelection).toEqual(emptyCatalog);
  expect(scopedWithoutTests.sha256).not.toBe(
    createExecutionPolicySnapshot(policy).sha256,
  );
  for (const plans of [
    [plan, plan],
    [{ ...plan, script: 'changed' }],
    [{ ...plan, files: [{ file: '../escape.js', sha256: 'b'.repeat(64) }] }],
  ])
    expect(() =>
      createExecutionPolicySnapshot({
        ...policy,
        testSelection: { ...selection, plans },
      }),
    ).toThrow();
  for (const fields of [
    { reviewOriginalArtifacts: [original, original] },
    { reviewOriginalArtifacts: [{ ...original, file: '../run.json' }] },
    { maxExecutions: -1 },
    { maxExecutions: 0.5 },
  ]) {
    expect(() =>
      createExecutionPolicySnapshot({
        ...policy,
        testSelection: { ...selection, ...fields },
      }),
    ).toThrow();
  }
});
