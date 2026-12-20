const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const root = path.resolve(__dirname, "../..");
const dist = path.join(root, "packages/core/dist");
const cli = path.join(__dirname, "cli.cjs");
const lib = require("./lib.cjs");
const id = "b1825591-90fb-4bf0-89b4-8baf6a707005";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function policySnapshotOf(policy) {
  const { createExecutionPolicySnapshot } = require(
    path.join(dist, "services/investigation/execution-policy.js"),
  );
  return createExecutionPolicySnapshot(policy);
}

function writeHumanReviewFile(round, filePath, { report, keyPath, decision = "confirmed", verdict = "pass", reviewer = "Alice Reviewer", patch = "https://example.invalid/patch", reason = "Confirmed match against upstream fix." }) {
  const data = {
    reviewer,
    reviewedAt: "2026-12-13T09:00:00.000Z",
    analysisId: id,
    reportSha256: sha256(fs.readFileSync(report)),
    keySha256: sha256(fs.readFileSync(keyPath)),
    decision,
    verdict,
    reason,
    patch,
  };
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  return data;
}

function fixture(t) {
  const round = fs.mkdtempSync(path.join(os.tmpdir(), "rca-blind-score-"));
  t.after(() => fs.rmSync(round, { recursive: true, force: true }));
  const evidence = path.join(round, "archive", id, "evidence");
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(
    path.join(round, "summary.json"),
    JSON.stringify({ id, status: "success", startedAt: 1, finishedAt: 2 }),
  );
  const report = path.join(evidence, "report.md");
  fs.writeFileSync(report, "Original report\n");
  return {
    report,
    run: (...args) =>
      spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" }),
    round,
  };
}

test("blind scoring requires a seal before loading the answer key", (t) => {
  const { run, round } = fixture(t);
  const result = run("score", round, path.join(round, "missing-key.json"));
  assert.equal(result.status, 1);
  const score = JSON.parse(result.stdout);
  assert.equal(score.failure.stage, "seal");
  assert.match(score.failure.message, /seal\.json/);
  assert.doesNotMatch(score.failure.message, /missing-key\.json/);
});

test("blind scoring records a modified report and leaves the original seal intact", (t) => {
  const { run, round, report } = fixture(t);
  assert.equal(run("seal", round).status, 0);
  const seal = path.join(round, "seal.json");
  const original = fs.readFileSync(seal);
  fs.appendFileSync(report, "Edited after sealing\n");
  assert.equal(
    run("score", round, path.join(round, "missing-key.json")).status,
    1,
  );
  assert.equal(run("seal", round).status, 1);
  assert.deepEqual(fs.readFileSync(seal), original);
  const score = JSON.parse(
    fs.readFileSync(path.join(round, "score.json"), "utf8"),
  );
  assert.equal(score.failure.stage, "seal");
  assert.equal(score.results.evidence, "unscored");
});

function commandPlanRound(t, { isolation = "bubblewrap" } = {}) {
  const { run, round } = fixture(t);
  const archive = path.join(round, "archive", id);
  const evidence = path.join(archive, "evidence");
  const entry = ".ci/test.py";
  const baseSha = "a".repeat(40);
  const scriptText = [
    "import json, sys",
    "sys.path.insert(0, '/source/.rca-site')",
    "import control_mod",
    "print(json.dumps({'input': 'check()', 'actual': {'value': control_mod.VALUE}}))",
  ].join("\n");
  const entryPath = path.join(round, "w", "fixture", entry);
  fs.mkdirSync(path.dirname(entryPath), { recursive: true });
  fs.writeFileSync(entryPath, scriptText);
  const entrySha = sha256(scriptText);
  const executable =
    process.platform === "linux" && fs.existsSync("/usr/bin/python3")
      ? fs.realpathSync("/usr/bin/python3")
      : "/usr/bin/python3";
  const coverage = { suite: ["smoke"] };
  const files = [{ file: entry, sha256: entrySha }];
  const plan = {
    id: "observe-cmd",
    repoKey: "fixture",
    baseSha,
    coverage,
    files,
    command: { executable, entry, args: [], timeoutMs: 5000 },
  };
  const executionPolicy = {
    enforcement: "enforced",
    maxCheckMs: 5000,
    testSelection: { allowed: coverage, maxExecutions: 1, plans: [plan] },
  };
  const snapshot = policySnapshotOf(executionPolicy);
  fs.writeFileSync(
    path.join(round, "input.json"),
    JSON.stringify({
      repository: { repoKey: "fixture", baseSha },
      executionPolicy,
    }),
  );
  const observation = { input: "check()", actual: { value: "affected" } };
  const receiptBytes = JSON.stringify({
    schemaVersion: 1,
    artifactRef: "check-1",
    analysisId: id,
    invocationId: "inv-1",
    policyRef: snapshot.policyRef,
    policySha256: snapshot.sha256,
    executionMode: "enforced",
    unverifiedConstraints: snapshot.policy,
    sourceVersions: [{ repoKey: "fixture", baseSha }],
    exitCode: 0,
    signal: null,
    outputTruncated: false,
    stopReason: null,
    spawnError: null,
    testSelection: {
      planId: "observe-cmd",
      coverage,
      files,
      scriptSha256: entrySha,
      integrityAfter: "unchanged",
    },
    runtime: {
      isolation,
      executable,
      commit: baseSha,
      argv: [entry],
      version: "Python 3.14.4",
    },
    script: {
      sha256: entrySha,
      bytes: Buffer.byteLength(scriptText),
      postExecutionIntegrity: "unchanged",
    },
    stdout: JSON.stringify(observation),
    stderr: "",
  });
  const recordName = "evidence-1-check.record.json";
  const sourceName = "evidence-2-check.source.txt";
  const recordSha = sha256(receiptBytes);
  fs.writeFileSync(path.join(evidence, recordName), receiptBytes);
  fs.writeFileSync(path.join(evidence, sourceName), scriptText);
  fs.writeFileSync(
    path.join(evidence, "runtime-evidence-index.json"),
    JSON.stringify({
      artifacts: [
        {
          source: "check-1.record.json",
          archivedAs: recordName,
          sha256: recordSha,
          bytes: receiptBytes.length,
        },
        {
          source: "check-1.source.txt",
          archivedAs: sourceName,
          sha256: entrySha,
          bytes: Buffer.byteLength(scriptText),
        },
      ],
    }),
  );
  const quote = (value) =>
    JSON.stringify(value, null, 2)
      .split("\n")
      .map((line) => "    " + line)
      .join("\n");
  const reportText = [
    "# Bug Root Cause Analysis",
    "",
    `[Raw receipt](./${recordName}) · SHA-256 \`${recordSha}\``,
    "",
    "Exit code `0` · Tool `run_tests`",
    "",
    "**Reproduction Input**",
    "",
    quote(observation.input),
    "",
    "**Actual Output (stdout)**",
    "",
    quote(observation.actual),
    "",
    "Mechanism excerpt: matched condition",
    "",
    "## ACP Session Handoffs",
  ].join("\n");
  fs.writeFileSync(path.join(evidence, "report.md"), reportText);
  fs.writeFileSync(
    path.join(archive, "state.json"),
    JSON.stringify({ result: { reportText } }),
  );
  assert.equal(run("seal", round).status, 0);
  return { run, round, report: path.join(evidence, "report.md") };
}

test("command-plan scoring rejects missing bubblewrap isolation in receipt", (t) => {
  const { run, round } = commandPlanRound(t, { isolation: "none" });
  const key = path.join(round, "key.json");
  fs.writeFileSync(
    key,
    JSON.stringify({
      serialNumber: "CMD-1",
      category: "Command",
      fixedRelease: "1.0.1",
      expected: {
        affected: { value: "affected" },
        fixed: { value: "fixed" },
      },
      rootCause: {
        verdict: "pass",
        reviewStatus: "pending_human",
        excerpt: "Mechanism excerpt: matched condition",
        reason: "Verified.",
        patch: "https://example.invalid/patch",
      },
    }),
  );
  const result = run("score", round, key);
  assert.equal(result.status, 1);
  const score = JSON.parse(result.stdout);
  assert.equal(score.failure.stage, "evidence");
  assert.match(score.failure.message, /Plan|bubblewrap|interpreter/);
});

test("command-plan scoring validates bubblewrap control + review file on Linux and rejects unsupported hosts", (t) => {
  const { run, round, report } = commandPlanRound(t);
  const artifacts = path.resolve(__dirname, "../../artifacts");
  fs.mkdirSync(artifacts, { recursive: true });
  const mountRoot = fs.mkdtempSync(path.join(artifacts, "rca-cmd-mount-"));
  t.after(() => fs.rmSync(mountRoot, { recursive: true, force: true }));
  const mod = path.join(mountRoot, "control_mod.py");
  const modText = "VALUE = 'fixed'\n";
  fs.writeFileSync(mod, modText);
  const key = path.join(round, "key.json");
  fs.writeFileSync(
    key,
    JSON.stringify({
      serialNumber: "CMD-2",
      category: "Command",
      fixedMounts: { ".rca-site": path.relative(round, mountRoot) },
      fixedFiles: { ".rca-site/control_mod.py": sha256(modText) },
      fixedRelease: "1.0.1",
      expected: {
        affected: { value: "affected" },
        fixed: { value: "fixed" },
      },
      rootCause: {
        verdict: "pass",
        reviewStatus: "pending_human",
        excerpt: "Mechanism excerpt: matched condition",
        reason: "Verified.",
        patch: "https://example.invalid/patch",
      },
    }),
  );
  const reviewFile = path.join(round, "human-review.json");
  writeHumanReviewFile(round, reviewFile, { report, keyPath: key });
  const result = run("score", round, key, "--review", reviewFile);
  const score = JSON.parse(result.stdout);
  if (process.platform === "linux" && fs.existsSync("/usr/bin/bwrap")) {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(score.results, {
      reproduction: "pass",
      rootCause: "pass",
      evidence: "pass",
    });
    assert.equal(score.confirmationPending, false);
    assert.match(score.controlReceiptSha256, /^[a-f0-9]{64}$/);
    const controlReceipt = JSON.parse(
      fs.readFileSync(path.join(round, score.controlReceiptPath), "utf8"),
    );
    assert.equal(controlReceipt.isolation, "bubblewrap");
    assert.equal(controlReceipt.mountIntegrityAfter, "unchanged");
    assert.equal(score.mountManifest.fileCount, 1);
    assert.ok(fs.existsSync(path.join(round, score.humanReviewFile)));
    assert.deepEqual(score.fixed, { value: "fixed" });
  } else {
    assert.equal(result.status, 1);
    assert.equal(score.failure.stage, "reproduction");
    assert.match(score.failure.message, /Linux and bubblewrap/);
  }
});

function nodePermissionRound(
  t,
  {
    scriptText = [
      "const leaked = process.env.BUG_RCA_TEST_SECRET_LEAK ?? null;",
      "console.log(JSON.stringify({ input: 'probe()', actual: { version: '1.0.1', value: 'fixed', leaked } }));",
    ].join("\n"),
    observation = {
      input: "probe()",
      actual: { version: "1.0.0", value: "affected", leaked: null },
    },
    mutateReceipt,
  } = {},
) {
  const { run, round } = fixture(t);
  const archive = path.join(round, "archive", id);
  const evidence = path.join(archive, "evidence");
  const baseSha = "b".repeat(40);
  const scriptSha = sha256(scriptText);
  const coverage = { samples: ["same-input-version-comparison"] };
  const plan = {
    id: "observe-fixed-source",
    repoKey: "fixture",
    baseSha,
    coverage,
    files: [{ file: "src/index.js", sha256: "c".repeat(64) }],
    script: scriptText,
    scriptSha256: scriptSha,
  };
  const executionPolicy = {
    enforcement: "recorded",
    maxCheckMs: 30_000,
    testSelection: { allowed: coverage, maxExecutions: 1, plans: [plan] },
  };
  const snapshot = policySnapshotOf(executionPolicy);
  fs.writeFileSync(
    path.join(round, "input.json"),
    JSON.stringify({
      repository: { repoKey: "fixture", baseSha },
      executionPolicy,
    }),
  );
  const baseReceipt = {
    schemaVersion: 1,
    artifactRef: "check-node-1",
    analysisId: id,
    invocationId: "inv-node-1",
    policyRef: snapshot.policyRef,
    policySha256: snapshot.sha256,
    executionMode: "recorded",
    unverifiedConstraints: snapshot.policy,
    sourceVersions: [{ repoKey: "fixture", baseSha }],
    exitCode: 0,
    signal: null,
    outputTruncated: false,
    stopReason: null,
    spawnError: null,
    testSelection: {
      planId: "observe-fixed-source",
      coverage,
      files: plan.files,
      scriptSha256: scriptSha,
      integrityAfter: "unchanged",
    },
    runtime: {
      executable: process.execPath,
      argv: ["--permission", "script.cjs", "/repo"],
    },
    script: {
      sha256: scriptSha,
      bytes: Buffer.byteLength(scriptText),
      postExecutionIntegrity: "unchanged",
    },
    stdout: JSON.stringify(observation),
    stderr: "",
  };
  const receiptBytes = JSON.stringify(
    mutateReceipt ? mutateReceipt(baseReceipt) : baseReceipt,
  );
  const recordName = "evidence-1-check.record.json";
  const sourceName = "evidence-2-check.source.cjs";
  const recordSha = sha256(receiptBytes);
  fs.writeFileSync(path.join(evidence, recordName), receiptBytes);
  fs.writeFileSync(path.join(evidence, sourceName), scriptText);
  fs.writeFileSync(
    path.join(evidence, "runtime-evidence-index.json"),
    JSON.stringify({
      artifacts: [
        {
          source: "check-node-1.record.json",
          archivedAs: recordName,
          sha256: recordSha,
          bytes: receiptBytes.length,
        },
        {
          source: "check-node-1.source.cjs",
          archivedAs: sourceName,
          sha256: scriptSha,
          bytes: Buffer.byteLength(scriptText),
        },
      ],
    }),
  );
  const quote = (value) =>
    JSON.stringify(value, null, 2)
      .split("\n")
      .map((line) => "    " + line)
      .join("\n");
  const reportText = [
    "# Bug Root Cause Analysis",
    "",
    `[Raw receipt](./${recordName}) · SHA-256 \`${recordSha}\``,
    "",
    "Exit code `0` · Tool `run_tests`",
    "",
    "**Reproduction Input**",
    "",
    quote(observation.input),
    "",
    "**Actual Output (stdout)**",
    "",
    quote(observation.actual),
    "",
    "Root mechanism verified.",
    "",
    "## ACP Session Handoffs",
  ].join("\n");
  fs.writeFileSync(path.join(evidence, "report.md"), reportText);
  fs.writeFileSync(
    path.join(archive, "state.json"),
    JSON.stringify({ result: { reportText } }),
  );
  const sealed = run("seal", round);
  assert.equal(sealed.status, 0);
  const sealRecord = JSON.parse(fs.readFileSync(path.join(round, "seal.json"), "utf8"));
  assert.match(sealRecord.inputSha256, /^[a-f0-9]{64}$/);
  assert.equal(sealRecord.receiptCount, 1);
  return { run, round, report: path.join(evidence, "report.md") };
}

test("node-permission scoring enforces --review gate, clean control env, scorerVersion, and immutable score chain", (t) => {
  const { run, round, report } = nodePermissionRound(t);
  const keyPending = path.join(round, "key-pending.json");
  fs.writeFileSync(
    keyPending,
    JSON.stringify({
      serialNumber: "NODE-1",
      category: "Compiler",
      fixedRelease: "1.0.1",
      expected: {
        affected: { version: "1.0.0", value: "affected", leaked: null },
        fixed: { version: "1.0.1", value: "fixed", leaked: null },
      },
      behaviorCheck: {
        assertions: [
          { field: "value", affectedEquals: "affected", fixedEquals: "fixed" },
        ],
      },
      rootCause: {
        verdict: "pass",
        reviewStatus: "pending_human",
        excerpt: "Root mechanism verified.",
        reason: "Pending confirmation.",
        patch: "https://example.invalid/patch",
      },
    }),
  );

  // Self-attested confirmed in key.json without --review must fail!
  const keySelfConfirmed = path.join(round, "key-self.json");
  const selfObj = JSON.parse(fs.readFileSync(keyPending, "utf8"));
  selfObj.rootCause.reviewStatus = "confirmed";
  fs.writeFileSync(keySelfConfirmed, JSON.stringify(selfObj));
  const selfAttested = run("score", round, keySelfConfirmed);
  assert.equal(selfAttested.status, 1);
  assert.equal(JSON.parse(selfAttested.stdout).failure.stage, "rootCause");

  const prevLeak = process.env.BUG_RCA_TEST_SECRET_LEAK;
  process.env.BUG_RCA_TEST_SECRET_LEAK = "top-secret-value";
  try {
    const first = run("score", round, keyPending);
    assert.equal(first.status, 1);
    const firstScore = JSON.parse(first.stdout);
    assert.deepEqual(firstScore.results, {
      reproduction: "pass",
      rootCause: "pending_human",
      evidence: "pass",
    });
    assert.equal(firstScore.confirmationPending, true);
    assert.match(firstScore.previousScoreSha256, /^[a-f0-9]{64}$/);
    assert.equal(firstScore.scorerVersion.schemaVersion, 2);
    assert.match(firstScore.scorerVersion.cliSha256, /^[a-f0-9]{64}$/);
    assert.match(firstScore.scorerVersion.coreEvidenceSha256, /^[a-f0-9]{64}$/);
    assert.equal(firstScore.fixed.leaked, null);
    const controlReceipt = JSON.parse(
      fs.readFileSync(path.join(round, firstScore.controlReceiptPath), "utf8"),
    );
    assert.equal(controlReceipt.isolation, "node-permission");
    assert.ok(!controlReceipt.environmentKeys.includes("BUG_RCA_TEST_SECRET_LEAK"));

    // Valid --review confirms and passes with exit 0!
    const reviewFile = path.join(round, "review.json");
    writeHumanReviewFile(round, reviewFile, { report, keyPath: keyPending });
    const second = run("score", round, keyPending, "--review", reviewFile);
    assert.equal(second.status, 0, second.stderr);
    const secondScore = JSON.parse(second.stdout);
    assert.deepEqual(secondScore.results, {
      reproduction: "pass",
      rootCause: "pass",
      evidence: "pass",
    });
    assert.equal(secondScore.confirmationPending, false);
    assert.ok(fs.existsSync(path.join(round, secondScore.humanReviewFile)));
    assert.equal(
      fs.readFileSync(path.join(round, secondScore.scoreFile), "utf8"),
      fs.readFileSync(path.join(round, "score.json"), "utf8"),
    );

    // Changing key.json invalidates the old review binding!
    const keyEdited = path.join(round, "key-edited.json");
    const editedObj = JSON.parse(fs.readFileSync(keyPending, "utf8"));
    editedObj.rootCause.reason = "Edited after review.";
    fs.writeFileSync(keyEdited, JSON.stringify(editedObj));
    const third = run("score", round, keyEdited, "--review", reviewFile);
    assert.equal(third.status, 1);
    assert.equal(JSON.parse(third.stdout).failure.stage, "rootCause");

    // Placeholder reviewer rejected
    const badReview = path.join(round, "bad-review.json");
    writeHumanReviewFile(round, badReview, { report, keyPath: keyEdited, reviewer: "agent" });
    const fourth = run("score", round, keyEdited, "--review", badReview);
    assert.equal(fourth.status, 1);
    assert.match(JSON.parse(fourth.stdout).failure.message, /non-agent reviewer/);
  } finally {
    if (prevLeak === undefined) delete process.env.BUG_RCA_TEST_SECRET_LEAK;
    else process.env.BUG_RCA_TEST_SECRET_LEAK = prevLeak;
  }
});

test("failed control executions still persist immutable raw control receipts (P1-R1)", (t) => {
  for (const [label, scriptText, expectedMsg] of [
    ["nonzero", "console.error('boom'); process.exit(3);", /boom|exited with code 3/],
    ["invalid-json", "console.log('not json');", /Invalid control JSON/],
    ["empty-stdout", "process.exit(0);", /Invalid control JSON/],
  ]) {
    const { run, round } = nodePermissionRound(t, { scriptText });
    const key = path.join(round, `key-${label}.json`);
    fs.writeFileSync(
      key,
      JSON.stringify({
        serialNumber: "FAIL-1",
        category: "Control",
        fixedRelease: "1.0.1",
        expected: {
          affected: { version: "1.0.0", value: "affected", leaked: null },
          fixed: { version: "1.0.1", value: "fixed", leaked: null },
        },
        rootCause: {
          verdict: "pass",
          reviewStatus: "pending_human",
          excerpt: "Root mechanism verified.",
          reason: "Pending.",
          patch: "https://example.invalid/patch",
        },
      }),
    );
    const result = run("score", round, key);
    assert.equal(result.status, 1);
    const score = JSON.parse(result.stdout);
    assert.equal(score.failure.stage, "reproduction");
    assert.match(score.failure.message, expectedMsg);
    assert.match(score.controlReceiptSha256, /^[a-f0-9]{64}$/);
    const controlReceipt = JSON.parse(
      fs.readFileSync(path.join(round, score.controlReceiptPath), "utf8"),
    );
    assert.equal(controlReceipt.isolation, "node-permission");
    assert.ok(
      controlReceipt.exitCode === 3 || controlReceipt.parseError !== null,
    );
  }
});

test("score rejects version-only changes and validates declarative behaviorCheck assertions (P1-R6)", (t) => {
  const { run, round, report } = nodePermissionRound(t, {
    scriptText:
      "console.log(JSON.stringify({ input: 'probe()', actual: { version: '1.0.1', value: 'affected', leaked: null } }));",
  });
  const key = path.join(round, "key.json");
  fs.writeFileSync(
    key,
    JSON.stringify({
      serialNumber: "BEH-1",
      category: "Behavior",
      fixedRelease: "1.0.1",
      expected: {
        affected: { version: "1.0.0", value: "affected", leaked: null },
        fixed: { version: "1.0.1", value: "affected", leaked: null },
      },
      rootCause: {
        verdict: "pass",
        reviewStatus: "pending_human",
        excerpt: "Root mechanism verified.",
        reason: "Pending.",
        patch: "https://example.invalid/patch",
      },
    }),
  );
  const reviewFile = path.join(round, "review.json");
  writeHumanReviewFile(round, reviewFile, { report, keyPath: key });
  const res = run("score", round, key, "--review", reviewFile);
  assert.equal(res.status, 1);
  const score = JSON.parse(res.stdout);
  assert.equal(score.results.reproduction, "fail");
  assert.match(score.failure.message, /ignored version\/environment fields/);

  // Direct behaviorCheck assertion failure check
  assert.throws(
    () =>
      lib.evaluateBehaviorCheck(
        { err: "TS18016" },
        { err: "TS4094" },
        { assertions: [{ field: "err", fixedEquals: null }] },
      ),
    /Behavior assertion failed for err fixedEquals/,
  );
});

test("legacy score migration preserves original score bytes, builds continuous chain, and detects tampered chain (P1-R3)", (t) => {
  const { run, round } = nodePermissionRound(t);
  const legacyScore = {
    id,
    serialNumber: "LEG-1",
    results: { reproduction: "pass", rootCause: "pass", evidence: "pass" },
    rootCause: { verdict: "pass", excerpt: "Root mechanism verified.", reason: "Reviewed by agent", patch: "https://example.invalid/patch" },
  };
  const legacyBytes = JSON.stringify(legacyScore, null, 2) + "\n";
  const legacySha = sha256(legacyBytes);
  fs.writeFileSync(path.join(round, "score.json"), legacyBytes);

  const key = path.join(round, "key.json");
  fs.writeFileSync(
    key,
    JSON.stringify({
      serialNumber: "LEG-1",
      category: "Compiler",
      fixedRelease: "1.0.1",
      expected: {
        affected: { version: "1.0.0", value: "affected", leaked: null },
        fixed: { version: "1.0.1", value: "fixed", leaked: null },
      },
      rootCause: {
        verdict: "pass",
        reviewStatus: "pending_human",
        excerpt: "Root mechanism verified.",
        reason: "Pending.",
        patch: "https://example.invalid/patch",
      },
    }),
  );

  // Score #2 (first migration)
  const s2 = JSON.parse(run("score", round, key).stdout);
  assert.equal(s2.previousScoreSha256, legacySha);
  assert.equal(
    sha256(fs.readFileSync(path.join(round, s2.previousScoreFile))),
    legacySha,
  );

  // Score #3 chains to Score #2
  const s3 = JSON.parse(run("score", round, key).stdout);
  assert.equal(s3.previousScoreFile, s2.scoreFile);
  assert.equal(s3.previousScoreSha256, sha256(fs.readFileSync(path.join(round, s2.scoreFile))));

  // Tampering Score #3 archive file breaks Score #4
  fs.appendFileSync(path.join(round, s3.scoreFile), " ");
  const s4 = run("score", round, key);
  assert.equal(s4.status, 1);
  assert.match(s4.stderr, /tampered/);
});

test("evidence stage rejects tampered receipt policySha256 via shared core validator (P1-R2)", (t) => {
  const { run, round } = nodePermissionRound(t, {
    mutateReceipt: (r) => ({ ...r, policySha256: "f".repeat(64) }),
  });
  const key = path.join(round, "key.json");
  fs.writeFileSync(
    key,
    JSON.stringify({
      serialNumber: "EV-1",
      category: "Evidence",
      fixedRelease: "1.0.1",
      expected: {
        affected: { version: "1.0.0", value: "affected", leaked: null },
        fixed: { version: "1.0.1", value: "fixed", leaked: null },
      },
      rootCause: {
        verdict: "pass",
        reviewStatus: "pending_human",
        excerpt: "Root mechanism verified.",
        reason: "Pending.",
        patch: "https://example.invalid/patch",
      },
    }),
  );
  const res = run("score", round, key);
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).failure.stage, "evidence");
});

test("deterministic mountManifest handles Unicode, empty dirs, and dependency diff confounding (P1-R5, P1-R9)", (t) => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "rca-mnt-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "rca-mnt-b-"));
  t.after(() => {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });
  for (const [d, appVer, depVer] of [
    [dirA, "1.0", "2.0"],
    [dirB, "1.1", "2.1"],
  ]) {
    fs.mkdirSync(path.join(d, ".rca-jars", "empty-sub"), { recursive: true });
    fs.writeFileSync(path.join(d, ".rca-jars", "spring-boot-test.jar"), appVer);
    fs.writeFileSync(path.join(d, ".rca-jars", "中文依赖.jar"), depVer);
  }
  const mA = lib.computeMountManifest(dirA, { ".rca-jars": "a" });
  const mB = lib.computeMountManifest(dirB, { ".rca-jars": "b" });
  assert.equal(mA.fileCount, 2);
  const diffSingle = lib.diffMountManifests(mA, mA, ["spring-boot-test"]);
  assert.equal(diffSingle.totalChanged, 0);
  const diffMixed = lib.diffMountManifests(mA, mB, ["spring-boot-test"]);
  assert.equal(diffMixed.totalChanged, 2);
  assert.equal(diffMixed.targetChanged, 1);
  assert.equal(diffMixed.nonTargetChanged, 1);
  assert.equal(lib.resolveControlScope(undefined, diffMixed), "release_upgrade");
});

test("linux-only rejects symlinks inside a mount", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rca-mnt-link-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, ".rca-jars"));
  fs.symlinkSync("/etc/passwd", path.join(dir, ".rca-jars", "link"));
  assert.throws(() => lib.computeMountManifest(dir, { ".rca-jars": "a" }), /symlinks/);
});

test("summarize enforces shared status matrix, legacy protection, empty batch, ID match, and --report-only mode (P0-R1, P1-R10)", (t) => {
  const mkBatch = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rca-batch-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const makeRound = (batch, name, {
    rid = "11111111-1111-4111-8111-111111111111",
    status = "success",
    sealed = true,
    receiptCount = 1,
    scoreObj = null,
  } = {}) => {
    const r = path.join(batch, name);
    const ev = path.join(r, "archive", rid, "evidence");
    fs.mkdirSync(ev, { recursive: true });
    fs.writeFileSync(path.join(r, "summary.json"), JSON.stringify({ id: rid, status, startedAt: 10, finishedAt: 20 }));
    if (status === "success") {
      fs.writeFileSync(path.join(ev, "report.md"), "report");
      if (sealed) {
        fs.writeFileSync(path.join(r, "seal.json"), JSON.stringify({ id: rid, reportSha256: sha256("report") }));
      }
    }
    const artifacts = Array.from({ length: receiptCount }, (_, i) => ({
      source: `check-${i}.record.json`,
      archivedAs: `evidence-${i}.record.json`,
      sha256: "a".repeat(64),
      bytes: 10,
    }));
    fs.writeFileSync(path.join(ev, "runtime-evidence-index.json"), JSON.stringify({ artifacts }));
    if (scoreObj !== null) {
      fs.writeFileSync(path.join(r, "score.json"), JSON.stringify(scoreObj));
    }
  };
  const runSummary = (...args) =>
    spawnSync(process.execPath, [cli, "summary", ...args], { encoding: "utf8" });

  // 1. Empty batch
  const emptyBatch = mkBatch();
  const emptyRes = runSummary(emptyBatch);
  assert.equal(emptyRes.status, 1);
  const emptyJson = JSON.parse(emptyRes.stdout);
  assert.equal(emptyJson.officialBatchPass, false);
  assert.equal(emptyJson.metrics.officialPassRate, null);

  // 2. Confirmed pass + reproduction/evidence pass => official pass exit 0
  const okBatch = mkBatch();
  makeRound(okBatch, "case-ok", {
    scoreObj: {
      id: "11111111-1111-4111-8111-111111111111",
      serialNumber: "OK-1",
      humanReviewSha256: "b".repeat(64),
      receiptSha256: "c".repeat(64),
      results: { reproduction: "pass", rootCause: "pass", evidence: "pass" },
      rootCause: { verdict: "pass", reviewStatus: "confirmed", reason: "Confirmed by Alice." },
    },
  });
  const okRes = runSummary(okBatch);
  assert.equal(okRes.status, 0);
  const okJson = JSON.parse(okRes.stdout);
  assert.equal(okJson.officialBatchPass, true);
  assert.equal(okJson.metrics.officialPassCount, 1);

  // 3. Full matrix testing all P0-R1 edge cases in mixed batch + batch-meta.json
  const matrixBatch = mkBatch();
  fs.writeFileSync(
    path.join(matrixBatch, "batch-meta.json"),
    JSON.stringify({
      rounds: {
        "r0-zero-receipt": { caseId: "TS", attempt: 1, eligibility: "superseded", supersededBy: "r1-pending-pass" },
        "r1-pending-pass": { caseId: "TS", attempt: 2, eligibility: "eligible" },
        "r2-pending-partial": { caseId: "PY", attempt: 1, eligibility: "eligible" },
        "r3-confirmed-partial": { caseId: "RS", attempt: 1, eligibility: "eligible" },
        "r4-confirmed-fail": { caseId: "GO", attempt: 1, eligibility: "eligible" },
        "r5-rejected-pass": { caseId: "JV", attempt: 1, eligibility: "eligible" },
        "r6-confirmed-repro-fail": { caseId: "C6", attempt: 1, eligibility: "eligible" },
        "r7-confirmed-evid-fail": { caseId: "C7", attempt: 1, eligibility: "eligible" },
        "r8-legacy-pass": { caseId: "C8", attempt: 1, eligibility: "eligible" },
        "r9-unscored": { caseId: "C9", attempt: 1, eligibility: "eligible" },
      },
    }),
  );
  const baseId = "11111111-1111-4111-8111-111111111111";
  makeRound(matrixBatch, "r0-zero-receipt", { receiptCount: 0, scoreObj: null });
  makeRound(matrixBatch, "r1-pending-pass", {
    scoreObj: { id: baseId, receiptSha256: "c".repeat(64), results: { reproduction: "pass", rootCause: "pending_human", evidence: "pass" }, rootCause: { verdict: "pass", reviewStatus: "pending_human", reason: "Pending." } },
  });
  makeRound(matrixBatch, "r2-pending-partial", {
    scoreObj: { id: baseId, receiptSha256: "c".repeat(64), results: { reproduction: "pass", rootCause: "pending_human", evidence: "pass" }, rootCause: { verdict: "partial", reviewStatus: "pending_human", reason: "Pending." } },
  });
  makeRound(matrixBatch, "r3-confirmed-partial", {
    scoreObj: { id: baseId, receiptSha256: "c".repeat(64), humanReviewSha256: "b".repeat(64), results: { reproduction: "pass", rootCause: "partial", evidence: "pass" }, rootCause: { verdict: "partial", reviewStatus: "confirmed", reason: "Confirmed partial." } },
  });
  makeRound(matrixBatch, "r4-confirmed-fail", {
    scoreObj: { id: baseId, receiptSha256: "c".repeat(64), humanReviewSha256: "b".repeat(64), results: { reproduction: "pass", rootCause: "fail", evidence: "pass" }, rootCause: { verdict: "fail", reviewStatus: "confirmed", reason: "Confirmed fail." } },
  });
  makeRound(matrixBatch, "r5-rejected-pass", {
    scoreObj: { id: baseId, receiptSha256: "c".repeat(64), humanReviewSha256: "b".repeat(64), results: { reproduction: "pass", rootCause: "fail", evidence: "pass" }, rootCause: { verdict: "pass", reviewStatus: "rejected", reason: "Rejected." } },
  });
  makeRound(matrixBatch, "r6-confirmed-repro-fail", {
    scoreObj: { id: baseId, receiptSha256: "c".repeat(64), humanReviewSha256: "b".repeat(64), results: { reproduction: "fail", rootCause: "pass", evidence: "pass" }, rootCause: { verdict: "pass", reviewStatus: "confirmed", reason: "Confirmed." } },
  });
  makeRound(matrixBatch, "r7-confirmed-evid-fail", {
    scoreObj: { id: baseId, receiptSha256: "c".repeat(64), humanReviewSha256: "b".repeat(64), results: { reproduction: "pass", rootCause: "pass", evidence: "fail" }, rootCause: { verdict: "pass", reviewStatus: "confirmed", reason: "Confirmed." } },
  });
  // Legacy score pretending pass with missing reviewStatus and missing confirmationPending
  makeRound(matrixBatch, "r8-legacy-pass", {
    scoreObj: { id: baseId, receiptSha256: "c".repeat(64), results: { reproduction: "pass", rootCause: "pass", evidence: "pass" }, rootCause: { excerpt: "e", reason: "Confirmed in prose.", patch: "https://example.invalid/p" } },
  });
  makeRound(matrixBatch, "r9-unscored", { receiptCount: 1, scoreObj: null });

  const gateRes = runSummary(matrixBatch);
  assert.equal(gateRes.status, 1);
  const reportOnlyRes = runSummary(matrixBatch, "--report-only");
  assert.equal(reportOnlyRes.status, 0);
  const sum = JSON.parse(reportOnlyRes.stdout);
  assert.equal(sum.officialBatchPass, false);
  assert.equal(sum.metrics.totalRoundsLaunched, 10);
  assert.equal(sum.metrics.supersededRounds, 1);
  assert.equal(sum.metrics.eligibleRounds, 9);
  assert.equal(sum.metrics.officialPassCount, 0);
  assert.equal(sum.metrics.firstAttemptExecuted, 8);
  const byName = Object.fromEntries(sum.cases.map((c) => [c.case, c]));
  assert.equal(byName["r0-zero-receipt"].executionStatus, "zero_receipts");
  assert.equal(byName["r1-pending-pass"].officialPass, false);
  assert.equal(byName["r1-pending-pass"].effectiveRootCause, "pending_human");
  assert.equal(byName["r3-confirmed-partial"].effectiveRootCause, "partial");
  assert.equal(byName["r3-confirmed-partial"].officialPass, false);
  assert.equal(byName["r4-confirmed-fail"].effectiveRootCause, "fail");
  assert.equal(byName["r5-rejected-pass"].effectiveRootCause, "fail");
  assert.equal(byName["r6-confirmed-repro-fail"].officialPass, false);
  assert.equal(byName["r7-confirmed-evid-fail"].officialPass, false);
  assert.equal(byName["r8-legacy-pass"].rootCauseReviewStatus, "pending_human");
  assert.equal(byName["r8-legacy-pass"].effectiveRootCause, "pending_human");
  assert.equal(byName["r8-legacy-pass"].officialPass, false);
  assert.equal(byName["r9-unscored"].effectiveRootCause, "unscored");

  // 4. Score ID mismatch rejected even in --report-only mode
  const badBatch = mkBatch();
  makeRound(badBatch, "bad", {
    scoreObj: { id: "22222222-2222-4222-8222-222222222222" },
  });
  const badRes = runSummary(badBatch, "--report-only");
  assert.equal(badRes.status, 1);
  assert.match(badRes.stderr, /different run/);
});
