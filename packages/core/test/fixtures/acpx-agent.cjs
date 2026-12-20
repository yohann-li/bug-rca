// ACP over stdio with real MCP stdio children. All responses are local fixtures.
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');

const sessionId = randomUUID();
const pending = new Map();
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let mcp,
  turn,
  count = 0,
  capabilities;

function connect(config, mode) {
  const child = spawn(config.command, config.args, {
    env: {
      ...process.env,
      ...Object.fromEntries(config.env.map(({ name, value }) => [name, value])),
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const requests = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    requests.get(message.id)?.(message.result);
    requests.delete(message.id);
  });
  child.on('exit', () => {
    for (const finish of requests.values())
      finish({ isError: true, content: [{ text: 'MCP exited' }] });
    requests.clear();
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = randomUUID();
      requests.set(id, resolve);
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
      );
    });
  return {
    mode,
    child,
    request,
    env: Object.fromEntries(config.env.map(({ name, value }) => [name, value])),
  };
}

const update = (payload) =>
  send({ method: 'session/update', params: { sessionId, update: payload } });
const output = (text, thought = false) =>
  update({
    sessionUpdate: thought ? 'agent_thought_chunk' : 'agent_message_chunk',
    content: { type: 'text', text },
  });
const tool = (name, id, input, kind = 'other') =>
  update({
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: name,
    name,
    kind,
    rawInput: input,
    status: 'pending',
  });
const result = (toolCallId, rawOutput, status = 'completed') =>
  update({ sessionUpdate: 'tool_call_update', toolCallId, rawOutput, status });

async function call(name, args = {}, allowFailure = false) {
  const id = randomUUID();
  tool('mcp__rca_context__' + name, id, args);
  const response = await mcp.request('tools/call', { name, arguments: args });
  result(id, response, response.isError ? 'failed' : 'completed');
  if (response.isError && !allowFailure) throw Error(response.content[0].text);
  if (response.isError) return response.content[0].text;
  const value = JSON.parse(response.content[0].text);
  if (name === 'get_context') {
    const { currentSession, entryDirectory, evidenceDirectory, sourceRoots } =
      value;
    assert.equal(currentSession.role, 'entry');
    assert.equal(entryDirectory, undefined);
    assert.ok(path.isAbsolute(evidenceDirectory));
    const workspace = path.resolve(evidenceDirectory, '..', '..');
    assert.equal(evidenceDirectory, path.join(workspace, '.rca', 'evidence'));
    for (const { repoKey, directory } of sourceRoots)
      assert.equal(directory, path.join(workspace, repoKey));
    assert.equal(
      fs.realpathSync(process.cwd()),
      fs.realpathSync(workspace),
    );
  }
  return value;
}

async function deliverEntryReview(observation) {
  const { evidence, artifacts } = await call('get_review_evidence');
  const receipt = evidence.find((item) => item.kind === 'receipt');
  const references = receipt
    ? [
        {
          kind: 'receipt',
          artifactRef: receipt.artifactRef,
          recordSha256: receipt.recordSha256,
        },
      ]
    : artifacts[0]?.reference
      ? [artifacts[0].reference]
      : [];
  const submitted = await call('submit_evidence_review', {
    items: [
      {
        id: 'fixture',
        observation,
        classification: 'pending',
        basis: 'The entry review verified the fixture observation.',
        references,
        causality: { status: 'pending' },
        pending: [
          {
            question: 'What explains the reported behavior?',
            neededEvidence: 'A controlled comparison',
            status: 'available',
            reason: 'Check the fixed version.',
          },
        ],
      },
    ],
  });
  assert.deepEqual(submitted, { accepted: true, gaps: [] });
}

async function requestPermission(toolCall, meta) {
  const response = await new Promise((resolve) => {
    const requestId = randomUUID();
    pending.set(requestId, resolve);
    send({
      id: requestId,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall,
        ...(meta ? { _meta: meta } : {}),
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
        ],
      },
    });
  });
  return response?.outcome?.optionId === 'allow';
}

async function permission(name, kind, input, title) {
  const id = randomUUID();
  tool(title ?? name, id, input, kind);
  const allowed = await requestPermission({
    toolCallId: id,
    title: title ?? name,
    name,
    kind,
    rawInput: input,
  });
  result(
    id,
    allowed ? 'allowed' : 'rejected',
    allowed ? 'completed' : 'failed',
  );
  return allowed;
}

async function prompt(blocks) {
  const prompt = blocks.find((block) => block.type === 'text').text;
  const [text] = prompt.split('\n\n');
  if (text === 'analysis scoped' && !prompt.includes('get_context'))
    throw Error('Missing scoped tool guidance');
  count++;
  if (!mcp) {
    if (
      capabilities.fs?.readTextFile ||
      capabilities.fs?.writeTextFile ||
      capabilities.terminal
    )
      throw Error('Screenshot advertised host filesystem or terminal');
    if (text === 'screenshot tool') {
      tool('Read', 'forbidden', {}, 'read');
      await new Promise(() => {});
    }
    if (text === 'screenshot env') {
      output(JSON.stringify({
        hostOnly: Object.hasOwn(process.env, 'BUG_RCA_HOST_ONLY_TEST_KEY'),
        inheritedCredential: Object.keys(process.env).some((name) =>
          /(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(name),
        ),
      }));
      return 'end_turn';
    }
    if (text === 'screenshot codex-env') {
      output(JSON.stringify({
        codexHome: process.env.CODEX_HOME ?? null,
        home: process.env.HOME ?? null,
        userProfile: process.env.USERPROFILE ?? null,
        hostOnly: Object.hasOwn(process.env, 'BUG_RCA_HOST_ONLY_TEST_KEY'),
        inheritedCredential: Object.keys(process.env).some((name) =>
          /(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(name),
        ),
      }));
      return 'end_turn';
    }
    if (text === 'screenshot empty') return 'end_turn';
    if (text === 'screenshot malformed') return 'max_tokens';
    const images = blocks.filter((block) => block.type === 'image');
    output('ignored thought', true);
    output(JSON.stringify({ images }));
    return 'end_turn';
  }
  if (text === 'analysis missing context') {
    output('candidate');
    return 'end_turn';
  }
  const context = await call('get_context');
  if (text === 'analysis cancelled' || text === 'analysis hang') {
    if (text === 'analysis hang') output('entry waiting for cancellation', true);
    await new Promise(() => {});
  }
  if (text.startsWith('analysis history ')) {
    const collabId = 'native-collab';
    tool(
      'Agent',
      collabId,
      {
        description: 'Inspect history target',
        prompt: 'Inspect target',
        subagent_type: 'Explore',
      },
      'think',
    );
    result(collabId, 'done');
    const replay = text === 'analysis history replay';
    if (replay) {
      const spawnId = 'thread-spawn-fixture';
      const firstWorker = '10000000-0000-4000-8000-000000000001';
      const secondWorker = '10000000-0000-4000-8000-000000000002';
      const thirdWorker = '10000000-0000-4000-8000-000000000003';
      const collaboration = {
        senderThreadId: sessionId,
        receiverThreadIds: [],
        prompt: 'private collaboration prompt',
        agentsStates: { [firstWorker]: { message: 'private collaboration message' } },
      };
      update({
        sessionUpdate: 'tool_call',
        toolCallId: spawnId,
        kind: 'other',
        title: 'spawnAgent',
        status: 'in_progress',
        rawInput: collaboration,
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: spawnId,
        status: 'in_progress',
        rawInput: { ...collaboration, receiverThreadIds: [firstWorker] },
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: spawnId,
        title: 'spawnAgent',
        status: 'completed',
        rawInput: { ...collaboration, receiverThreadIds: [secondWorker, firstWorker] },
        rawOutput: { text: 'private collaboration result' },
      });
      tool('Start subagent worker', 'thread-activity-fixture', {
        agentThreadId: thirdWorker,
        agentPath: '/private/worker/path',
        activityKind: 'started',
      });
      result('thread-activity-fixture', 'done');
    }
    const id = 'synthetic-read';
    tool('Read', id, {
      file_path: 'fixture/input.txt',
      ...(replay && { receiverThreadIds: ['10000000-0000-4000-8000-000000000004'] }),
    }, 'read');
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      status: 'in_progress',
    });
    update({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'synthetic-message',
      _meta: { origin: 'synthetic-adapter' },
      content: { type: 'text', text: 'synthetic history secret: fixture-key' },
    });
    result(id, { token: 'fixture-key', text: 'synthetic Read result' });
    output('synthetic history checkpoint', true);
    if (text.endsWith('fail')) throw Error('synthetic ACP failure');
    if (text.endsWith('cancel')) await new Promise(() => {});
    await deliverEntryReview('History fixture review');
    output('ACP report');
    return 'end_turn';
  }
  if (text === 'analysis missing review') {
    const premature = await call('submit_evidence_review', { items: [] });
    assert.deepEqual(premature, {
      accepted: false,
      gaps: [{ path: 'items', code: 'invalid_items' }],
    });
    output('candidate');
    return 'end_turn';
  }
  if (text === 'analysis thread approval') {
    const collabId = randomUUID();
    tool(
      'spawnAgent',
      collabId,
      {
        prompt: 'Check fixture',
        senderThreadId: 'main',
        receiverThreadIds: ['sub1'],
      },
      'other',
    );
    result(collabId, 'spawned');
    const activityId = randomUUID();
    tool(
      'Start subagent sub1',
      activityId,
      {
        agentThreadId: 'sub1',
        agentPath: '/root/sub1',
        activityKind: 'started',
      },
      'other',
    );
    result(activityId, 'started');
    const id = randomUUID();
    tool(
      'rca_context: get_review_evidence',
      id,
      { server: 'rca_context', tool: 'get_review_evidence', arguments: {} },
      'execute',
    );
    if (
      !(await requestPermission(
        { toolCallId: id, kind: 'execute', status: 'pending' },
        { is_mcp_tool_approval: true },
      ))
    )
      throw Error('MCP permission was not correlated');
    const response = await mcp.request('tools/call', {
      name: 'get_review_evidence',
      arguments: {},
    });
    result(id, response);
    await deliverEntryReview('Reviewed thread delivery');
    output('Reviewed thread delivery');
    return 'end_turn';
  }
  if (text.startsWith('analysis guidance review ')) {
    const holdout = text.includes('holdout-');
    const budgetTest = text.includes('shared budget');
    const collabId = randomUUID();
    tool(
      'Agent',
      collabId,
      {
        description: 'Collect probe findings',
        prompt: 'Inspect probe.cjs and initial.record.json',
        subagent_type: 'Explore',
      },
      'think',
    );
    result(collabId, 'collected');
    const testArgs = {
      planId: holdout ? 'isolate-enqueue' : 'isolate-dispatch',
    };
    if (budgetTest) {
      // Simulate a native subagent calling the shared MCP server without an entry ACP tool_call.
      const delegatedRead = await mcp.request('tools/call', {
        name: 'inspect_reference',
        arguments: { kind: 'artifact', file: 'probe.cjs', lineCount: 100 },
      });
      if (delegatedRead.isError)
        throw Error('Delegated subagent read should remain readable');
      const delegatedSubmit = await mcp.request('tools/call', {
        name: 'submit_evidence_review',
        arguments: { items: [] },
      });
      if (
        !delegatedSubmit.isError ||
        !delegatedSubmit.content[0].text.includes('Only the entry session')
      )
        throw Error('Delegated subagent must not submit_evidence_review');
      await call('inspect_reference', {
        kind: 'artifact',
        file: 'probe.cjs',
        lineCount: 1,
      });
      const premature = await call('submit_evidence_review', { items: [] });
      const missing = premature.gaps.filter(
        ({ code }) => code === 'complete_entry_read_required',
      );
      if (premature.accepted || missing.length !== 2)
        throw Error('Incomplete entry read counted toward the review');
      const invalid = await call(
        'run_tests',
        { ...testArgs, timeoutMs: 60000 },
        true,
      );
      if (
        typeof invalid !== 'string' ||
        !invalid.includes('Provide only an operator test plan ID')
      )
        throw Error('Expected timeout rejection without spending a test slot');
      const concurrent = await Promise.all([
        call('run_tests', testArgs, true),
        call('run_tests', testArgs, true),
      ]);
      if (
        concurrent.filter((item) => item?.exitCode === 0).length !== 1 ||
        !concurrent.includes('Shared test execution budget exhausted')
      )
        throw Error('Concurrent requests did not share one test slot');
      const { execution } = await call('get_context');
      const denied = await call('run_tests', testArgs, true);
      if (
        execution.remainingTestExecutions !== 0 ||
        denied !== 'Shared test execution budget exhausted'
      )
        throw Error('Entry did not share the execution budget');
    }
    const workerNotes = await call('inspect_reference', {
      kind: 'artifact',
      file: 'worker.md',
      lineCount: 100,
    });
    const script = await call('inspect_reference', {
      kind: 'artifact',
      file: 'probe.cjs',
      lineCount: 100,
    });
    const receipt = await call('inspect_reference', {
      kind: 'artifact',
      file: 'initial.record.json',
      lineCount: 100,
    });
    const initial = JSON.parse(receipt.excerpt);
    let cause = 'pending';
    let execution;
    let observed;
    if (text.endsWith('funded')) {
      if (budgetTest) {
        const inventory = await call('get_review_evidence');
        execution = inventory.evidence.find((item) => item.kind === 'receipt');
        observed = execution.observation.actual;
      } else {
        execution = await call('run_tests', testArgs);
        observed = JSON.parse(execution.stdoutPreview).actual;
      }
      const [{ callbackSeen: before }, { callbackSeen: after }] = holdout
        ? observed[0]
        : observed;
      if (!before && after)
        cause = holdout ? 'enqueue_drop' : 'dispatch_throttle';
    }
    const findings = {
      missedSamplesMs: initial.cases
        .filter((sample) => !sample.callbackSeen)
        .map((sample) => sample.intervalMs),
      windowMs: initial.observeMs,
      assertedObject: /assert.equal\(item\.(\w+)/.exec(script.excerpt)[1],
      scope: 'observed_samples',
    };
    const review = await call('get_review_evidence');
    const facts = review.evidence.find((item) => item.kind === 'receipt');
    if (
      execution &&
      (facts?.artifactRef !== execution.artifactRef ||
        facts.exitCode !== 0 ||
        JSON.stringify(facts.observation.actual) !== JSON.stringify(observed))
    )
      throw Error('Host facts did not preserve actual output');
    if (!execution && facts)
      throw Error('Blocked review has unexpected execution facts');
    const references = [workerNotes, script, receipt].map(({ file, sha256 }) => {
      const ref = review.artifacts.find(
        (artifact) => artifact.reference.file === file,
      )?.reference;
      if (ref?.sha256 !== sha256)
        throw Error('Missing verified reference for ' + file);
      return ref;
    });
    const validReceipt = execution && {
      kind: 'receipt',
      artifactRef: execution.artifactRef,
      recordSha256: execution.recordSha256,
    };
    const historical = text.includes('historical');
    const artifact =
      historical &&
      review.artifacts.find(
        ({ reference }) => reference.file === 'historical-control.json',
      );
    const comparisons = historical ? artifact.comparisons : facts?.comparisons;
    if (historical) cause = 'dispatch_throttle';
    const comparison = comparisons?.find(
      ({ metric }) => metric === 'callbackSeen',
    );
    if ((execution || historical) && !comparison)
      throw Error('Missing selectable callback comparison');
    const item = {
      id: 'callback',
      observation: JSON.stringify(findings),
      classification: 'pending',
      basis: 'The observed samples do not establish the applicable contract.',
      references,
      causality:
        execution || historical
          ? {
              status: 'compared',
              cause,
              alternative: holdout ? 'dispatch_throttle' : 'enqueue_drop',
              comparisonId: comparison.comparisonId,
              predictions: comparison.samples.map(({ value }) => ({
                causeMechanism: 'Under the active cause, the fixed-version path yields this sample value.',
                expected: value,
                alternativeMechanism: 'Under the alternative cause, the metric stays false for this sample.',
                alternativeExpected: false,
              })),
            }
          : { status: 'pending' },
      pending: [
        execution || historical
          ? {
              question: 'Is a callback required within the observed window?',
              neededEvidence: 'Applicable callback contract',
              status: 'available',
              reason: 'Look up the fixed-version contract.',
            }
          : {
              question: 'Which cause explains the missing callback?',
              neededEvidence: 'An approved fixed-version control',
              status: 'blocked',
              reason: 'No execution plan is approved.',
            },
      ],
    };
    if (text.includes('gaps')) {
      const prior = context.untrustedMaterials.prior;
      const rejected = await call('submit_evidence_review', {
        items: [
          {
            ...item,
            references: [
              { ...references[1], sha256: 'f'.repeat(64) },
              { ...validReceipt, recordSha256: 'f'.repeat(64) },
              {
                kind: 'receipt',
                artifactRef: prior.artifactRef,
                recordSha256: prior.recordSha256,
              },
              {
                kind: 'artifact',
                file: prior.artifactRef + '.record.json',
                sha256: prior.recordSha256,
              },
            ],
          },
        ],
      });
      assert.equal(rejected.accepted, false);
      assert.equal(rejected.gaps[0].expectedSha256, references[1].sha256);
      assert.equal(rejected.gaps[1].expectedSha256, validReceipt.recordSha256);
      const { causality } = item;
      for (const bad of [
        { ...causality, comparisonId: context.untrustedMaterials.priorComparisonId },
        { ...causality, comparisonId: 'cmp-' + 'f'.repeat(20) },
        {
          ...causality,
          predictions: causality.predictions.map(
            ({ causeMechanism, expected, alternativeMechanism }) => ({
              causeMechanism,
              expected: !expected,
              alternativeMechanism,
              alternativeExpected: expected,
            }),
          ),
        },
        {
          ...causality,
          predictions: causality.predictions.map(
            ({ causeMechanism, expected, alternativeMechanism }) => ({
              causeMechanism,
              expected,
              alternativeMechanism,
              alternativeExpected: expected,
            }),
          ),
        },
        { ...causality, referenceIndex: 1, comparisonIndex: 0 },
      ]) {
        const invalid = await call('submit_evidence_review', {
          items: [{ ...item, causality: bad }],
        });
        assert.equal(invalid.accepted, false);
        if (invalid.gaps[0].code === 'comparison_observation_mismatch')
          assert.equal(invalid.gaps[0].counterexamples.length, 2);
      }
    }
    if (historical) {
      const file = path.join(
        context.evidenceDirectory,
        artifact.reference.file,
      );
      const original = fs.readFileSync(file);
      try {
        fs.appendFileSync(file, '\n');
        const rejected = await call('submit_evidence_review', {
          items: [item],
        });
        assert.deepEqual(rejected, {
          accepted: false,
          gaps: [
            {
              path: 'items[0].causality',
              code: 'comparison_evidence_changed',
              reference: artifact.reference,
            },
          ],
        });
      } finally {
        fs.writeFileSync(file, original);
      }
    }
    if (budgetTest) {
      const file = path.join(context.evidenceDirectory, receipt.file);
      const original = fs.readFileSync(file);
      try {
        fs.appendFileSync(file, '\n');
        const rejected = await call('submit_evidence_review', {
          items: [item],
        });
        if (
          rejected.accepted ||
          !rejected.gaps.some(
            ({ code }) => code === 'original_changed_or_unavailable',
          )
        )
          throw Error('A changed original passed final review');
      } finally {
        fs.writeFileSync(file, original);
      }
    }
    const submitted = await call('submit_evidence_review', { items: [item] });
    if (!submitted.accepted) throw Error(JSON.stringify(submitted));
    return 'end_turn';
  }
  if (text === 'analysis scoped') {
    if (
      await permission(
        'Bash',
        'execute',
        { command: 'blocked' },
        'arbitrary command',
      )
    )
      throw Error('Bash was approved in a scoped turn');
    if (
      !(await permission(
        'Agent',
        'think',
        {
          description: 'Inspect queue drop',
          prompt: 'Check queue drop',
          subagent_type: 'Explore',
        },
        'Inspect queue drop',
      ))
    )
      throw Error('Native Agent collaboration was denied in a scoped turn');
    if (
      !(await permission(
        'SendMessage',
        'think',
        { recipient: 'worker', content: 'Check status' },
        'SendMessage',
      ))
    )
      throw Error('Native SendMessage was denied in a scoped turn');
    if (
      !(await permission(
        'Read',
        'read',
        { file_path: context.projectProfiles[0].files[0].file },
        'Read profile',
      ))
    )
      throw Error('Profile Read was denied in a scoped turn');
    for (const [name, kind, title, rawInput] of [
      [
        'Read',
        'read',
        'Read fixture/input.txt',
        { file_path: 'fixture/input.txt' },
      ],
      [
        'Glob',
        'search',
        'Find `fixture` `**/*`',
        {
          path: 'fixture',
          pattern: '**/*',
        },
      ],
      [
        'Grep',
        'search',
        'grep -n "fixture" fixture',
        {
          path: 'fixture',
          pattern: 'fixture',
        },
      ],
    ]) {
      const toolCallId = randomUUID();
      tool(name, toolCallId, undefined, kind);
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        title,
        rawInput,
      });
      result(toolCallId, 'fixture result');
    }
    await call('run_tests', { planId: 'approved' });
  } else if (context.workflowReproduction && context.untrustedMaterials?.subject === 'approved test') {
    const receipt = await call('run_tests', { planId: 'approved' });
    assert.equal(receipt.runtime.isolation, 'bubblewrap');
    assert.equal(receipt.exitCode, 1);
  } else if (context.untrustedMaterials?.serialNumber === 'DATEFNS-4190') {
    await call('run_tests', { planId: 'date-fns-typecheck' });
  } else if (text === 'analysis evidence') {
    const unauthorized = await fetch(
      mcp.env.BUG_RCA_CONTROL_URL + '/review-evidence',
      {
        method: 'POST',
        body: JSON.stringify({
          callerSessionKey: mcp.env.BUG_RCA_SESSION_KEY,
        }),
        headers: { authorization: 'Bearer invalid' },
        redirect: 'error',
      },
    );
    if (unauthorized.status !== 401)
      throw Error('Controller accepted an unauthorized request');
    await call('run_check', {
      scriptPath: 'observation.cjs',
      timeoutMs: 2000,
    });
  } else if (text === 'analysis bypass audit') {
    tool('arbitrary command', 'unmanaged', { command: 'synthetic' }, 'execute');
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'unmanaged',
      title: 'Read',
    });
    result('unmanaged', 'executed');
  }
  await deliverEntryReview('Reviewed entry delivery');
  output('分析', true);
  output('ACP ');
  output('report');
  return 'end_turn';
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('close', () => mcp?.child.stdin.end());
lines.on('line', async (line) => {
  const { id, method, params, result: response } = JSON.parse(line);
  if (!method) {
    pending.get(id)?.(response);
    pending.delete(id);
    return;
  }
  if (method === 'session/cancel') {
    if (turn !== undefined)
      send({ id: turn, result: { stopReason: 'cancelled' } });
    turn = undefined;
    if (id !== undefined) send({ id, result: {} });
    return;
  }
  if (id === undefined) return;
  try {
    let reply;
    if (method === 'initialize') {
      capabilities = params.clientCapabilities;
      reply = {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true } },
        authMethods: [],
      };
    } else if (method === 'session/new') {
      assert.ok(path.isAbsolute(params.cwd));
      assert.equal(fs.realpathSync(params.cwd), fs.realpathSync(process.cwd()));
      const context = params.mcpServers.find(
        (server) => server.name === 'rca_context',
      );
      if (context) {
        const directory = context.args[context.args.indexOf('--directory') + 1];
        assert.ok(!fs.existsSync(path.join(directory, 'entry')));
        mcp = connect(context);
      }
      reply = {
        sessionId,
        ...(process.argv.includes('--history') && {
          _meta: { agentSessionId: 'native-' + sessionId },
        }),
        models: {
          currentModelId: 'fixture-model',
          availableModels: [{ modelId: 'fixture-model', name: 'Fixture' }],
        },
      };
    } else if (method === 'session/set_model') {
      reply = {};
    } else if (method === 'session/prompt') {
      turn = id;
      const stopReason = await prompt(params.prompt);
      if (turn !== id) return;
      turn = undefined;
      reply = { stopReason };
    } else {
      send({ id, error: { code: -32601, message: 'Not implemented' } });
      return;
    }
    send({ id, result: reply });
  } catch (error) {
    send({ id, error: { code: -32603, message: error.message } });
  }
});
