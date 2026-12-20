import { execFile } from 'node:child_process';
import { lstat, mkdtemp, rm, rename } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AnalysisRepository } from '../services/analysis/analysis.types';
import type { RcaGitPort } from '../services/contracts/ports';

const run = promisify(execFile);
const TIMEOUT = 10 * 60_000;

export function execGit(
  args: string[],
  options: { cwd?: string; timeout: number },
) {
  return run('git', args, {
    ...options,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND:
        'ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes',
    },
  });
}

const gitFailureKinds = [
  'transport',
  'access_denied',
  'missing_ref',
  'invalid_revision',
  'missing_commit',
  'not_ancestor',
  'command',
  'unknown',
] as const;

/** Only these fixed labels may cross into analysis records or traces. */
export function gitFailureKind(
  error: unknown,
): (typeof gitFailureKinds)[number] {
  const git = error as
    (NodeJS.ErrnoException & { cause?: unknown; stderr?: unknown }) | null;
  const classified = gitFailureKinds.find((kind) => kind === git?.cause);
  if (classified) return classified;
  const detail =
    typeof git?.stderr === 'string' && git.stderr.trim()
      ? git.stderr
      : git?.message;
  if (typeof detail === 'string') {
    if (
      /could not resolve host|failed to connect|connection (?:timed out|reset|refused)|timed out|early EOF|TLS connection was non-properly terminated/i.test(
        detail,
      )
    )
      return 'transport';
    if (
      /permission denied|authentication failed|returned error: (?:401|403)/i.test(
        detail,
      )
    )
      return 'access_denied';
    if (/couldn't find remote ref|remote branch .+ not found/i.test(detail))
      return 'missing_ref';
  }
  if (
    typeof git?.code === 'string' &&
    ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND'].includes(git.code)
  )
    return 'transport';
  if (git?.code === 'EACCES' || git?.code === 'EPERM') return 'access_denied';
  return typeof git?.code === 'number' ? 'command' : 'unknown';
}

export class GitCodeService implements RcaGitPort {
  async createBundle(repo: AnalysisRepository, output: string): Promise<void> {
    const { gitUrl, baseSha, branch } = repo;
    if (!/^[a-f0-9]{40}$/.test(baseSha))
      throw new Error('Expected a full lowercase commit SHA', {
        cause: 'invalid_revision',
      });
    if (
      !gitUrl ||
      /[\r\n\0]/.test(gitUrl) ||
      (!path.isAbsolute(gitUrl) &&
        !/^(?:(?:https|ssh|git):\/\/|[\w.-]+@[\w.-]+:)/i.test(gitUrl))
    )
      throw new Error(
        'Expected an absolute checkout or bundle path, or a Git repository URL',
      );
    if (!branch || /^-|[\s:*?[\\~^]/.test(branch) || branch.includes('..'))
      throw new Error('Invalid branch name');
    const local =
      path.isAbsolute(gitUrl) && (await lstat(gitUrl)).isDirectory();
    const scratch = await mkdtemp(
      path.join(path.dirname(output), '.git-source-'),
    );
    const staged = path.join(scratch, 'pinned.bundle');
    const cwd = local ? gitUrl : scratch;
    const git = (...args: string[]) =>
      execGit(['--no-replace-objects', ...args], { cwd, timeout: TIMEOUT });
    try {
      if (!local) {
        // Fetch one branch into a private object store. Only the pinned HEAD is exported.
        await git('init', '--quiet', '--bare', '--template=');
        const ref = 'refs/heads/' + branch;
        await git('check-ref-format', ref);
        await git(
          '-c',
          'fetch.fsckObjects=true',
          'fetch',
          '--no-tags',
          '--no-recurse-submodules',
          '--no-write-fetch-head',
          '--',
          gitUrl,
          ref + ':refs/rca/source',
        );
        try {
          await git('merge-base', '--is-ancestor', baseSha, 'refs/rca/source');
        } catch (error) {
          if ((error as { code?: number }).code === 1)
            throw new Error(
              'Pinned commit is not an ancestor of the requested branch',
              { cause: 'not_ancestor' },
            );
          throw new Error('Pinned commit unavailable in the fetched history', {
            cause: 'missing_commit',
          });
        }
        await git('update-ref', '--no-deref', 'HEAD', baseSha);
      }
      if (
        (await git('rev-parse', '--is-shallow-repository')).stdout.trim() !==
        'false'
      )
        throw new Error('Full Git history required. Use fetch-depth: 0.', {
          cause: 'invalid_revision',
        });
      await git('bundle', 'create', staged, 'HEAD');
      const { stdout } = await git('bundle', 'list-heads', staged);
      if (stdout.trim() !== baseSha + ' HEAD')
        throw new Error(
          'Seed bundle ref does not match baseSha. Check the pinned checkout.',
          { cause: 'invalid_revision' },
        );
      await rename(staged, output);
    } catch (error) {
      // Raw Git errors can include a credential-bearing remote URL.
      const kind = gitFailureKind(error);
      if (
        error instanceof Error &&
        ['invalid_revision', 'not_ancestor', 'missing_commit'].includes(kind)
      )
        throw error;
      throw new Error(
        'Cannot prepare pinned Git bundle (' +
          kind +
          '). Check Git, repository access and branch.',
        { cause: kind },
      );
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
