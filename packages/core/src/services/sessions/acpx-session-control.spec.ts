import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createExecutionPolicySnapshot } from '../investigation/execution-policy';

it('publishes RCA context and evidence verification tools and authenticates IPC with the bound caller', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rca-acpx-control-'));
  const analysisId = randomUUID();
  const key = 'entry-' + analysisId;
  const token = '1'.repeat(64);
  const calls: unknown[] = [];
  const control = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    calls.push({
      route: request.url,
      token: request.headers.authorization,
      body: JSON.parse(body),
    });
    response.end(
      JSON.stringify(
        request.url === '/context-observed'
          ? {
              toolCallsUsed: 2,
              remainingTestExecutions: 1,
            }
          : { accepted: true, gaps: [] },
      ),
    );
  });
  await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'test', version: '1' });
  try {
    const deadline = Date.now() + 10000;
    const executionPolicy = createExecutionPolicySnapshot({
      enforcement: 'recorded',
      maxCheckMs: 1000,
    });
    const file = path.join(dir, 'analysis-context.json');
    const snapshot = {
      analysisId,
      deadline,
      executionPolicy,
      evidenceDirectory: dir,
      resourceLimits: {
        maxToolCalls: 100,
      },
    };
    await writeFile(file, JSON.stringify(snapshot));
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          path.join(__dirname, '../runtime/acpx-session-control.cjs'),
          '--directory',
          dir,
        ],
        env: {
          BUG_RCA_CONTROL_TOKEN: token,
          BUG_RCA_SESSION_KEY: key,
          BUG_RCA_CONTROL_URL:
            'http://127.0.0.1:' + (control.address() as AddressInfo).port,
        },
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'get_context',
      'get_review_evidence',
      'submit_evidence_review',
      'inspect_reference',
      'run_check',
      'check_test_selection',
      'run_tests',
    ]);
    const descriptions = new Map(
      tools.map(({ name, description }) => [name, description]),
    );
    expect(descriptions.get('get_context')).toMatch(
      /taskGuidance.*executionPolicy.*sourceRoots.*projectProfiles.*execution\.recordInventory/,
    );
    expect(descriptions.get('get_review_evidence')).toMatch(
      /comparisons.*array rows and named sibling objects.*assertionMismatch.*artifactRef.*recordSha256.*file and sha256.*nextOffset/,
    );
    expect(descriptions.get('submit_evidence_review')).toMatch(
      /comparisonId and ordered predictions.*pending.*not_applicable.*gaps with path and code.*counterexamples.*detail.*reference.*expectedSha256 and claimedSha256.*resubmit.*formal report/,
    );
    const reviewSchema = tools.find(
      ({ name }) => name === 'submit_evidence_review',
    )?.inputSchema;
    expect(reviewSchema).toHaveProperty(
      'properties.items.items.properties.causality.oneOf.1.properties.predictions',
      expect.objectContaining({
        minItems: 2,
        maxItems: 2,
        description: expect.stringContaining(
          'one row for each of the two comparison samples',
        ),
        items: expect.objectContaining({
          properties: {
            causeMechanism: expect.objectContaining({
              maxLength: 200,
              description: expect.stringContaining('mechanism'),
            }),
            expected: expect.objectContaining({
              description: expect.stringContaining('if cause is true'),
            }),
            alternativeMechanism: expect.objectContaining({
              maxLength: 200,
              description: expect.stringContaining('mechanism'),
            }),
            alternativeExpected: expect.objectContaining({
              description: expect.stringContaining(
                'under the same sample conditions if alternative is true',
              ),
            }),
          },
        }),
      }),
    );
    expect(await client.callTool({ name: 'get_context' })).toMatchObject({
      content: [
        {
          type: 'text',
          text: expect.stringMatching(
            /"toolCallsUsed":2.*"remainingTestExecutions":1.*"remainingToolCalls":98/,
          ),
        },
      ],
    });
    expect(
      await client.callTool({
        name: 'get_context',
        arguments: { callerSessionKey: 'foreign' },
      }),
    ).toMatchObject({
      isError: true,
    });
    const reference = { kind: 'artifact', file: 'fixture.json' };
    expect(
      await client.callTool({
        name: 'inspect_reference',
        arguments: reference,
      }),
    ).toMatchObject({
      content: [{ type: 'text', text: expect.any(String) }],
    });
    expect(
      await client.callTool({
        name: 'submit_evidence_review',
        arguments: { items: [] },
      }),
    ).toMatchObject({
      content: [
        { type: 'text', text: expect.stringContaining('"accepted":true') },
      ],
    });
    expect(calls).toEqual([
      {
        route: '/context-observed',
        token: 'Bearer ' + token,
        body: { callerSessionKey: key },
      },
      {
        route: '/inspect-review-reference',
        token: 'Bearer ' + token,
        body: { args: reference, callerSessionKey: key },
      },
      {
        route: '/submit-review',
        token: 'Bearer ' + token,
        body: { items: [], callerSessionKey: key },
      },
    ]);
    await writeFile(
      file,
      JSON.stringify({ ...snapshot, deadline: deadline + 10000 }),
    );
    expect(await client.callTool({ name: 'get_context' })).toMatchObject({
      isError: true,
    });
  } finally {
    await client.close();
    await new Promise<void>((resolve) => control.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
