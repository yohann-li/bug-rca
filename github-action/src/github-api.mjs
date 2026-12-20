export function createGitHubApi(github, repository, baseUrl) {
  const base = new URL(baseUrl);
  if (
    base.origin !== 'https://api.github.com' &&
    !(base.protocol === 'http:' && base.hostname === '127.0.0.1')
  )
    throw new Error('Expected GitHub HTTPS or a loopback test endpoint.');
  const [owner, repo] = repository.split('/');

  // Octokit owns authentication and serialization. Restrict its transport
  // before any credentials can leave the configured origin.
  async function guardedFetch(url, options) {
    if (new URL(url).origin !== base.origin)
      throw new Error('Unexpected GitHub API origin.');
    return fetch(url, { ...options, redirect: 'error' });
  }

  async function call(endpoint, params = {}) {
    const signal = AbortSignal.timeout(15_000);
    try {
      return await endpoint({
        owner,
        repo,
        ...params,
        headers: { 'x-github-api-version': '2022-11-28' },
        request: { fetch: guardedFetch, signal },
      });
    } catch (error) {
      // Never expose Octokit request headers, response bodies or raw errors.
      if (signal.aborted) throw new Error('GitHub API timed out.');
      if (!error.cause && Number.isInteger(error.status) && error.status >= 400)
        throw new Error(
          `GitHub API returned HTTP ${error.status}. Check the issue number and token permissions.`,
        );
      throw new Error('GitHub API could not connect or received a redirect.');
    }
  }

  const { repos, issues, reactions } = github.rest;
  return {
    getRepository: async () => (await call(repos.get)).data,
    getUserPermission: async (username) =>
      (await call(repos.getCollaboratorPermissionLevel, { username })).data,
    getIssue: async (issue_number) =>
      (await call(issues.get, { issue_number })).data,
    postComment: (issue_number, body) =>
      call(issues.createComment, { issue_number, body }),
    async claimComment(comment_id) {
      const { status } = await call(reactions.createForIssueComment, {
        comment_id,
        content: 'eyes',
      });
      return status === 201;
    },
  };
}
