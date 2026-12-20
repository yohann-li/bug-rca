const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");

const DEFAULT_IGNORED_BEHAVIOR_FIELDS = [
  "compiler",
  "version",
  "pandas",
  "goVersion",
  "runtimeVersion",
];

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hashFileStream(filePath) {
  const hash = createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(65536);
    let readBytes = 0;
    while ((readBytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, readBytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function digestBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function computeMountManifest(targetDir, mounts) {
  const names = Object.keys(mounts ?? {}).sort(compareCodePoints);
  if (!names.length) return null;
  const files = [];
  const walk = (dir) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => compareCodePoints(a.name, b.name));
    for (const item of entries) {
      assert.ok(
        item.name !== ".git" && !item.isSymbolicLink(),
        "Mounts require regular directories and files without symlinks",
      );
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(full);
      } else {
        assert.ok(
          item.isFile(),
          "Mounts require regular directories and files",
        );
        const info = fs.lstatSync(full);
        assert.ok(
          info.isFile() && !info.isSymbolicLink(),
          "Mounts require regular directories and files",
        );
        const rel = path.relative(targetDir, full).split(path.sep).join("/");
        files.push({
          path: rel,
          bytes: info.size,
          sha256: hashFileStream(full),
        });
      }
    }
  };
  for (const name of names) {
    assert.match(name, /^\.?[A-Za-z0-9][A-Za-z0-9_.-]*$/);
    assert.ok(name !== ".git" && name !== "." && name !== "..");
    const rootMount = path.join(targetDir, name);
    const info = fs.lstatSync(rootMount);
    assert.ok(
      info.isDirectory() && !info.isSymbolicLink(),
      "Mount root must be an ordinary directory",
    );
    walk(rootMount);
  }
  files.sort((a, b) => compareCodePoints(a.path, b.path));
  const manifestSha256 = digestBytes(
    JSON.stringify({
      algorithm: "sha256-v1",
      mounts: names,
      files,
    }),
  );
  return {
    algorithm: "sha256-v1",
    mounts: names,
    fileCount: files.length,
    manifestSha256,
    files,
  };
}

function matchesTargetPattern(filePath, patterns) {
  if (!Array.isArray(patterns) || !patterns.length) return false;
  return patterns.some((pattern) =>
    typeof pattern === "string" && pattern.length > 0
      ? filePath.includes(pattern)
      : false,
  );
}

function diffMountManifests(affectedManifest, fixedManifest, targetPatterns = []) {
  const affectedFiles = affectedManifest?.files ?? [];
  const fixedFiles = fixedManifest?.files ?? [];
  const left = new Map(affectedFiles.map((f) => [f.path, f.sha256]));
  const right = new Map(fixedFiles.map((f) => [f.path, f.sha256]));
  const allPaths = [...new Set([...left.keys(), ...right.keys()])].sort(
    compareCodePoints,
  );
  const added = [];
  const removed = [];
  const modified = [];
  let unchanged = 0;
  let targetChanged = 0;
  let nonTargetChanged = 0;

  for (const p of allPaths) {
    const a = left.get(p);
    const b = right.get(p);
    if (a === undefined) {
      added.push(p);
    } else if (b === undefined) {
      removed.push(p);
    } else if (a !== b) {
      modified.push(p);
    } else {
      unchanged += 1;
      continue;
    }
    if (matchesTargetPattern(p, targetPatterns)) targetChanged += 1;
    else nonTargetChanged += 1;
  }

  return {
    algorithm: "sha256-v1",
    totalFilesAffected: affectedFiles.length,
    totalFilesFixed: fixedFiles.length,
    added,
    removed,
    modified,
    unchanged,
    totalChanged: added.length + removed.length + modified.length,
    targetChanged,
    nonTargetChanged,
  };
}

function resolveControlScope(explicitScope, mountDiff) {
  if (explicitScope !== undefined) {
    assert.ok(
      ["single_patch", "module_isolated", "release_upgrade"].includes(
        explicitScope,
      ),
      "Invalid key.controlScope",
    );
    return explicitScope;
  }
  if (!mountDiff || mountDiff.totalChanged === 0) return "release_upgrade";
  if (mountDiff.nonTargetChanged > 0 && mountDiff.targetChanged > 0)
    return "release_upgrade";
  if (mountDiff.targetChanged > 0 && mountDiff.nonTargetChanged === 0)
    return "module_isolated";
  return "release_upgrade";
}

function getFieldPath(value, fieldPath) {
  assert.ok(
    typeof fieldPath === "string" &&
      fieldPath.length > 0 &&
      !/^(__proto__|constructor|prototype)$/.test(fieldPath),
    "Invalid assertion field path",
  );
  const parts = fieldPath.split(".");
  let current = value;
  for (const part of parts) {
    assert.ok(
      part && !["__proto__", "constructor", "prototype"].includes(part),
      "Unsafe assertion field path segment",
    );
    if (current == null || typeof current !== "object") return undefined;
    current = Object.hasOwn(current, part) ? current[part] : undefined;
  }
  return current;
}

function stripIgnoredFields(value, ignoreSet) {
  if (Array.isArray(value))
    return value.map((item) => stripIgnoredFields(item, ignoreSet));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => !ignoreSet.has(k))
        .map(([k, v]) => [k, stripIgnoredFields(v, ignoreSet)]),
    );
  }
  return value;
}

function evaluateBehaviorCheck(affectedActual, fixedActual, behaviorCheck) {
  const ignoreSet = new Set(
    Array.isArray(behaviorCheck?.ignoreFields)
      ? behaviorCheck.ignoreFields
      : DEFAULT_IGNORED_BEHAVIOR_FIELDS,
  );
  const cleanAffected = stripIgnoredFields(affectedActual, ignoreSet);
  const cleanFixed = stripIgnoredFields(fixedActual, ignoreSet);
  const businessDiffers = !isDeepStrictEqual(cleanAffected, cleanFixed);
  assert.ok(
    businessDiffers,
    "Business observation did not change beyond ignored version/environment fields",
  );

  const assertions = behaviorCheck?.assertions ?? [];
  assert.ok(Array.isArray(assertions), "behaviorCheck.assertions must be an array");
  const checked = [];
  for (const rule of assertions) {
    assert.ok(
      rule && typeof rule === "object" && !Array.isArray(rule),
      "Invalid behaviorCheck assertion entry",
    );
    const left = getFieldPath(affectedActual, rule.field);
    const right = getFieldPath(fixedActual, rule.field);
    if (Object.hasOwn(rule, "affectedEquals")) {
      assert.ok(
        isDeepStrictEqual(left, rule.affectedEquals),
        `Behavior assertion failed for ${rule.field} affectedEquals`,
      );
    }
    if (Object.hasOwn(rule, "fixedEquals")) {
      assert.ok(
        isDeepStrictEqual(right, rule.fixedEquals),
        `Behavior assertion failed for ${rule.field} fixedEquals`,
      );
    }
    if (Object.hasOwn(rule, "affectedNotEquals")) {
      assert.ok(
        !isDeepStrictEqual(left, rule.affectedNotEquals),
        `Behavior assertion failed for ${rule.field} affectedNotEquals`,
      );
    }
    if (Object.hasOwn(rule, "fixedNotEquals")) {
      assert.ok(
        !isDeepStrictEqual(right, rule.fixedNotEquals),
        `Behavior assertion failed for ${rule.field} fixedNotEquals`,
      );
    }
    if (Object.hasOwn(rule, "affectedMatches")) {
      assert.equal(typeof rule.affectedMatches, "string");
      assert.match(String(left ?? ""), new RegExp(rule.affectedMatches));
    }
    if (Object.hasOwn(rule, "fixedMatches")) {
      assert.equal(typeof rule.fixedMatches, "string");
      assert.match(String(right ?? ""), new RegExp(rule.fixedMatches));
    }
    checked.push(rule.field);
  }
  return {
    businessDiffers,
    ignoredFields: [...ignoreSet].sort(compareCodePoints),
    checkedAssertions: checked,
  };
}

function validateHumanReview(
  review,
  { summaryId, reportSha256, keySha256, patch },
) {
  assert.ok(
    review && typeof review === "object" && !Array.isArray(review),
    "Human review must be a JSON object",
  );
  const reviewer = typeof review.reviewer === "string" ? review.reviewer.trim() : "";
  assert.ok(
    reviewer.length >= 2 &&
      !/^(?:agent|ai|llm|bot|auto|assistant|pending|unknown|n\/a|none)$/i.test(
        reviewer,
      ),
    "Human review requires a concrete non-agent reviewer identifier",
  );
  assert.ok(
    typeof review.reviewedAt === "string" &&
      /^\d{4}-\d{2}-\d{2}T/.test(review.reviewedAt) &&
      !Number.isNaN(Date.parse(review.reviewedAt)),
    "Human review requires a valid ISO-8601 reviewedAt timestamp",
  );
  assert.equal(
    review.analysisId,
    summaryId,
    "Human review analysisId does not match this round",
  );
  assert.equal(
    review.reportSha256,
    reportSha256,
    "Human review is bound to a different reportSha256",
  );
  assert.equal(
    review.keySha256,
    keySha256,
    "Human review is bound to a different keySha256",
  );
  assert.ok(
    ["confirmed", "rejected"].includes(review.decision),
    "Human review decision must be confirmed or rejected",
  );
  assert.ok(
    ["pass", "partial", "fail"].includes(review.verdict),
    "Human review verdict must be pass, partial, or fail",
  );
  assert.ok(
    typeof review.reason === "string" && review.reason.trim().length > 0,
    "Human review requires a non-empty reason",
  );
  assert.equal(new URL(review.patch).protocol, "https:");
  assert.equal(
    review.patch,
    patch,
    "Human review patch URL must match key.rootCause.patch",
  );
  return {
    reviewer,
    reviewedAt: review.reviewedAt,
    analysisId: review.analysisId,
    reportSha256: review.reportSha256,
    keySha256: review.keySha256,
    decision: review.decision,
    verdict: review.verdict,
    reason: review.reason.trim(),
    patch: review.patch,
    trustBoundary: "local-unauthenticated-record",
  };
}

function evaluateRoundStatus({ summary, seal, score, receiptCount, meta }) {
  const investigationStatus = summary?.status ?? "missing";
  const resolvedReceiptCount = Number.isSafeInteger(receiptCount)
    ? receiptCount
    : score?.receiptSha256
      ? 1
      : 0;
  const executionStatus =
    investigationStatus !== "success"
      ? "not_completed"
      : resolvedReceiptCount === 0
        ? "zero_receipts"
        : resolvedReceiptCount === 1
          ? "executed"
          : "multiple_receipts";

  const reproductionStatus = score?.results?.reproduction ?? "unscored";
  const evidenceStatus = score?.results?.evidence ?? "unscored";
  const symptomStatus =
    reproductionStatus === "pass"
      ? "reproduced"
      : executionStatus === "zero_receipts"
        ? "not_executed"
        : score && score.failure?.stage !== "evidence"
          ? "observed_or_mismatch"
          : "unverified";

  const verdict = score?.rootCause?.verdict;
  const legacyResult = score?.results?.rootCause;
  const technicalRootCause = ["pass", "partial", "fail"].includes(verdict)
    ? verdict
    : ["pass", "partial", "fail"].includes(legacyResult)
      ? legacyResult
      : "unscored";

  // Conservative rule: never infer confirmed from legacy pass or missing boolean flags.
  const structuredReviewStatus = score?.rootCause?.reviewStatus;
  let rootCauseReviewStatus = "unreviewed";
  if (score) {
    if (structuredReviewStatus === "confirmed") {
      rootCauseReviewStatus = score.humanReviewSha256
        ? "confirmed"
        : "pending_human";
    } else if (structuredReviewStatus === "rejected") {
      rootCauseReviewStatus = "rejected";
    } else {
      rootCauseReviewStatus = "pending_human";
    }
  }

  const effectiveRootCause = !score
    ? "unscored"
    : rootCauseReviewStatus === "confirmed"
      ? technicalRootCause
      : rootCauseReviewStatus === "rejected"
        ? "fail"
        : "pending_human";

  const officialEligibility = meta?.eligibility ?? "eligible";
  assert.ok(
    ["eligible", "superseded", "disqualified"].includes(officialEligibility),
    `Invalid round eligibility: ${officialEligibility}`,
  );

  const officialPass = Boolean(
    seal &&
      officialEligibility === "eligible" &&
      investigationStatus === "success" &&
      executionStatus === "executed" &&
      evidenceStatus === "pass" &&
      reproductionStatus === "pass" &&
      rootCauseReviewStatus === "confirmed" &&
      technicalRootCause === "pass",
  );

  return {
    investigationStatus,
    executionStatus,
    receiptCount: resolvedReceiptCount,
    symptomStatus,
    reproductionStatus,
    evidenceStatus,
    technicalRootCause,
    rootCauseReviewStatus,
    effectiveRootCause,
    confirmationPending: rootCauseReviewStatus === "pending_human",
    officialEligibility,
    officialPass,
  };
}

module.exports = {
  compareCodePoints,
  hashFileStream,
  digestBytes,
  computeMountManifest,
  diffMountManifests,
  resolveControlScope,
  evaluateBehaviorCheck,
  validateHumanReview,
  evaluateRoundStatus,
};
