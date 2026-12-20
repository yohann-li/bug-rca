import path from 'node:path';
import { GitCodeService } from './adapters/git-code.service';
import { BugRcaAnalyzer } from './services/analysis/analyzer';
import type { Analyzer } from './services/analysis/analysis.types';
import type { AnalysisRuntime } from './services/analysis/runtime.types';
import type { RcaConfigPort } from './services/contracts/ports';
import { BugRcaAcpxService } from './services/investigation/acpx-agent.service';
import { DockerSandboxRunner } from './services/sandbox/docker-sandbox-runner.service';
import { createDockerRunnerBackend } from './services/sandbox/sandbox-transport';
import { LocalDockerRemote } from './services/sandbox/local-docker-remote';

export type {
  AnalysisEvidence,
  AnalysisInput,
  AnalysisRepository,
  AnalysisResult,
  AnalysisRun,
  AnalysisStopReason,
  AnalysisSuspect,
  Analyzer,
  BugAttachment,
  BugSnapshot,
  ExecutionPolicy,
} from './services/analysis/analysis.types';
export type { EvidenceReview } from './services/investigation/evidence-review';
export type * from './services/analysis/runtime.types';
export {
  readWorkflowReproduction,
  workflowReproductionReport,
  type WorkflowReproductionReceipt,
} from './services/runtime/ci-reproduction.cjs';
export { runProjectCi } from './services/runtime/ci-project-cli.cjs';
export { loadProjectTestPolicy } from './services/investigation/project-execution-policy';

export interface AnalyzerOptions<Client = unknown> {
  archiveRoot: string;
  config?: Readonly<Record<string, string | undefined>>;
  runtime?: AnalysisRuntime<Client>;
}

export function createAnalyzer<Client>(
  options: AnalyzerOptions<Client>,
): Analyzer {
  if (!options.archiveRoot?.trim())
    throw new TypeError(
      'Missing archive directory: specify archiveRoot in createAnalyzer',
    );

  const archiveRoot = path.resolve(options.archiveRoot);
  const workDir = path.resolve(
    options.config?.BUG_RCA_WORKSPACE_DIR?.trim() ||
      path.join(archiveRoot, '.workspace'),
  );
  const values = {
    ...options.config,
    BUG_RCA_WORKSPACE_DIR: workDir,
  } as Record<string, string | undefined>;
  const config: RcaConfigPort = {
    get<T>(key: string, fallback?: T): T | undefined {
      return (
        (Object.hasOwn(values, key)
          ? (values[key] as T | undefined)
          : undefined) ?? fallback
      );
    },
  };

  if (
    values.BUG_RCA_RUNTIME_BACKEND !== undefined &&
    values.BUG_RCA_RUNTIME_BACKEND !== 'docker'
  )
    throw new Error(
      'Only the Docker runtime is supported. Run Docker on the CI runner or inject an AnalysisRuntime.',
    );
  if (
    values.BUG_RCA_DOCKER_HOST !== undefined ||
    values.BUG_RCA_DOCKER_MODE !== undefined
  )
    throw new Error(
      'Remove BUG_RCA_DOCKER_HOST and BUG_RCA_DOCKER_MODE. Run the job on the Docker host.',
    );
  if (options.runtime)
    return new BugRcaAnalyzer(archiveRoot, config, options.runtime);
  const git = new GitCodeService();
  const remote = new LocalDockerRemote(config);
  return new BugRcaAnalyzer(archiveRoot, config, {
    sandbox: new DockerSandboxRunner(config, git, remote),
    agent: new BugRcaAcpxService(createDockerRunnerBackend(remote)),
  });
}
