import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const REPO_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

export interface LocalRepositoryInfo {
  repoRoot: string;
  repoKey: string;
  baseSha: string;
  branch: string;
  detached: boolean;
  dirty: boolean;
  changedPaths: string[];
}

export function sanitizeRepoKey(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64);
  return REPO_KEY_PATTERN.test(cleaned) ? cleaned : 'repo';
}

export function sanitizeBranch(raw: string): {
  branch: string;
  detached: boolean;
} {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === 'HEAD' ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    !BRANCH_PATTERN.test(trimmed)
  ) {
    return { branch: 'detached-head', detached: true };
  }
  return { branch: trimmed, detached: false };
}

export function parsePorcelainStatusZ(output: string): string[] {
  const tokens = output.split('\0');
  const seen = new Set<string>();
  let index = 0;
  while (index < tokens.length) {
    const entry = tokens[index++];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const firstPath = entry.slice(3);
    if (firstPath) seen.add(firstPath);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const originalPath = tokens[index++];
      if (originalPath) seen.add(originalPath);
    }
  }
  return [...seen];
}

async function runGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const { stdout } = await exec(
    'git',
    ['-c', 'core.quotepath=false', '-C', cwd, ...args],
    {
      env: env ?? process.env,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return stdout;
}

export async function inspectLocalRepository(
  cwd: string,
): Promise<LocalRepositoryInfo> {
  const target = path.resolve(cwd);
  let repoRoot: string;
  try {
    repoRoot = path.resolve(
      (await runGit(target, ['rev-parse', '--show-toplevel'])).trim(),
    );
  } catch (error) {
    throw new Error(
      `Directory is not inside a Git repository: ${target}. Run inside a Git repository or pass --repo <dir>.`,
      { cause: error },
    );
  }

  let baseSha: string;
  try {
    baseSha = (await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']))
      .trim()
      .toLowerCase();
  } catch (error) {
    throw new Error(
      `Git repository at ${repoRoot} has no HEAD commit. Create an initial commit first.`,
      { cause: error },
    );
  }
  if (!SHA_PATTERN.test(baseSha)) {
    throw new Error(`Invalid HEAD commit SHA resolved for ${repoRoot}.`);
  }

  const rawBranch = (
    await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])
  ).trim();
  const { branch, detached } = sanitizeBranch(rawBranch);
  const statusOutput = await runGit(repoRoot, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
  ]);
  const changedPaths = parsePorcelainStatusZ(statusOutput);

  return {
    repoRoot,
    repoKey: sanitizeRepoKey(path.basename(repoRoot)),
    baseSha,
    branch,
    detached,
    dirty: changedPaths.length > 0,
    changedPaths,
  };
}

export function resolveCodexHome(configured: string): string {
  const value = configured.trim();
  if (
    !value ||
    value.length > 32768 ||
    /[\r\n\0]/.test(value) ||
    !path.isAbsolute(value) ||
    /^[/\\]{2}/.test(value)
  ) {
    throw new Error(
      'Invalid BUG_RCA_CODEX_HOME: expected an absolute non-UNC path without control characters.',
    );
  }
  return value;
}
