import { execFileSync } from 'node:child_process';

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import path from 'node:path';

const checkId = /^check-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sourcePath = /^[\w.-]+(?:\/[\w.-]+)*$/;

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function shortText(value, limit) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= limit &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function facts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.length <= 8 &&
    entries.every(
      ([key, item]) =>
        /^[A-Za-z][\w-]{0,39}$/.test(key) &&
        (typeof item === 'boolean' ||
          Number.isFinite(item) ||
          shortText(item, 180)),
    )
  );
}

function nativeReproduction(reference, repository, directory) {
  const { artifactRef: ref, recordSha256 } = reference;
  if (!directory || !checkId.test(ref)) return;
  let record;
  try {
    const names = readdirSync(directory).filter(
      (name) =>
        /^evidence-\d+-check-[a-f0-9-]+\.record\.json$/.test(name) &&
        name.endsWith('-' + ref + '.record.json'),
    );
    if (names.length !== 1) return;
    const file = path.join(directory, names[0]);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024)
      return;
    const bytes = readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== recordSha256)
      return;
    record = JSON.parse(bytes);
  } catch {
    return;
  }
  if (
    record?.artifactRef !== ref ||
    !Number.isInteger(record.exitCode) ||
    record.testSelection ||
    record.signal !== null ||
    record.stopReason !== null ||
    record.spawnError !== null ||
    record.outputTruncated !== false ||
    record.script?.postExecutionIntegrity !== 'unchanged' ||
    !Array.isArray(record.sourceVersions) ||
    !record.sourceVersions.some(
      (source) =>
        source?.repoKey === repository.repoKey &&
        source.baseSha === repository.baseSha,
    )
  )
    return;
  const output = parse(record.stdout);
  if (
    !shortText(output?.input, 240) ||
    !facts(output.expected) ||
    !facts(output.actual) ||
    !Object.keys(output.expected).every((key) =>
      Object.hasOwn(output.actual, key),
    ) ||
    !Object.entries(output.expected).some(
      ([key, value]) => output.actual[key] !== value,
    )
  )
    return;
  return {
    origin: 'analysis',
    input: output.input,
    expected: output.expected,
    actual: output.actual,
    exitCode: record.exitCode,
  };
}

function pinnedFile(file, repository, workspace) {
  if (
    !shortText(file, 256) ||
    !sourcePath.test(file) ||
    file.split('/').some((part) => part === '.' || part === '..')
  )
    return;
  try {
    return execFileSync('git', ['show', repository.baseSha + ':' + file], {
      cwd: workspace,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return;
  }
}

export function verifyWorkflowIntervention(
  reproduction,
  repository,
  workspace,
) {
  const edit = reproduction?.intervention;
  if (!edit) return;
  const line = pinnedFile(edit.file, repository, workspace)
    ?.toString('utf8')
    .split(/\r?\n/)[edit.line - 1];
  if (!Number.isSafeInteger(edit.line) || !line?.trim() || line !== edit.before)
    throw Error(
      'The reproduction receipt intervention does not match its source line at the fixed commit.',
    );
}

export function issueFinding(
  review,
  repository,
  workspace,
  workflowReproduction,
  evidenceDirectory,
) {
  const items = review?.items ?? [];
  const workflowMismatch =
    workflowReproduction?.status === 'observed' &&
    Object.entries(workflowReproduction.expected).some(
      ([key, value]) => workflowReproduction.actual[key] !== value,
    );
  let reproduction = workflowMismatch
    ? { ...workflowReproduction, origin: 'workflow' }
    : undefined;
  const causes = [];
  const files = new Map();
  for (const item of items) {
    if (item.classification !== 'defect') continue;
    const sources = [];
    for (const ref of item.references) {
      if (ref.kind === 'receipt' && !reproduction)
        reproduction = nativeReproduction(ref, repository, evidenceDirectory);
      if (
        ref.kind !== 'source' ||
        ref.repoKey !== repository.repoKey ||
        ref.baseSha !== repository.baseSha
      )
        continue;
      if (!files.has(ref.file)) {
        const bytes = pinnedFile(ref.file, repository, workspace);
        files.set(
          ref.file,
          bytes && createHash('sha256').update(bytes).digest('hex'),
        );
      }
      if (ref.sha256 && files.get(ref.file) === ref.sha256)
        sources.push(ref.file);
    }
    if (!sources.length) continue;
    const status = item.causality.status;
    causes.push({
      text: status === 'compared' ? item.causality.cause : item.basis,
      status,
      sources: [...new Set(sources)],
      baseSha: repository.baseSha,
    });
  }
  const outcomes = {
    observed: 'No difference was observed.',
    preparation_failed: 'Project preparation failed.',
    not_executed: 'The reproduction did not run.',
    execution_failed: 'Execution produced no complete structured observation.',
  };
  const workflowOutcome =
    !workflowMismatch && workflowReproduction
      ? [outcomes[workflowReproduction.status], workflowReproduction.reason]
          .filter(Boolean)
          .join(' ')
      : undefined;
  return {
    reproduction,
    causes,
    workflowOutcome,
    classifications: items.map((item) => item.classification),
  };
}
