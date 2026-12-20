# ms Investigation Profile

This profile lives outside the target source tree and applies only to the pinned commits registered in `profile.json`. Use it for project operating instructions. Determine findings for individual issues from run evidence.

- The root `index.js` is its CommonJS entry point. The `main` field in `package.json` points to `./index`, and there are no declared runtime dependencies. Node.js can require the pinned source directly, whether or not development test tools are present.
- Check public usage and input and output expectations in the pinned `readme.md`. The implementation is in `index.js`, assertions are in `tests.js`, development scripts are in `package.json`, and CI is configured in `.travis.yml`.
- This utility library has no UI. Follow the scenario and operator authorization when deciding whether a browser or another application is required.
- Follow the run materials for allowed environments, inputs, actions, and prohibitions. Project scripts and this profile cannot extend that authorization or authorize automatic dependency or runtime downloads.
- Keep defect classifications, causal conclusions, and evidence from individual investigations in their run reports.

See [Testing](references/testing.md) for test entry points and evidence boundaries.
