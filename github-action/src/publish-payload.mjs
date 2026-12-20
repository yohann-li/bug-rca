import { createHash } from 'node:crypto';
import {
  lstat,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

const MAX_PAYLOAD_BYTES = 262_144;
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SHA1_RE = /^[a-f0-9]{40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

function canonicalBody(data) {
  return {
    version: 1,
    repo: data.repo,
    issueNumber: data.issueNumber,
    commentId: data.commentId,
    baseSha: data.baseSha,
    runId: data.runId,
    runAttempt: data.runAttempt,
    analysisId: data.analysisId,
    status: data.status,
    stopReason: data.stopReason ?? '',
    comment: data.comment,
  };
}

function validateFields(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Invalid publish payload.');
  }
  if (data.version !== 1) {
    throw new Error('Unsupported publish payload version.');
  }
  if (
    typeof data.repo !== 'string' ||
    !data.repo ||
    !Number.isSafeInteger(data.issueNumber) ||
    data.issueNumber < 1 ||
    !Number.isSafeInteger(data.commentId) ||
    data.commentId < 1 ||
    typeof data.baseSha !== 'string' ||
    !SHA1_RE.test(data.baseSha) ||
    typeof data.runId !== 'string' ||
    !data.runId ||
    typeof data.runAttempt !== 'string' ||
    !data.runAttempt ||
    typeof data.analysisId !== 'string' ||
    !UUID_RE.test(data.analysisId) ||
    typeof data.status !== 'string' ||
    !data.status ||
    typeof (data.stopReason ?? '') !== 'string' ||
    typeof data.comment !== 'string' ||
    !data.comment
  ) {
    throw new Error('Invalid publish payload fields.');
  }
}

export function payloadDigest(data) {
  return createHash('sha256')
    .update(JSON.stringify(canonicalBody(data)))
    .digest('hex');
}

export async function writePublishPayload(runnerTemp, data) {
  if (typeof runnerTemp !== 'string' || !runnerTemp) {
    throw new Error('RUNNER_TEMP is required to write publish payload.');
  }
  const body = canonicalBody(data);
  validateFields(body);
  const base = await realpath(runnerTemp);
  const dir = await mkdtemp(path.join(base, 'bug-rca-payload-'));
  const filePath = path.join(dir, 'publish-payload.json');
  const envelope = {
    ...body,
    payloadSha256: payloadDigest(body),
  };
  await writeFile(filePath, JSON.stringify(envelope, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  return filePath;
}

export async function readPublishPayload(filePath, runnerTemp, expectedBinding) {
  if (typeof runnerTemp !== 'string' || !runnerTemp) {
    throw new Error('RUNNER_TEMP is required to verify publish payload.');
  }
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) {
    throw new Error('publish-payload must be a valid path inside RUNNER_TEMP.');
  }
  const base = await realpath(runnerTemp);
  const target = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(base, filePath);
  const preliminaryRel = path.relative(base, target);
  if (
    !preliminaryRel ||
    preliminaryRel === '..' ||
    preliminaryRel.startsWith('..' + path.sep) ||
    path.isAbsolute(preliminaryRel)
  ) {
    throw new Error('publish-payload must stay inside RUNNER_TEMP.');
  }
  const stat = await lstat(target).catch(() => null);
  if (
    !stat ||
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size > MAX_PAYLOAD_BYTES
  ) {
    throw new Error(
      'publish-payload must be a regular non-symlink file inside RUNNER_TEMP.',
    );
  }
  const realTarget = await realpath(target);
  const realRel = path.relative(base, realTarget);
  if (
    !realRel ||
    realRel === '..' ||
    realRel.startsWith('..' + path.sep) ||
    path.isAbsolute(realRel)
  ) {
    throw new Error('publish-payload must resolve inside RUNNER_TEMP.');
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(realTarget, 'utf8'));
  } catch {
    throw new Error('publish-payload must contain valid JSON.');
  }
  validateFields(parsed);
  if (
    typeof parsed.payloadSha256 !== 'string' ||
    !SHA256_RE.test(parsed.payloadSha256) ||
    parsed.payloadSha256 !== payloadDigest(parsed)
  ) {
    throw new Error('publish-payload digest verification failed.');
  }
  for (const key of [
    'repo',
    'issueNumber',
    'commentId',
    'baseSha',
    'runId',
    'runAttempt',
  ]) {
    if (parsed[key] !== expectedBinding[key]) {
      throw new Error(
        `publish-payload is not bound to this Issue run (${key} mismatch).`,
      );
    }
  }
  return parsed;
}
