# Publish Bug RCA

Publish a clean source snapshot in a new GitHub repository. Include the [Apache License 2.0](../LICENSE), the Core workspace, the root Action, its helpers, the sandbox image context, and the examples needed to run and verify the project. Review the files in that snapshot, including third-party fixtures and their notices, before creating its public Git history.

Summarize third-party issues in case files and link to their sources. Keep raw run archives and historical evidence indexes in private storage.

## Pre-release & Open-Source Readiness Checklist

1. **License review before external distribution**: the repository uses [Apache License 2.0](../LICENSE). Confirm rightsholder release authorization and third-party fixture notices before publishing public marketplace plugins or open-source releases.
2. **Verify the source snapshot (`npm run verify`)**:
   Use Node.js 24. Install from the committed lockfile, build Core, and run the full repository verification suite:

   ```sh
   npm ci
   npm run verify
   npm pack --workspace @bug-rca/core
   ```

   Check the Core tarball for its license, README, compiled library, `dist/cli.js` (`bug-rca` CLI), and ACP runtime files. Test its imports in a separate project. The repository verification suite covers these checks with cached dependencies.
3. **Verify the Action (single-job & two-job Copilot split)**:
   Run `npm run test:action` with the built Core. The offline fixture verifies authorization, duplicate handling, agent selection, evidence validation, `mode: investigate` + `mode: publish` payload digest/binding integrity, `copilot-token` scoping and redaction, and the Issue reply. For a live acceptance run, use the [workflow examples](README.md#quickstart) in a trusted private test repository with a prepared agent image (including a live GitHub-hosted Copilot CLI run with `copilot-requests: write`). Match the comment ID, target commit, and recorded evidence to the reply.
