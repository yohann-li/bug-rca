# Offline Fixture for date-fns #4190

The fixture uses the npm releases of `date-fns@4.2.0` and `date-fns@4.3.0` for [issue #4190](https://github.com/date-fns/date-fns/issues/4190). `manifests.json` preserves the package name, version, module type, and root export's `import` condition. Both releases have identical `index.js` bytes, so the fixture stores one copy. `v4.3.0/` contains the published `index.d.ts` and the `isDate.d.ts` used by the consumer. The fixture stores upstream files with a `.txt` suffix and copies them to their original names at runtime. The 4.2.0 fixture omits declarations to match the release. `skipLibCheck` lets TypeScript check the consumer and the exports it uses. The fixture covers the ESM root entry point. See the [MIT license](LICENSE.md).

| npm release | Tarball SHA-256 |
| --- | --- |
| [4.2.0](https://registry.npmjs.org/date-fns/-/date-fns-4.2.0.tgz) | `79922fc1903b696442ee3132a460352fda81d4454d8c5cd6dc474a8abd3c9a63` |
| [4.3.0](https://registry.npmjs.org/date-fns/-/date-fns-4.3.0.tgz) | `eca8524d0ab08c405d8798643946ccc0724f4be5ab214495a9608832a2b4f17d` |

Check the same paths for `consumer.mts` and `tsconfig.json` twice, switching to the second package manifest and declarations between checks. The probe uses the workspace's locked TypeScript version and produces a receipt through `run_tests` in the local ACP fixture. `npm run verify` runs this regression through core Jest tests.
