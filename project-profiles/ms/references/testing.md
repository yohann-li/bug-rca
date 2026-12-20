# Test Entry Points and Run Records

The verified baseline is `7920885eb232fbe7a5efdab956d3e7c507c92ddf` (ms 2.1.2), based on `package.json`, `readme.md`, `tests.js`, and `.travis.yml` at that commit.

- `npm test` runs `mocha tests.js`. The tests also require `expect.js`. Both are development dependencies. Check that the environment provides them before execution. If they are missing, record that the suite was not run and continue with existing tools. Report independently written checks separately from the original suite.
- Verify the library entry point directly with built-in Node.js modules such as `assert` and standalone scripts. Keep scripts, commands, the Node.js version, inputs, outputs, and failure records in the run's evidence directory. Keep the pinned source tree intact.
- `.travis.yml` lists Node.js versions. Use historical run records to verify the versions, platforms, outcomes, and gating status of past executions.
- When a bug involves a caller or runtime, record library-only and combined-call observations separately. Mark the original application workflow as unverified if its environment is unavailable. Bound claims about historical runtimes to evidence from those runtimes.
- Use existing scripts and tests to verify the pinned revision. This run's authorized actions and restrictions determine which commands may execute.
