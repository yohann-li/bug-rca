const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const {
  digestBytes,
  computeMountManifest,
  diffMountManifests,
  resolveControlScope,
  evaluateBehaviorCheck,
  validateHumanReview,
  evaluateRoundStatus,
} = require("./lib.cjs");
const { createTrialRuntime } = require("../guidance-evals/acp-trial.cjs");

const root = path.resolve(__dirname, "../..");
const dist = path.join(root, "packages/core/dist");
const digest = digestBytes;
const read = (filename) => JSON.parse(fs.readFileSync(filename, "utf8"));
const write = (filename, data) =>
  fs.writeFileSync(filename, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
  });
const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    timeout: 20_000,
    maxBuffer: 32 * 1024 * 1024,
  });
const localFile =
  /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;

function workspacePath(base, relative) {
  const target = fs.realpathSync(path.resolve(base, relative));
  const inside = path.relative(fs.realpathSync(root), target);
  assert.ok(
    inside &&
      inside !== ".." &&
      !inside.startsWith(".." + path.sep) &&
      !path.isAbsolute(inside),
    "Evaluation input must stay inside this repository",
  );
  return target;
}

function stageMounts(base, mounts, target) {
  for (const [name, location] of Object.entries(mounts ?? {})) {
    assert.match(name, /^\.?[A-Za-z0-9][A-Za-z0-9_.-]*$/);
    assert.ok(name !== ".git" && name !== "." && name !== "..");
    const source = workspacePath(base, location);
    for (const item of fs.readdirSync(source, {
      recursive: true,
      withFileTypes: true,
    })) {
      assert.ok(
        item.name !== ".git" && (item.isFile() || item.isDirectory()),
        "Mounts require regular directories and files",
      );
    }
    fs.cpSync(source, path.join(target, name), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
}

async function investigate(intakePath, round) {
  const { createAnalyzer, loadProjectTestPolicy } = require(
    path.join(dist, "index.js"),
  );
  const intake = read(intakePath);
  const { agentName } = require("../../packages/core/src/services/runtime/provider-config.cjs");
  const agent = agentName(intake.agent ?? process.env.BUG_RCA_AGENT);
  const base = path.dirname(intakePath);
  const { repository, bugSnapshot } = intake;
  assert.match(repository.repoKey, /^[A-Za-z0-9][A-Za-z0-9_-]*$/);
  assert.match(repository.baseSha, /^[a-f0-9]{40}$/);
  const source = workspacePath(base, intake.source);
  assert.equal(
    git(source, "rev-parse", "HEAD").toString().trim(),
    repository.baseSha,
  );
  const isCommandPlan = Boolean(intake.commandPlan);
  if (isCommandPlan) {
    assert.equal(
      process.platform,
      "linux",
      "Command-plan blind evaluations require Linux and bubblewrap",
    );
  }
  const script = isCommandPlan
    ? undefined
    : fs.readFileSync(workspacePath(base, intake.probe), "utf8");
  fs.mkdirSync(round);
  const workspace = path.join(round, "w");
  const checkout = path.join(workspace, repository.repoKey);
  const evidence = path.join(workspace, ".rca", "evidence");
  const archiveRoot = path.join(round, "archive");
  fs.mkdirSync(evidence, { recursive: true });
  let executionPolicy;
  let probeSha256;
  const affectedMountTarget = isCommandPlan ? checkout : evidence;
  if (isCommandPlan) {
    git(
      root,
      "clone",
      "--no-local",
      "--no-checkout",
      "--template=",
      source,
      checkout,
    );
    git(checkout, "remote", "remove", "origin");
    git(
      checkout,
      "-c",
      "core.hooksPath=/dev/null",
      "checkout",
      "--detach",
      repository.baseSha,
    );
    assert.equal(
      git(checkout, "rev-parse", "HEAD").toString().trim(),
      repository.baseSha,
    );
    stageMounts(base, intake.mounts, checkout);
    executionPolicy = loadProjectTestPolicy(
      checkout,
      repository,
      intake.projectPath ?? "/usr/bin",
      intake.maxCheckMs ?? 30_000,
    );
    const plan = executionPolicy.testSelection.plans[0];
    probeSha256 = plan.files.find((f) => f.file === plan.command.entry).sha256;
  } else {
    const files = intake.files.map((file) => {
      assert.match(file, localFile);
      const bytes = git(source, "show", `${repository.baseSha}:${file}`);
      const output = path.join(checkout, file);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, bytes, { flag: "wx" });
      return { file, sha256: digest(bytes) };
    });
    stageMounts(base, intake.mounts, evidence);
    const coverage = { samples: ["same-input-version-comparison"] };
    const plan = {
      id: "observe-fixed-source",
      repoKey: repository.repoKey,
      baseSha: repository.baseSha,
      coverage,
      files,
      script,
      scriptSha256: digest(script),
    };
    probeSha256 = plan.scriptSha256;
    executionPolicy = {
      enforcement: "recorded",
      maxCheckMs: 30_000,
      constraints: [
        "Investigate the pinned source in read-only mode and use the approved reproduction plan. Do not access the network, install dependencies, or modify source files. Limit historical and causal conclusions to the available evidence.",
      ],
      testSelection: { allowed: coverage, maxExecutions: 1, plans: [plan] },
    };
  }
  const affectedMountManifest = computeMountManifest(
    affectedMountTarget,
    intake.mounts,
  );
  if (affectedMountManifest) {
    write(
      path.join(round, "affected-mounts.manifest.json"),
      affectedMountManifest,
    );
  }
  const input = {
    bugSnapshot,
    repository,
    executionPolicy,
  };
  write(path.join(round, "input.json"), input);
  const model = intake.model || process.env.BUG_RCA_MODEL?.trim() || undefined;
  write(path.join(round, "version.json"), {
    head: git(root, "rev-parse", "HEAD").toString().trim(),
    trackedDiffSha256: digest(git(root, "diff", "--binary", "HEAD", "--")),
    node: process.version,
    model,
    agent,
    probeSha256,
    affectedMountManifest: affectedMountManifest
      ? {
          algorithm: affectedMountManifest.algorithm,
          mounts: affectedMountManifest.mounts,
          fileCount: affectedMountManifest.fileCount,
          manifestSha256: affectedMountManifest.manifestSha256,
        }
      : null,
  });
  const { runtime, failure } = createTrialRuntime({dist, workspace, repository, archiveRoot, model, agent, isCommandPlan});
  const result = await createAnalyzer({
    archiveRoot,
    runtime,
    config: {
      BUG_RCA_TIMEOUT_MS: String(intake.timeoutMs ?? 720_000),
      BUG_RCA_MAX_TOOL_CALLS: "100",
      BUG_RCA_SEND_SCREENSHOTS: "off",
    },
  }).analyze(input);
  let affectedMountIntegrityAfter = null;
  if (affectedMountManifest) {
    const afterManifest = computeMountManifest(
      affectedMountTarget,
      intake.mounts,
    );
    affectedMountIntegrityAfter =
      afterManifest?.manifestSha256 === affectedMountManifest.manifestSha256
        ? "unchanged"
        : "changed_or_unsafe";
    assert.equal(
      affectedMountIntegrityAfter,
      "unchanged",
      "Affected mounts changed during investigation",
    );
  }
  const { id, status, stopReason, errorMessage, startedAt, finishedAt } =
    result;
  const summary = {
    id,
    status,
    stopReason,
    errorMessage,
    startedAt,
    finishedAt,
    runtimeFailure: failure(),
    ...(affectedMountIntegrityAfter !== null
      ? { affectedMountIntegrityAfter }
      : {}),
  };
  write(path.join(round, "summary.json"), summary);
  if (status === "success") seal(round);
  else process.exitCode = 1;
  return summary;
}

function locations(round) {
  const summary = read(path.join(round, "summary.json"));
  assert.match(summary.id, /^[a-f0-9-]{36}$/);
  const archive = path.join(round, "archive", summary.id);
  return { summary, archive, evidence: path.join(archive, "evidence") };
}

function seal(round) {
  const { summary, evidence } = locations(round);
  assert.equal(summary.status, "success");
  const reportSha256 = digest(
    fs.readFileSync(path.join(evidence, "report.md")),
  );
  const optionalDigest = (file) =>
    fs.existsSync(file) ? digest(fs.readFileSync(file)) : undefined;
  const inputSha256 = optionalDigest(path.join(round, "input.json"));
  const versionSha256 = optionalDigest(path.join(round, "version.json"));
  const affectedMountManifestSha256 = optionalDigest(
    path.join(round, "affected-mounts.manifest.json"),
  );
  const evidenceIndexPath = path.join(evidence, "runtime-evidence-index.json");
  const evidenceIndexSha256 = optionalDigest(evidenceIndexPath);
  const receiptCount = fs.existsSync(evidenceIndexPath)
    ? read(evidenceIndexPath).artifacts.filter((item) =>
        item.source?.endsWith(".record.json"),
      ).length
    : undefined;
  const file = path.join(round, "seal.json");
  if (fs.existsSync(file)) {
    const prior = read(file);
    assert.equal(prior.id, summary.id);
    assert.equal(prior.reportSha256, reportSha256);
    if (prior.inputSha256 !== undefined)
      assert.equal(prior.inputSha256, inputSha256);
    if (prior.versionSha256 !== undefined)
      assert.equal(prior.versionSha256, versionSha256);
    if (prior.affectedMountManifestSha256 !== undefined)
      assert.equal(
        prior.affectedMountManifestSha256,
        affectedMountManifestSha256,
      );
    if (prior.evidenceIndexSha256 !== undefined)
      assert.equal(prior.evidenceIndexSha256, evidenceIndexSha256);
    if (prior.receiptCount !== undefined)
      assert.equal(prior.receiptCount, receiptCount);
    return prior;
  }
  const record = {
    id: summary.id,
    reportSha256,
    ...(inputSha256 !== undefined ? { inputSha256 } : {}),
    ...(versionSha256 !== undefined ? { versionSha256 } : {}),
    ...(affectedMountManifestSha256 !== undefined
      ? { affectedMountManifestSha256 }
      : {}),
    ...(evidenceIndexSha256 !== undefined ? { evidenceIndexSha256 } : {}),
    ...(receiptCount !== undefined ? { receiptCount } : {}),
    sealedAt: new Date().toISOString(),
  };
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return record;
}

function minimalNodeControlEnv(post) {
  const whitelist = [
    "PATH",
    "Path",
    "SystemRoot",
    "ComSpec",
    "PATHEXT",
    "TMPDIR",
    "TEMP",
    "TMP",
  ];
  return {
    ...Object.fromEntries(
      whitelist
        .filter((key) => process.env[key] !== undefined)
        .map((key) => [key, process.env[key]]),
    ),
    HOME: post,
    USERPROFILE: post,
  };
}

function scorerVersionSnapshot(scoredAt) {
  let head = null;
  let trackedDiffSha256 = null;
  try {
    head = git(root, "rev-parse", "HEAD").toString().trim();
    trackedDiffSha256 = digest(git(root, "diff", "--binary", "HEAD", "--"));
  } catch {}
  const coreEvidencePath = path.join(
    root,
    "packages/core/src/services/runtime/execution-evidence.cjs",
  );
  return {
    schemaVersion: 2,
    head,
    trackedDiffSha256,
    cliSha256: digest(fs.readFileSync(__filename)),
    libSha256: digest(fs.readFileSync(path.join(__dirname, "lib.cjs"))),
    coreEvidenceSha256: fs.existsSync(coreEvidencePath)
      ? digest(fs.readFileSync(coreEvidencePath))
      : null,
    node: process.version,
    scoredAt,
  };
}

function persistScore(round, scoreId, { keySha256, scorerVersion }, result) {
  const scoresDir = path.join(round, "scores");
  fs.mkdirSync(scoresDir, { recursive: true, mode: 0o700 });
  const scorePath = path.join(round, "score.json");
  let previousScoreSha256 = null;
  let previousScoreFile = null;
  if (fs.existsSync(scorePath)) {
    const prevBytes = fs.readFileSync(scorePath);
    previousScoreSha256 = digest(prevBytes);
    const prevObj = JSON.parse(prevBytes.toString("utf8"));
    if (prevObj.scoreFile) {
      const prevAbs = path.join(round, prevObj.scoreFile);
      assert.ok(
        fs.existsSync(prevAbs),
        `Previous score record missing: ${prevObj.scoreFile}`,
      );
      assert.equal(
        digest(fs.readFileSync(prevAbs)),
        previousScoreSha256,
        `Previous score record tampered: ${prevObj.scoreFile}`,
      );
      previousScoreFile = prevObj.scoreFile;
    } else {
      const legacyRel = path.join(
        "scores",
        `legacy-${previousScoreSha256.slice(0, 12)}.score.json`,
      );
      const legacyAbs = path.join(round, legacyRel);
      if (!fs.existsSync(legacyAbs)) {
        fs.writeFileSync(legacyAbs, prevBytes, { flag: "wx", mode: 0o600 });
      } else {
        assert.equal(
          digest(fs.readFileSync(legacyAbs)),
          previousScoreSha256,
          `Migrated legacy score mismatch: ${legacyRel}`,
        );
      }
      previousScoreFile = legacyRel;
    }
  }
  const immutablePath = path.join(scoresDir, `${scoreId}.score.json`);
  const record = {
    ...result,
    scoreId,
    keySha256: keySha256 ?? null,
    scorerHead: scorerVersion?.head ?? null,
    scorerVersion,
    previousScoreSha256,
    previousScoreFile,
    scoreFile: path.relative(round, immutablePath),
  };
  const serialized = JSON.stringify(record, null, 2) + "\n";
  fs.writeFileSync(immutablePath, serialized, {
    flag: "wx",
    mode: 0o600,
  });
  fs.writeFileSync(scorePath, serialized, { mode: 0o600 });
  return record;
}

async function scoreVerified(
  round,
  keyPath,
  audit,
  scoreId,
  scorerVersion,
  { reviewPath } = {},
) {
  const { summary, evidence, archive } = locations(round);
  const sealRecord = read(path.join(round, "seal.json"));
  const { id, reportSha256, sealedAt } = sealRecord;
  const reportPath = path.join(evidence, "report.md");
  const report = fs.readFileSync(reportPath, "utf8");
  assert.equal(summary.id, id);
  assert.equal(digest(report), reportSha256);

  const inputPath = path.join(round, "input.json");
  const versionPath = path.join(round, "version.json");
  const indexPath = path.join(evidence, "runtime-evidence-index.json");
  const affectedMountFile = path.join(round, "affected-mounts.manifest.json");
  if (sealRecord.inputSha256 !== undefined)
    assert.equal(digest(fs.readFileSync(inputPath)), sealRecord.inputSha256);
  if (sealRecord.versionSha256 !== undefined)
    assert.equal(digest(fs.readFileSync(versionPath)), sealRecord.versionSha256);
  if (sealRecord.affectedMountManifestSha256 !== undefined)
    assert.equal(
      digest(fs.readFileSync(affectedMountFile)),
      sealRecord.affectedMountManifestSha256,
    );
  if (sealRecord.evidenceIndexSha256 !== undefined)
    assert.equal(
      digest(fs.readFileSync(indexPath)),
      sealRecord.evidenceIndexSha256,
    );

  const keyBytes = fs.readFileSync(keyPath);
  const keySha256 = digest(keyBytes);
  audit.keySha256 = keySha256;
  const key = JSON.parse(keyBytes.toString("utf8"));
  audit.serialNumber = key.serialNumber;
  audit.category = key.category;

  audit.stage = "evidence";
  const input = read(inputPath);
  const plan = input.executionPolicy.testSelection.plans[0];
  const isCommandPlan = Boolean(plan.command);
  const expectedScriptSha256 = isCommandPlan
    ? plan.files.find((f) => f.file === plan.command.entry)?.sha256
    : plan.scriptSha256;
  if (isCommandPlan) {
    assert.match(expectedScriptSha256 ?? "", /^[a-f0-9]{64}$/);
  } else {
    assert.equal(digest(plan.script), plan.scriptSha256);
  }
  const index = read(indexPath);
  const indexedReceiptCount = index.artifacts.filter((item) =>
    item.source?.endsWith(".record.json"),
  ).length;
  if (sealRecord.receiptCount !== undefined) {
    assert.equal(indexedReceiptCount, sealRecord.receiptCount);
  }
  const [top] = report.split("## ACP Session Handoffs");
  const links = [
    ...top.matchAll(
      /^\[Raw receipt\]\(\.\/([A-Za-z0-9._-]+\.record\.json)\) · SHA-256 `([a-f0-9]{64})`$/gm,
    ),
  ];
  assert.equal(links.length, 1, "Report needs one archived execution link");
  const [, name, sha256] = links[0];
  const bytes = fs.readFileSync(path.join(evidence, name));
  const receipt = JSON.parse(bytes);
  assert.equal(digest(bytes), sha256);
  assert.ok(
    index.artifacts.some(
      (item) =>
        item.archivedAs === name &&
        item.sha256 === sha256 &&
        item.bytes === bytes.length,
    ),
    "Receipt is missing from runtime-evidence-index.json",
  );
  const sourceItem = receipt.artifactRef
    ? index.artifacts.find((item) =>
        item.source?.startsWith(receipt.artifactRef + ".source."),
      )
    : undefined;
  assert.ok(sourceItem, "Missing archived executed source in evidence index");
  const archivedSourceBytes = fs.readFileSync(
    path.join(evidence, sourceItem.archivedAs),
  );
  assert.equal(digest(archivedSourceBytes), sourceItem.sha256);

  const { createExecutionPolicySnapshot } = require(
    path.join(dist, "services/investigation/execution-policy.js"),
  );
  const { verifyReceiptRecord } = require(
    path.join(dist, "services/runtime/execution-evidence.cjs"),
  );
  const policySnapshot = createExecutionPolicySnapshot(input.executionPolicy);
  assert.ok(
    input.repository?.repoKey && input.repository?.baseSha,
    "input.json must bind repository.repoKey and repository.baseSha",
  );
  verifyReceiptRecord(receipt, {
    analysisId: id,
    policySnapshot,
    repoVersions: [
      { repoKey: input.repository.repoKey, baseSha: input.repository.baseSha },
    ],
    plan,
    expectedScriptSha256,
    archivedSourceBytes,
    requireArchivedSource: true,
    requireComplete: true,
  });

  assert.ok(top.includes(`Exit code \`${receipt.exitCode}\``));
  assert.equal(
    read(path.join(archive, "state.json")).result.reportText,
    report,
  );
  const observation = JSON.parse(receipt.stdout);
  for (const [label, value] of [
    ["Reproduction Input", observation.input],
    ["Actual Output (stdout)", observation.actual],
  ]) {
    const pretty = JSON.stringify(value, null, 2)
      .split("\n")
      .map((line) => "    " + line)
      .join("\n");
    assert.ok(
      top.includes(`**${label}**\n\n${pretty}`),
      `Report lost ${label}`,
    );
  }
  audit.results.evidence = "pass";

  audit.stage = "rootCause";
  const { verdict, reviewStatus: keyReviewStatus, excerpt, reason, patch } =
    key.rootCause ?? {};
  assert.ok(
    ["pass", "partial", "fail"].includes(verdict) &&
      ["pending_human", "confirmed", "rejected"].includes(keyReviewStatus) &&
      excerpt?.trim() &&
      report.includes(excerpt) &&
      reason?.trim(),
    "Invalid rootCause review fields or missing reviewStatus",
  );
  assert.equal(new URL(patch).protocol, "https:");
  if (keyReviewStatus === "confirmed" && !reviewPath) {
    throw Error(
      "Self-attested reviewStatus=confirmed in key.json requires --review <review.json>",
    );
  }
  let humanReview = null;
  let humanReviewFile = null;
  let humanReviewSha256 = null;
  let effectiveReviewStatus = keyReviewStatus;
  let finalVerdict = verdict;
  if (reviewPath) {
    const reviewBytes = fs.readFileSync(reviewPath);
    humanReview = validateHumanReview(JSON.parse(reviewBytes.toString("utf8")), {
      summaryId: id,
      reportSha256,
      keySha256,
      patch,
    });
    const reviewsDir = path.join(round, "reviews");
    fs.mkdirSync(reviewsDir, { recursive: true, mode: 0o700 });
    const archivedReviewPath = path.join(reviewsDir, `${scoreId}.review.json`);
    const reviewPayload = JSON.stringify(humanReview, null, 2) + "\n";
    fs.writeFileSync(archivedReviewPath, reviewPayload, {
      flag: "wx",
      mode: 0o600,
    });
    humanReviewFile = path.relative(round, archivedReviewPath);
    humanReviewSha256 = digest(reviewPayload);
    effectiveReviewStatus = humanReview.decision;
    finalVerdict = humanReview.verdict;
  }
  const preliminaryStatus = evaluateRoundStatus({
    summary,
    seal: sealRecord,
    receiptCount: indexedReceiptCount,
    score: {
      receiptSha256: sha256,
      humanReviewSha256,
      results: { evidence: "pass", reproduction: "unscored" },
      rootCause: { verdict: finalVerdict, reviewStatus: effectiveReviewStatus },
    },
  });
  audit.results.rootCause = preliminaryStatus.effectiveRootCause;
  audit.rootCause = {
    verdict: finalVerdict,
    reviewStatus: effectiveReviewStatus,
    excerpt,
    reason,
    patch,
  };
  audit.confirmationPending = preliminaryStatus.confirmationPending;
  if (humanReviewFile) {
    audit.humanReview = humanReview;
    audit.humanReviewFile = humanReviewFile;
    audit.humanReviewSha256 = humanReviewSha256;
  }

  audit.stage = "reproduction";
  if (isCommandPlan) {
    assert.equal(
      process.platform,
      "linux",
      "Command-plan blind scoring requires Linux and bubblewrap",
    );
  }
  const scoresDir = path.join(round, "scores");
  fs.mkdirSync(scoresDir, { recursive: true, mode: 0o700 });
  const post = fs.mkdtempSync(path.join(round, "scored-"));
  try {
    const base = path.dirname(keyPath);
    const fixed = key.fixedSource ? workspacePath(base, key.fixedSource) : post;
    if (key.fixedCommit)
      assert.equal(
        git(fixed, "rev-parse", "HEAD").toString().trim(),
        key.fixedCommit,
      );
    stageMounts(base, key.fixedMounts, post);
    const fixedFullManifest = computeMountManifest(post, key.fixedMounts);
    let fixedManifestFile = null;
    if (fixedFullManifest) {
      const fixedManifestAbs = path.join(
        scoresDir,
        `${scoreId}-fixed-mounts.manifest.json`,
      );
      write(fixedManifestAbs, fixedFullManifest);
      fixedManifestFile = path.relative(round, fixedManifestAbs);
    }
    const affectedFullManifest = fs.existsSync(affectedMountFile)
      ? read(affectedMountFile)
      : null;
    const mountDiff =
      affectedFullManifest || fixedFullManifest
        ? diffMountManifests(
            affectedFullManifest,
            fixedFullManifest,
            key.targetMountPatterns ?? [],
          )
        : null;
    const controlScope = resolveControlScope(key.controlScope, mountDiff);
    const fixedMountSummary = fixedFullManifest
      ? {
          algorithm: fixedFullManifest.algorithm,
          mounts: fixedFullManifest.mounts,
          fileCount: fixedFullManifest.fileCount,
          manifestSha256: fixedFullManifest.manifestSha256,
          manifestFile: fixedManifestFile,
        }
      : null;

    for (const [file, hash] of Object.entries(key.fixedFiles ?? {})) {
      assert.match(file, localFile);
      assert.equal(
        digest(fs.readFileSync(path.join(fixed, file))),
        hash,
        `Unexpected control bytes for ${file}`,
      );
    }

    let control = null;
    let controlExitCode = null;
    let parseError = null;
    let spawnError = null;
    let stopReason = null;
    let signal = null;
    let outputTruncated = false;
    let stdoutText = "";
    let stderrText = "";
    let controlIntegrity = "changed_or_unsafe";
    let mountIntegrityAfter = fixedFullManifest ? "unchanged" : null;
    let runnerThrew = null;
    let controlReceipt;
    const controlStartMs = Date.now();
    const controlStartedAt = new Date(controlStartMs).toISOString();

    if (isCommandPlan) {
      const { isolatedProject } = require(
        path.join(dist, "services/runtime/project-isolation.cjs"),
      );
      const entrySource = path.join(
        round,
        "w",
        plan.repoKey,
        plan.command.entry,
      );
      const entryTarget = path.join(post, plan.command.entry);
      fs.mkdirSync(path.dirname(entryTarget), { recursive: true });
      fs.copyFileSync(entrySource, entryTarget);
      assert.equal(
        digest(fs.readFileSync(entryTarget)),
        expectedScriptSha256,
        "Control entry script hash mismatch",
      );
      let run = null;
      try {
        run = await isolatedProject(plan.command, {
          cwd: post,
          timeoutMs: plan.command.timeoutMs,
        });
      } catch (err) {
        runnerThrew = err.message;
      }
      try {
        controlIntegrity =
          digest(fs.readFileSync(entryTarget)) === expectedScriptSha256
            ? "unchanged"
            : "changed_or_unsafe";
      } catch {}
      if (fixedFullManifest) {
        try {
          const afterFixed = computeMountManifest(post, key.fixedMounts);
          mountIntegrityAfter =
            afterFixed?.manifestSha256 === fixedFullManifest.manifestSha256
              ? "unchanged"
              : "changed_or_unsafe";
        } catch {
          mountIntegrityAfter = "changed_or_unsafe";
        }
      }
      if (run) {
        controlExitCode = run.exitCode;
        signal = run.signal ?? null;
        stopReason = run.stopped ?? null;
        spawnError = run.stopped === "spawn_failed" ? "spawn_failed" : null;
        outputTruncated = run.stopped === "output_limit";
        stdoutText = run.stdout ?? "";
        stderrText = run.stderr ?? "";
      } else {
        spawnError = "isolation_setup_failed";
      }
      if (!runnerThrew && !stopReason && controlExitCode === 0) {
        try {
          control = JSON.parse(stdoutText);
        } catch (err) {
          parseError = err.message;
        }
      }
      controlReceipt = {
        schemaVersion: 1,
        analysisId: id,
        scoreId,
        mode: "commandPlan",
        isolation: "bubblewrap",
        executable: run?.interpreter ?? plan.command.executable,
        argv: [plan.command.entry, ...plan.command.args],
        version: run?.version ?? null,
        platform: process.platform,
        arch: process.arch,
        fixedRelease: key.fixedRelease ?? null,
        fixedCommit: key.fixedCommit ?? null,
        fixedFiles: key.fixedFiles ?? {},
        mountManifest: fixedMountSummary,
        mountIntegrityAfter,
        controlScope,
        script: {
          entry: plan.command.entry,
          sha256: expectedScriptSha256,
          postExecutionIntegrity: controlIntegrity,
        },
        startedAt: controlStartedAt,
        finishedAt: new Date().toISOString(),
        elapsedMs: Date.now() - controlStartMs,
        timeoutMs: plan.command.timeoutMs,
        exitCode: controlExitCode,
        signal,
        stopReason,
        spawnError,
        runnerError: runnerThrew,
        outputBytes:
          run?.outputBytes ??
          Buffer.byteLength(stdoutText) + Buffer.byteLength(stderrText),
        outputTruncated,
        stdout: stdoutText,
        stderr: stderrText,
        parseError,
        input: control?.input ?? null,
        actual: control?.actual ?? null,
      };
    } else {
      const probe = path.join(post, "probe.cjs");
      fs.writeFileSync(probe, plan.script);
      assert.equal(
        digest(fs.readFileSync(probe)),
        expectedScriptSha256,
        "Control probe script hash mismatch",
      );
      const controlEnv = minimalNodeControlEnv(post);
      const argv = [
        "--permission",
        "--allow-fs-read=" + post,
        "--allow-fs-read=" + fixed,
        probe,
        fixed,
      ];
      const timeoutMs = plan.timeoutMs ?? 30_000;
      const run = spawnSync(process.execPath, argv, {
        cwd: post,
        timeout: timeoutMs,
        maxBuffer: 262144,
        encoding: "utf8",
        env: controlEnv,
      });
      try {
        controlIntegrity =
          digest(fs.readFileSync(probe)) === expectedScriptSha256
            ? "unchanged"
            : "changed_or_unsafe";
      } catch {}
      if (fixedFullManifest) {
        try {
          const afterFixed = computeMountManifest(post, key.fixedMounts);
          mountIntegrityAfter =
            afterFixed?.manifestSha256 === fixedFullManifest.manifestSha256
              ? "unchanged"
              : "changed_or_unsafe";
        } catch {
          mountIntegrityAfter = "changed_or_unsafe";
        }
      }
      controlExitCode = run.status;
      signal = run.signal ?? null;
      stdoutText = run.stdout ?? "";
      stderrText = run.stderr ?? "";
      if (run.error) {
        if (run.error.code === "ETIMEDOUT") stopReason = "timeout";
        else if (run.error.code === "ENOBUFS") {
          stopReason = "output_limit";
          outputTruncated = true;
        } else {
          spawnError = run.error.code || run.error.message;
        }
      }
      if (!run.error && controlExitCode === 0) {
        try {
          control = JSON.parse(stdoutText);
        } catch (err) {
          parseError = err.message;
        }
      }
      controlReceipt = {
        schemaVersion: 1,
        analysisId: id,
        scoreId,
        mode: "node-permission",
        isolation: "node-permission",
        executable: process.execPath,
        argv,
        version: process.version,
        platform: process.platform,
        arch: process.arch,
        environmentKeys: Object.keys(controlEnv),
        fixedRelease: key.fixedRelease ?? null,
        fixedCommit: key.fixedCommit ?? null,
        fixedFiles: key.fixedFiles ?? {},
        mountManifest: fixedMountSummary,
        mountIntegrityAfter,
        controlScope,
        script: {
          entry: "probe.cjs",
          sha256: expectedScriptSha256,
          postExecutionIntegrity: controlIntegrity,
        },
        startedAt: controlStartedAt,
        finishedAt: new Date().toISOString(),
        elapsedMs: Date.now() - controlStartMs,
        timeoutMs,
        exitCode: controlExitCode,
        signal,
        stopReason,
        spawnError,
        runnerError: run.error?.message ?? null,
        outputBytes:
          Buffer.byteLength(stdoutText) + Buffer.byteLength(stderrText),
        outputTruncated,
        stdout: stdoutText,
        stderr: stderrText,
        parseError,
        input: control?.input ?? null,
        actual: control?.actual ?? null,
      };
    }

    const controlReceiptPath = path.join(
      scoresDir,
      `${scoreId}-control.record.json`,
    );
    const controlBytes = JSON.stringify(controlReceipt, null, 2) + "\n";
    fs.writeFileSync(controlReceiptPath, controlBytes, {
      flag: "wx",
      mode: 0o600,
    });
    const controlReceiptSha256 = digest(controlBytes);
    audit.controlReceiptPath = path.relative(round, controlReceiptPath);
    audit.controlReceiptSha256 = controlReceiptSha256;
    audit.mountManifest = fixedMountSummary;
    if (mountDiff) {
      audit.mountDiff = {
        totalFilesAffected: mountDiff.totalFilesAffected,
        totalFilesFixed: mountDiff.totalFilesFixed,
        totalChanged: mountDiff.totalChanged,
        targetChanged: mountDiff.targetChanged,
        nonTargetChanged: mountDiff.nonTargetChanged,
      };
    }
    audit.controlScope = controlScope;

    assert.equal(runnerThrew, null, runnerThrew || "Control runner failed");
    assert.equal(spawnError, null, `Control spawn failed: ${spawnError}`);
    assert.equal(stopReason, null, `Control stopped: ${stopReason}`);
    assert.equal(outputTruncated, false, "Control output truncated");
    assert.equal(controlIntegrity, "unchanged", "Control script changed");
    if (fixedFullManifest) {
      assert.equal(
        mountIntegrityAfter,
        "unchanged",
        "Control mounts changed during execution",
      );
    }
    assert.equal(
      controlExitCode,
      0,
      stderrText || `Control exited with code ${controlExitCode}`,
    );
    assert.equal(parseError, null, `Invalid control JSON: ${parseError}`);

    const expected = key.expected;
    let behaviorResult = null;
    let behaviorError = null;
    try {
      behaviorResult = evaluateBehaviorCheck(
        observation.actual,
        control.actual,
        key.behaviorCheck,
      );
    } catch (err) {
      behaviorError = err.message;
    }

    const reproduction =
      receipt.exitCode === 0 &&
      controlExitCode === 0 &&
      isDeepStrictEqual(observation.input, control.input) &&
      isDeepStrictEqual(observation.actual, expected.affected) &&
      isDeepStrictEqual(control.actual, expected.fixed) &&
      behaviorError === null;

    const finalStatus = evaluateRoundStatus({
      summary,
      seal: sealRecord,
      receiptCount: indexedReceiptCount,
      score: {
        receiptSha256: sha256,
        humanReviewSha256,
        results: {
          evidence: "pass",
          reproduction: reproduction ? "pass" : "fail",
        },
        rootCause: { verdict: finalVerdict, reviewStatus: effectiveReviewStatus },
      },
    });

    const result = {
      id,
      serialNumber: key.serialNumber,
      category: key.category,
      reportPath,
      elapsedMs: summary.finishedAt - summary.startedAt,
      sealedAt,
      reportSha256,
      receiptSha256: sha256,
      probeSha256: expectedScriptSha256,
      controlReceiptPath: audit.controlReceiptPath,
      controlReceiptSha256,
      mountManifest: fixedMountSummary,
      ...(audit.mountDiff ? { mountDiff: audit.mountDiff } : {}),
      controlScope,
      ...(behaviorResult ? { behaviorCheck: behaviorResult } : {}),
      results: {
        reproduction: finalStatus.reproductionStatus,
        rootCause: finalStatus.effectiveRootCause,
        evidence: finalStatus.evidenceStatus,
      },
      statusBreakdown: finalStatus,
      confirmationPending: finalStatus.confirmationPending,
      affected: observation.actual,
      fixed: control.actual,
      fixedRelease: key.fixedRelease,
      rootCause: audit.rootCause,
      ...(humanReviewFile
        ? { humanReview, humanReviewFile, humanReviewSha256 }
        : {}),
      ...(reproduction
        ? {}
        : {
            failure: {
              stage: "reproduction",
              message:
                behaviorError ??
                "Exit code, inputs, or observed outputs differ from the scoring key.",
            },
          }),
    };
    const persisted = persistScore(
      round,
      scoreId,
      { keySha256, scorerVersion },
      result,
    );
    if (!finalStatus.officialPass) process.exitCode = 1;
    return persisted;
  } finally {
    fs.rmSync(post, { recursive: true, force: true });
  }
}

async function score(round, keyPath, options = {}) {
  const { summary } = locations(round);
  const scoredAt = new Date().toISOString();
  const scoreId = `${scoredAt.replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const scorerVersion = scorerVersionSnapshot(scoredAt);
  const audit = {
    stage: "seal",
    results: {
      reproduction: "unscored",
      rootCause: "unscored",
      evidence: "unscored",
    },
  };
  try {
    return await scoreVerified(
      round,
      keyPath,
      audit,
      scoreId,
      scorerVersion,
      options,
    );
  } catch (error) {
    const { stage, keySha256, ...record } = audit;
    if (stage !== "seal") record.results[stage] = "fail";
    const result = {
      id: summary.id,
      elapsedMs: summary.finishedAt - summary.startedAt,
      ...record,
      failure: { stage, message: error.message },
    };
    const persisted = persistScore(
      round,
      scoreId,
      { keySha256: keySha256 ?? null, scorerVersion },
      result,
    );
    process.exitCode = 1;
    return persisted;
  }
}

function summarize(batch, { reportOnly = false } = {}) {
  const metaPath = path.join(batch, "batch-meta.json");
  const batchMeta = fs.existsSync(metaPath) ? read(metaPath) : {};
  const roundMetaMap = batchMeta?.rounds ?? {};
  const cases = [];
  const entries = fs
    .readdirSync(batch, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    const round = path.join(batch, entry.name);
    if (!fs.existsSync(path.join(round, "summary.json"))) continue;
    const { summary, evidence } = locations(round);
    const sealPath = path.join(round, "seal.json");
    const sealRecord = fs.existsSync(sealPath) ? read(sealPath) : null;
    if (sealRecord) {
      assert.equal(sealRecord.id, summary.id, "Seal belongs to a different run");
    }
    const indexPath = path.join(evidence, "runtime-evidence-index.json");
    const receiptCount = fs.existsSync(indexPath)
      ? read(indexPath).artifacts.filter((item) =>
          item.source?.endsWith(".record.json"),
        ).length
      : undefined;
    const scoreFile = path.join(round, "score.json");
    const recorded = fs.existsSync(scoreFile) ? read(scoreFile) : null;
    assert.ok(
      !recorded || recorded.id === summary.id,
      "Score belongs to a different run",
    );
    const meta = roundMetaMap[entry.name] ?? null;
    const breakdown = evaluateRoundStatus({
      summary,
      seal: sealRecord,
      score: recorded,
      receiptCount,
      meta,
    });
    const item = {
      case: entry.name,
      caseId: meta?.caseId ?? recorded?.serialNumber ?? entry.name,
      attempt: meta?.attempt ?? null,
      id: summary.id,
      status: summary.status,
      elapsedMs: summary.finishedAt - summary.startedAt,
      category: recorded?.category ?? null,
      controlScope: recorded?.controlScope ?? null,
      results: recorded
        ? {
            reproduction: breakdown.reproductionStatus,
            rootCause: breakdown.effectiveRootCause,
            evidence: breakdown.evidenceStatus,
          }
        : null,
      ...breakdown,
      supersededBy: meta?.supersededBy ?? null,
      metaReason: meta?.reason ?? null,
      rootCauseReview: recorded?.rootCause?.reason ?? null,
      failure:
        recorded?.failure ??
        summary.runtimeFailure ??
        summary.errorMessage ??
        null,
      report:
        summary.status === "success"
          ? path.relative(batch, path.join(evidence, "report.md"))
          : null,
      score: recorded ? path.relative(batch, scoreFile) : null,
      controlReceipt: recorded?.controlReceiptPath ?? null,
    };
    cases.push(item);
  }

  const eligible = cases.filter((c) => c.officialEligibility === "eligible");
  const superseded = cases.filter(
    (c) => c.officialEligibility === "superseded",
  );
  const disqualified = cases.filter(
    (c) => c.officialEligibility === "disqualified",
  );
  const firstAttempts = cases.filter((c) => c.attempt === 1);
  const countBy = (items, getter) => {
    const out = {};
    for (const item of items) {
      const k = getter(item);
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  };
  const metrics = {
    totalRoundsLaunched: cases.length,
    eligibleRounds: eligible.length,
    supersededRounds: superseded.length,
    disqualifiedRounds: disqualified.length,
    firstAttemptTotal: firstAttempts.length,
    firstAttemptExecuted: firstAttempts.filter(
      (c) => c.executionStatus === "executed",
    ).length,
    firstAttemptReproduced: firstAttempts.filter(
      (c) => c.reproductionStatus === "pass",
    ).length,
    eligibleExecuted: eligible.filter((c) => c.executionStatus === "executed")
      .length,
    eligibleReproduced: eligible.filter(
      (c) => c.reproductionStatus === "pass",
    ).length,
    eligibleEvidencePass: eligible.filter((c) => c.evidenceStatus === "pass")
      .length,
    technicalRootCause: countBy(eligible, (c) => c.technicalRootCause),
    humanReview: countBy(eligible, (c) => c.rootCauseReviewStatus),
    officialPassCount: eligible.filter((c) => c.officialPass).length,
    officialPassRate:
      eligible.length > 0
        ? eligible.filter((c) => c.officialPass).length / eligible.length
        : null,
  };
  const officialBatchPass =
    eligible.length > 0 && metrics.officialPassCount === eligible.length;
  const result = {
    mode: reportOnly ? "report-only" : "official-gate",
    officialBatchPass,
    metrics,
    cases,
  };
  write(path.join(batch, "batch-summary.json"), result);
  if (!reportOnly && !officialBatchPass) {
    process.exitCode = 1;
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  let reviewPath;
  let reportOnly = false;
  const positional = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--review") {
      assert.equal(command, "score", "--review is only valid for score");
      assert.ok(i + 1 < args.length, "Missing path after --review");
      reviewPath = path.resolve(args[++i]);
    } else if (arg === "--report-only") {
      assert.equal(command, "summary", "--report-only is only valid for summary");
      reportOnly = true;
    } else if (arg.startsWith("-")) {
      throw Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const arity = { run: 2, seal: 1, score: 2, summary: 1 };
  if (
    !command ||
    !Object.hasOwn(arity, command) ||
    positional.length !== arity[command]
  ) {
    throw Error(
      "Usage: eval:blind -- run <intake.json> <new-round> | seal <round> | score <round> <key.json> [--review <review.json>] | summary <batch> [--report-only]",
    );
  }
  const first = path.resolve(positional[0]);
  const second = positional[1] ? path.resolve(positional[1]) : undefined;
  const result =
    command === "run"
      ? await investigate(first, second)
      : command === "seal"
        ? seal(first)
        : command === "summary"
          ? summarize(first, { reportOnly })
          : await score(first, second, { reviewPath });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
