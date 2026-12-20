#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createAnalyzer } from './index';
import type { AnalysisRun, Analyzer } from './services/analysis/analysis.types';
import { archiveEvidenceDirectory } from './services/archive/paths';
import { inspectLocalRepository, resolveCodexHome } from './local-workspace';
import { managed } from './services/runtime/latest-agent.cjs';

const exec = promisify(execFile);
const SERIAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/;
const AGENT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export interface LocalCliDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  checkDocker?: () => Promise<string>;
  inspectAcpxAgent?: (
    agent: string,
  ) => Promise<{ installed: boolean; detail: string }>;
  createAnalyzer?: typeof createAnalyzer;
}

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  hint?: string;
}

function readPackageVersion(): string {
  const pkgPath = path.resolve(__dirname, '../package.json');
  const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    version?: string;
  };
  return parsed.version ?? '0.0.0';
}

function printHelp(stdout: (text: string) => void): void {
  stdout(
    [
      'Usage: bug-rca <command> [options]',
      '',
      'Commands:',
      '  doctor  Check Node 24, Git, Docker, and agent configuration',
      '  run     Run an evidence-gated RCA investigation in Docker at the local HEAD commit (uncommitted changes are excluded)',
      '',
      'Doctor options:',
      '  --agent <name>       ACP agent name (default: codex)',
      '  --codex-home <dir>   Explicitly supply auth.json from this directory to a trusted Docker image',
      '  --json               Print structured JSON output',
      '',
      'Run options:',
      '  --issue <text>       Bug report or QA description',
      '  --issue-file <path>  Read bug report text from a UTF-8 file',
      '  --subject <text>     Short title (defaults to first line of issue)',
      '  --bug-id <id>        Stable bug identifier (defaults to <repoKey>#<serial>)',
      '  --serial <id>        Bug serial number matching [A-Za-z0-9][A-Za-z0-9._-]{0,49}',
      '  --repo <dir>         Local Git repository path (default: current directory)',
      '  --archive <dir>      Archive output directory (default: ~/.bug-rca/runs/<repoKey>)',
      '  --agent <name>       ACP agent name (default: codex)',
      '  --codex-home <dir>   Explicitly supply auth.json from this directory to a trusted Docker image',
      '  --model <name>       Optional model override (BUG_RCA_MODEL)',
      '  --timeout-ms <ms>    Optional timeout in milliseconds (BUG_RCA_TIMEOUT_MS)',
      '  --json               Print structured JSON output',
      '',
      'General options:',
      '  -h, --help           Show this help message',
      '  -v, --version        Show CLI version',
      '',
    ].join('\n'),
  );
}

function takeFlagValue(
  argv: string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } {
  const arg = argv[index];
  const eq = arg.indexOf('=');
  if (eq !== -1) {
    return { value: arg.slice(eq + 1), nextIndex: index };
  }
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: argv[index + 1], nextIndex: index + 1 };
}

function parseDoctorFlags(argv: string[]) {
  const opts: { json: boolean; agent?: string; codexHome?: string } = {
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--agent' || arg.startsWith('--agent=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--agent');
      opts.agent = value;
      i = nextIndex;
    } else if (arg === '--codex-home' || arg.startsWith('--codex-home=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--codex-home');
      opts.codexHome = value;
      i = nextIndex;
    } else {
      throw new Error(`Unknown or unsupported argument for doctor: ${arg}`);
    }
  }
  return opts;
}

function parseRunFlags(argv: string[]) {
  const opts: {
    issue?: string;
    issueFile?: string;
    subject?: string;
    bugId?: string;
    serial?: string;
    repo?: string;
    archive?: string;
    agent?: string;
    codexHome?: string;
    model?: string;
    timeoutMs?: string;
    json: boolean;
  } = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--issue' || arg.startsWith('--issue=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--issue');
      opts.issue = value;
      i = nextIndex;
    } else if (arg === '--issue-file' || arg.startsWith('--issue-file=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--issue-file');
      opts.issueFile = value;
      i = nextIndex;
    } else if (arg === '--subject' || arg.startsWith('--subject=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--subject');
      opts.subject = value;
      i = nextIndex;
    } else if (arg === '--bug-id' || arg.startsWith('--bug-id=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--bug-id');
      opts.bugId = value;
      i = nextIndex;
    } else if (arg === '--serial' || arg.startsWith('--serial=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--serial');
      opts.serial = value;
      i = nextIndex;
    } else if (arg === '--repo' || arg.startsWith('--repo=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--repo');
      opts.repo = value;
      i = nextIndex;
    } else if (arg === '--archive' || arg.startsWith('--archive=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--archive');
      opts.archive = value;
      i = nextIndex;
    } else if (arg === '--agent' || arg.startsWith('--agent=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--agent');
      opts.agent = value;
      i = nextIndex;
    } else if (arg === '--codex-home' || arg.startsWith('--codex-home=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--codex-home');
      opts.codexHome = value;
      i = nextIndex;
    } else if (arg === '--model' || arg.startsWith('--model=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--model');
      opts.model = value;
      i = nextIndex;
    } else if (arg === '--timeout-ms' || arg.startsWith('--timeout-ms=')) {
      const { value, nextIndex } = takeFlagValue(argv, i, '--timeout-ms');
      opts.timeoutMs = value;
      i = nextIndex;
    } else {
      throw new Error(`Unknown or unsupported argument for run: ${arg}`);
    }
  }
  return opts;
}

function defaultInspectAcpxAgent(agent: string): {
  installed: boolean;
  detail: string;
} {
  if (!managed(agent))
    return { installed: false, detail: 'no managed distribution' };
  return {
    installed: true,
    detail: 'managed agent; distribution resolved in Docker at run start',
  };
}

function validateAgentName(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!AGENT_NAME_PATTERN.test(normalized)) {
    throw new Error('Invalid --agent: specify a valid acpx agent name.');
  }
  return normalized;
}

async function runDoctor(argv: string[], deps: LocalCliDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const opts = parseDoctorFlags(argv);
  const agent = validateAgentName(opts.agent ?? env.BUG_RCA_AGENT ?? 'codex');

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const checks: DoctorCheck[] = [
    {
      name: 'node',
      ok: nodeMajor === 24,
      detail: `${process.versions.node} (${process.execPath})`,
      ...(nodeMajor === 24
        ? {}
        : { hint: 'Install Node.js 24 and put it on PATH.' }),
    },
  ];

  try {
    const { stdout: gitVersion } = await exec('git', ['--version'], {
      env,
      windowsHide: true,
      timeout: 5000,
    });
    checks.push({
      name: 'git',
      ok: true,
      detail: gitVersion.trim(),
    });
  } catch {
    checks.push({
      name: 'git',
      ok: false,
      detail: 'git not found on PATH',
      hint: 'Install Git and put it on PATH.',
    });
  }

  try {
    const version = deps.checkDocker
      ? await deps.checkDocker()
      : (
          await exec('docker', ['version', '--format', '{{.Server.Version}}'], {
            env,
            windowsHide: true,
            timeout: 5000,
          })
        ).stdout.trim();
    checks.push({ name: 'docker', ok: !!version, detail: version });
  } catch {
    checks.push({
      name: 'docker',
      ok: false,
      detail: 'Docker daemon unavailable',
      hint: 'Run Docker on this machine or use a CI runner with Docker.',
    });
  }
  if (opts.codexHome !== undefined) {
    const file = path.join(resolveCodexHome(opts.codexHome), 'auth.json');
    const ok = agent === 'codex' && existsSync(file) && statSync(file).isFile();
    checks.push({
      name: 'codex-login',
      ok,
      detail: ok
        ? 'auth.json supplied'
        : 'Expected a Codex auth.json for --agent codex',
    });
  }

  const configuredCommand = env.BUG_RCA_ACP_AGENT_COMMAND;
  if (configuredCommand !== undefined && configuredCommand.trim() !== '') {
    let valid = false;
    try {
      const parsed: unknown = JSON.parse(configuredCommand);
      valid =
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((item) => typeof item === 'string' && item.length > 0);
    } catch {
      valid = false;
    }
    checks.push({
      name: 'acpx-agent',
      ok: valid,
      detail: valid
        ? `${agent} (configured via BUG_RCA_ACP_AGENT_COMMAND)`
        : 'invalid BUG_RCA_ACP_AGENT_COMMAND JSON array',
      ...(valid
        ? {}
        : {
            hint: 'Set BUG_RCA_ACP_AGENT_COMMAND to a JSON array of strings.',
          }),
    });
  } else {
    try {
      const inspectAgent = deps.inspectAcpxAgent ?? defaultInspectAcpxAgent;
      const status = await inspectAgent(agent);
      checks.push({
        name: 'acpx-agent',
        ok: status.installed,
        detail: `${agent}: ${status.detail}`,
        ...(status.installed
          ? {}
          : {
              hint: 'Install Node.js 24 with npm or set BUG_RCA_ACP_AGENT_COMMAND to a latest-release launcher.',
            }),
      });
    } catch (error) {
      checks.push({
        name: 'acpx-agent',
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
        hint: 'Verify acpx dependencies are installed cleanly.',
      });
    }
  }

  const ok = checks.every((check) => check.ok);
  if (opts.json) {
    stdout(JSON.stringify({ ok, agent, checks }, null, 2) + '\n');
  } else {
    for (const check of checks) {
      stdout(`[${check.ok ? 'OK' : 'FAIL'}] ${check.name}: ${check.detail}\n`);
      if (!check.ok && check.hint) {
        stdout(`       Hint: ${check.hint}\n`);
      }
    }
  }
  return ok ? 0 : 1;
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r\n|\r|\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return 'Local Bug RCA investigation';
}

function resolveIssueText(
  opts: ReturnType<typeof parseRunFlags>,
  cwd: string,
): string {
  if (opts.issue !== undefined && opts.issueFile !== undefined) {
    throw new Error('Specify either --issue or --issue-file, not both.');
  }
  if (opts.issueFile !== undefined) {
    const filePath = path.resolve(cwd, opts.issueFile);
    const content = readFileSync(filePath, 'utf8').trim();
    if (!content) {
      throw new Error(`Issue file is empty: ${filePath}`);
    }
    return content;
  }
  if (opts.issue !== undefined) {
    const content = opts.issue.trim();
    if (!content) {
      throw new Error('--issue must not be empty.');
    }
    return content;
  }
  throw new Error('Missing issue description. Pass --issue or --issue-file.');
}

async function runInvestigate(
  argv: string[],
  deps: LocalCliDeps,
): Promise<number> {
  const cwd = path.resolve(deps.cwd ?? process.cwd());
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const opts = parseRunFlags(argv);
  const issueText = resolveIssueText(opts, cwd);
  const agent = validateAgentName(opts.agent ?? env.BUG_RCA_AGENT ?? 'codex');

  if (opts.codexHome !== undefined && agent !== 'codex') {
    throw new Error(
      'BUG_RCA_CODEX_HOME / --codex-home is only supported when agent is codex.',
    );
  }

  let timeoutMs: string | undefined;
  const rawTimeout = opts.timeoutMs ?? env.BUG_RCA_TIMEOUT_MS;
  if (rawTimeout !== undefined && rawTimeout.trim() !== '') {
    const parsed = Number(rawTimeout);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error('Invalid --timeout-ms: expected a positive integer.');
    }
    timeoutMs = String(parsed);
  }

  const repoDir = path.resolve(cwd, opts.repo ?? '.');
  const repo = await inspectLocalRepository(repoDir);
  const archiveRoot = path.resolve(
    cwd,
    opts.archive ?? path.join(homedir(), '.bug-rca', 'runs', repo.repoKey),
  );

  const serialNumber = opts.serial
    ? opts.serial.trim()
    : `LOCAL-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomUUID().slice(0, 8)}`;
  if (!SERIAL_PATTERN.test(serialNumber)) {
    throw new Error(
      'Invalid --serial: must match [A-Za-z0-9][A-Za-z0-9._-]{0,49}.',
    );
  }
  const bugId = opts.bugId?.trim() || `${repo.repoKey}#${serialNumber}`;
  const subject = (opts.subject ?? firstNonEmptyLine(issueText))
    .trim()
    .slice(0, 500);

  const descriptionText = issueText;
  const config: Record<string, string | undefined> = {
    BUG_RCA_AGENT: agent,
    BUG_RCA_ACPX_IMAGE: env.BUG_RCA_ACPX_IMAGE,
    ...(opts.codexHome !== undefined
      ? { BUG_RCA_CODEX_HOME: resolveCodexHome(opts.codexHome) }
      : {}),
    ...(env.BUG_RCA_ACP_AGENT_COMMAND !== undefined
      ? { BUG_RCA_ACP_AGENT_COMMAND: env.BUG_RCA_ACP_AGENT_COMMAND }
      : {}),
    ...(opts.model?.trim() || env.BUG_RCA_MODEL?.trim()
      ? { BUG_RCA_MODEL: (opts.model ?? env.BUG_RCA_MODEL)!.trim() }
      : {}),
    ...(timeoutMs !== undefined ? { BUG_RCA_TIMEOUT_MS: timeoutMs } : {}),
  };

  const makeAnalyzer = deps.createAnalyzer ?? createAnalyzer;
  const analyzer: Analyzer = makeAnalyzer({ archiveRoot, config });
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let run: AnalysisRun;
  try {
    run = await analyzer.analyze(
      {
        bugSnapshot: {
          bugId,
          serialNumber,
          subject,
          descriptionText,
          observedBehavior: issueText,
        },
        repository: {
          repoKey: repo.repoKey,
          gitUrl: repo.repoRoot,
          branch: repo.branch,
          baseSha: repo.baseSha,
        },
        executionPolicy: {
          enforcement: 'recorded',
          maxCheckMs: 30_000,
          constraints: [],
        },
      },
      { signal: abort.signal },
    );
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }

  const reportPath =
    run.evidence.find((item) => item.name === 'report.md')?.path ??
    (existsSync(
      path.join(archiveRoot, run.id, archiveEvidenceDirectory, 'report.md'),
    )
      ? path.join(archiveRoot, run.id, archiveEvidenceDirectory, 'report.md')
      : null);
  const replayCandidate = path.join(archiveRoot, 'replay');
  const replayDir = existsSync(replayCandidate) ? replayCandidate : null;

  let patchPath: string | null = null;
  if (run.debugDiff && run.debugDiff.trim() && !run.debugDiffTruncated) {
    patchPath = path.join(archiveRoot, run.id, 'worktree.patch');
    await writeFile(patchPath, run.debugDiff, { mode: 0o600 });
  }

  const summary = {
    id: run.id,
    bugId: run.bugId,
    status: run.status,
    stopReason: run.stopReason,
    errorMessage: run.errorMessage,
    repository: {
      repoRoot: repo.repoRoot,
      repoKey: repo.repoKey,
      branch: repo.branch,
      baseSha: repo.baseSha,
      dirty: repo.dirty,
    },
    archiveDir: path.join(archiveRoot, run.id),
    reportPath,
    replayDir,
    patchPath,
  };

  if (opts.json) {
    stdout(JSON.stringify(summary, null, 2) + '\n');
  } else {
    stdout(`Run ID:     ${summary.id}\n`);
    stdout(`Status:     ${summary.status}\n`);
    if (summary.stopReason) {
      stdout(`Stop:       ${summary.stopReason}\n`);
    }
    if (summary.errorMessage) {
      stdout(`Error:      ${summary.errorMessage}\n`);
    }
    stdout(`Archive:    ${summary.archiveDir}\n`);
    if (summary.reportPath) {
      stdout(`Report:     ${summary.reportPath}\n`);
    }
    if (summary.replayDir) {
      stdout(`Replay:     ${summary.replayDir}\n`);
    }
    if (summary.patchPath) {
      stdout(`Patch:      ${summary.patchPath}\n`);
      stdout(`Apply fix:  git apply ${JSON.stringify(summary.patchPath)}\n`);
    }
  }

  return run.status === 'success' ? 0 : 1;
}

export async function runLocalCli(
  argv: string[] = process.argv.slice(2),
  deps: LocalCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    printHelp(stdout);
    return command ? 0 : 1;
  }
  if (command === '--version' || command === '-v') {
    if (rest.length > 0) {
      throw new Error(`Unknown or unsupported argument: ${rest[0]}`);
    }
    stdout(`${readPackageVersion()}\n`);
    return 0;
  }
  if (command === 'doctor') {
    return runDoctor(rest, deps);
  }
  if (command === 'run') {
    return runInvestigate(rest, deps);
  }
  throw new Error(`Unknown command: ${command}`);
}

if (require.main === module) {
  runLocalCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    });
}
