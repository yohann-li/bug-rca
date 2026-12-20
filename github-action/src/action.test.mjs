import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { runAction } from './main.mjs';
import { redact } from './comment-formatter.mjs';
import { createGitHubApi } from './github-api.mjs';
const repository = {
  full_name: 'test-owner/test-repo',
  default_branch: 'main',
  private: false,
};

async function loopback(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('redacts provider keys, GitHub tokens, copilot tokens, and Bearer tokens in comments', () => {
  const secrets = [
    'fixture-provider',
    'fixture-github',
    'ghs_copilot_secret',
    'test key/value',
  ];
  const comment = redact(
    'fixture-provider fixture-github ghs_copilot_secret Bearer unknown-token test%20key%2Fvalue',
    secrets,
  );
  for (const secret of [...secrets, 'unknown-token', 'test%20key%2Fvalue'])
    assert.ok(!comment.includes(secret));
  assert.match(comment, /\[REDACTED\]/);
});

test('rejects GitHub API redirects before a second request', async (t) => {
  let requests = 0;
  const baseUrl = await loopback(t, (_request, response) => {
    requests++;
    response.writeHead(302, { location: '/redirect' });
    response.end();
  });
  const github = {
    rest: {
      issues: {
        get: async ({ owner, repo, issue_number, request }) => {
          assert.equal(owner + '/' + repo, repository.full_name);
          assert.equal(issue_number, 12);
          assert.ok(request.signal instanceof AbortSignal);
          return request.fetch(baseUrl, { signal: request.signal });
        },
      },
    },
  };
  const api = createGitHubApi(github, repository.full_name, baseUrl);
  await assert.rejects(api.getIssue(12), /redirect/);
  assert.equal(requests, 1);
  assert.throws(
    () =>
      createGitHubApi(github, repository.full_name, 'http://outside.invalid'),
    /HTTPS/,
  );
});

test('Octokit failures omit sensitive details and rejected origins make no requests', async (t) => {
  const transport = t.mock.method(globalThis, 'fetch', () =>
    assert.fail('unexpected transport'),
  );
  const github = {
    rest: {
      issues: {
        get: ({ request }) => request.fetch('https://outside.invalid'),
        createComment: () => {
          throw Object.assign(new Error('private response'), { status: 403 });
        },
      },
    },
  };
  const api = createGitHubApi(
    github,
    repository.full_name,
    'https://api.github.com',
  );
  await assert.rejects(api.getIssue(1), /could not connect/);
  assert.equal(transport.mock.callCount(), 0);
  await assert.rejects(
    api.postComment(1, 'body'),
    /^Error: GitHub API returned HTTP 403\. Check the issue number and token permissions\.$/,
  );
});

test('runner masks credentials before reporting a sanitized failure', async () => {
  const masked = [];
  let failure;
  const core = {
    getInput(name) {
      if (name === 'github-token') return 'fixture-token';
      if (name === 'copilot_token') return 'fixture-copilot';
      throw new Error('Cannot use fixture-token with fixture-copilot');
    },
    setSecret(value) {
      masked.push(value);
    },
    setFailed(error) {
      failure = error;
    },
  };
  await runAction({ core, env: {} });
  assert.deepEqual(masked, ['fixture-token', 'fixture-copilot']);
  assert.match(failure.message, /Cannot use \[REDACTED\] with \[REDACTED\]/);
});
