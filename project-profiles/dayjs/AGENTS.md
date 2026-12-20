# Day.js Investigation Profile

The RCA operator maintains this profile outside the target source tree. It applies only to the source commits listed in `profile.json`. Verify new commits before publishing a new profile version. This profile describes how to work with the project and contains no answers to individual bugs.

- Day.js is a date library. Call its API directly from Node.js or use a Node script and the project's Jest tests. Record the actual Node.js version and `TZ`.
- Implementation lives in `src/`, plugins in `src/plugin/`, tests in `test/`, and types in `types/`. Use the pinned revision's `package.json` to identify build and verification entry points.
- For reproduction steps requiring dependencies, use the environment prepared by the caller for the pinned commit. If dependencies are missing, record the blocked steps and what they require.
- Use this run's materials for each bug's symptoms, expectations, reproduction inputs, and scope. Determine confirmation, fixes, and non-reproduction from run evidence. Document any differences from the historical report environment.
- Use the reference below to verify test entry points and environment inheritance. Profile changes require operator review. Keep individual investigation results in their run reports.

See [Testing](references/testing.md).

- When `executionPolicy.testSelection` is configured, use only `check_test_selection` and `run_tests` to select an operator-approved plan ID. Project test entry points are for static inspection only. Do not run the full suite or switch to Bash. Record why tests were skipped if no plan applies.
- `test-plans/minimal-dst.cjs` is a minimal verification asset reviewed by the operator and contains no bug answers. The case includes the reviewed code and file hashes. Select a plan ID within its approved inputs, target time zones, and APIs.
