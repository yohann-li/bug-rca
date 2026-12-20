import { mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGitHubApi } from './github-api.mjs';
import {
  authorizeComment,
  buildAnalysis,
  parseGitHubEvent,
  validateActionInputs,
} from './github-event.mjs';
import { formatComment, redact } from './comment-formatter.mjs';
import { issueFinding, verifyWorkflowIntervention } from './issue-finding.mjs';
import { readPublishPayload, writePublishPayload } from './publish-payload.mjs';

export async function runAction(runtime) {
  const { core, env } = runtime;
  const secrets = [
    core.getInput('github-token'),
    env.GITHUB_TOKEN,
    core.getInput('copilot_token'),
  ].filter(Boolean);
  for (const secret of new Set(secrets)) core.setSecret(secret);
  try {
    return await main(runtime, secrets);
  } catch (error) {
    const failure = new Error(
      'Bug RCA failed. ' + redact(error.message, secrets),
    );
    if (['scope', 'identity'].includes(error.code)) failure.code = error.code;
    core.setFailed(failure);
  }
}

export function loadCore() {
  return import('../../packages/core/dist/index.js');
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function writeOutputs(core, values, comment) {
  for (const [name, value] of Object.entries(values)) {
    if (/[\r\n]/.test(String(value)))
      throw new Error(`Invalid multiline output: ${name}.`);
    core.setOutput(name, value);
  }
  if (comment) await core.summary.addRaw(comment, true).write();
}

async function reportStartupFailure(actions, archive, runId) {
  const directory = path.join(archive, 'logs', 'bug-rca', runId);
  const traces = await readdir(directory).catch(() => []);
  for (const id of traces.filter((value) => /^[a-f0-9]{32}$/.test(value))) {
    const journal = await readFile(
      path.join(directory, id, 'trace.jsonl'),
      'utf8',
    ).catch(() => '');
    for (const line of journal.split('\n').filter(Boolean)) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        event.event === 'sandbox.start.failed' &&
        /^[a-z.]+(?:-[a-z]+)*$/i.test(event.operation) &&
        /^[a-z_]+(?:-[a-z]+)*$/i.test(event.kind)
      ) {
        actions.info(
          `Bug RCA sandbox startup · ${event.operation} · ${event.kind}`,
        );
      }
    }
  }
}

async function main(
  { env, core: actions, github, context, analyzer },
  secrets,
) {
  const inputs = validateActionInputs(actions);
  const { mode, publishPayload } = inputs;
  const event = parseGitHubEvent(context);
  async function skip(reason) {
    await writeOutputs(actions, {
      skipped: true,
      status: 'skipped',
    });
    actions.info('Bug RCA skipped. ' + reason);
    return { skipped: true, reason };
  }
  if (event.skipped) return skip(event.reason);

  const api = createGitHubApi(github, event.repo, env.GITHUB_API_URL);

  if (mode === 'publish') {
    const payload = await readPublishPayload(
      publishPayload,
      env.RUNNER_TEMP || tmpdir(),
      {
        repo: event.repo,
        issueNumber: event.issueNumber,
        commentId: event.commentId,
        baseSha: env.GITHUB_SHA || '',
        runId: env.GITHUB_RUN_ID || '',
        runAttempt: env.GITHUB_RUN_ATTEMPT || '',
      },
    );
    await authorizeComment(event, env, api);
    if (!(await api.claimComment(event.commentId)))
      return skip('This comment has already been handled.');
    const comment = redact(payload.comment, secrets);
    const outputs = {
      'run-id': payload.analysisId,
      status: payload.status,
      'stop-reason': payload.stopReason ?? '',
      'report-path': '',
      'archive-dir': '',
      'replay-dir': '',
      'publish-payload-path': '',
      skipped: false,
    };
    await writeOutputs(actions, outputs, comment);
    await api.postComment(event.issueNumber, comment);
    return outputs;
  }

  await authorizeComment(event, env, api);
  const issue = event.issue?.title
    ? event.issue
    : await api.getIssue(event.issueNumber);
  if (issue.number !== event.issueNumber || issue.pull_request)
    throw new Error('The requested number must identify a repository issue.');
  const { config, analysisInput } = buildAnalysis(
    event,
    issue,
    env,
    actions,
    inputs,
  );
  const receiptPath = actions.getInput('reproduction_receipt');
  const core = analyzer ?? (await loadCore());
  const receiptCore =
    receiptPath && !core.readWorkflowReproduction ? await loadCore() : core;
  const workflowReproduction = receiptPath
    ? await receiptCore.readWorkflowReproduction(receiptPath, env.RUNNER_TEMP, {
        repo: event.repo,
        issue: event.issueNumber,
        commit: env.GITHUB_SHA,
        runId: env.GITHUB_RUN_ID,
        attempt: env.GITHUB_RUN_ATTEMPT,
      })
    : undefined;
  if (workflowReproduction) {
    verifyWorkflowIntervention(
      workflowReproduction,
      analysisInput.repository,
      env.GITHUB_WORKSPACE || '.',
    );
    analysisInput.workflowReproduction = workflowReproduction;
  }
  if (mode === 'full' && !(await api.claimComment(event.commentId)))
    return skip('This comment has already been handled.');
  const { createAnalyzer } = core;
  if (typeof createAnalyzer !== 'function')
    throw new Error('The core package must export createAnalyzer.');

  const archiveRoot = await mkdtemp(
    path.join(env.RUNNER_TEMP || tmpdir(), 'bug-rca-'),
  );
  let run;
  try {
    run = await createAnalyzer({ archiveRoot, config }).analyze(analysisInput);
  } catch {
    throw new Error(
      'The ACP investigation failed. Check the sandbox image and agent configuration.',
    );
  }
  await authorizeComment(event, env, api);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(run.id))
    throw new Error('The analyzer returned an invalid run ID.');
  const archive = path.join(archiveRoot, run.id);
  if (run.status === 'failed')
    await reportStartupFailure(actions, archive, run.id);
  const replay = path.join(archiveRoot, 'replay');
  const reportFile = path.join(archive, 'evidence', 'report.md');
  const [archiveReady, replayReady, reportReady] = await Promise.all(
    [archive, replay, reportFile].map(exists),
  );
  const comment = formatComment({
    repo: event.repo,
    env,
    run,
    finding: issueFinding(
      run.result?.evidenceReview,
      analysisInput.repository,
      env.GITHUB_WORKSPACE || '.',
      workflowReproduction,
      path.dirname(reportFile),
    ),
    secrets,
  });
  const publishPayloadPath =
    mode === 'investigate'
      ? await writePublishPayload(env.RUNNER_TEMP || tmpdir(), {
          repo: event.repo,
          issueNumber: event.issueNumber,
          commentId: event.commentId,
          baseSha: analysisInput.repository.baseSha,
          runId: env.GITHUB_RUN_ID || '',
          runAttempt: env.GITHUB_RUN_ATTEMPT || '',
          analysisId: run.id,
          status: run.status,
          stopReason: run.stopReason ?? '',
          comment,
        })
      : '';
  const outputs = {
    'run-id': run.id,
    status: run.status,
    'stop-reason': run.stopReason ?? '',
    'report-path': reportReady ? reportFile : '',
    'archive-dir': archiveReady ? archive : '',
    'replay-dir': replayReady ? replay : '',
    'publish-payload-path': publishPayloadPath,
    skipped: false,
  };
  await writeOutputs(actions, outputs, comment);
  if (mode === 'full') await api.postComment(event.issueNumber, comment);
  return outputs;
}
