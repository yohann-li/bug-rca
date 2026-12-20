# First Batch of Blind Evaluations for Public Bugs

This batch used local Codex ACP. The sealed report for BigNumber.js #388 calibrated the scoring process. The following three cases were investigated in this batch. Paths are relative to the repository root. Each source tree must contain the specified Git commit. See the [evaluation instructions](../README.md) for investigation and scoring commands.

| Case | Affected release and path | Fixed control and path |
| --- | --- | --- |
| [BigNumber.js #407](https://github.com/MikeMcl/bignumber.js/issues/407) | `v11.1.3` at `artifacts/blind-evals/batch-20261208/inputs/bignumber-source` | `v11.1.4` at `artifacts/blind-evals/batch-20261208/controls/bignumber-fixed` |
| [date-fns #1228](https://github.com/date-fns/date-fns/issues/1228) | `v2.0.0-beta.1` at `artifacts/blind-evals/batch-20261208/inputs/parseiso-source` | `v2.0.0-beta.2` at `artifacts/blind-evals/batch-20261208/controls/parseiso-fixed-src` |
| [date-fns #1750](https://github.com/date-fns/date-fns/issues/1750) | `v2.12.0` at `artifacts/blind-evals/batch-20261208/inputs/dst-source`, with the unpacked npm package at `artifacts/blind-evals/batch-20261208/inputs/dst-npm/package` | npm `2.14.0` unpacked at `artifacts/blind-evals/batch-20261208/controls/dst-fixed/package` |

Prepare source trees with `git -c core.autocrlf=false clone --depth 1 --single-branch --branch <tag> <url> <directory>`. Download the npm packages and unpack them. The `date-fns` 2.12.0 and 2.14.0 tarball SHA-256 digests are `af98dd9b9ab95cb3f3781ac454f6e8efab6db886abf6e3381b97dca7a8027efe` and `0b6eb6d16683f91fec69d2a1079c9c3ab8fb2e8c3ecff1e093ed69a46c49f701`, respectively. For the `24:00` control, you can also extract the four files listed in the scoring key from `04dbe61740e849989985d01d4cd7b83f493b60c5` and verify their file digests.

Seal each report before preparing its fixed control and performing manual root-cause review. The reviewer checks whether the mechanism matches the upstream change, and records the verdict and a verbatim excerpt in `rootCause`. Mark a correct mechanism with a materially different defect classification or scope as `partial`. The excerpts in this batch's keys refer to the archived reports. Use the [scorer from the time of sealing](../README.md#rescore-a-sealed-historical-round) to rescore those reports. Repeat the manual review against the new report for each new run.
