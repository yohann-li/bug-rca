import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  inspectLocalRepository,
  parsePorcelainStatusZ,
  resolveCodexHome,
  sanitizeBranch,
  sanitizeRepoKey,
} from './local-workspace';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

describe('local-workspace', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'rca-local-ws-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('sanitizes repo keys and branches', () => {
    expect(sanitizeRepoKey('my.app repo')).toBe('my-app-repo');
    expect(sanitizeRepoKey('---')).toBe('repo');
    expect(sanitizeBranch('main')).toEqual({ branch: 'main', detached: false });
    expect(sanitizeBranch('feature/fix-1')).toEqual({
      branch: 'feature/fix-1',
      detached: false,
    });
    expect(sanitizeBranch('HEAD')).toEqual({
      branch: 'detached-head',
      detached: true,
    });
    expect(sanitizeBranch('bad..branch')).toEqual({
      branch: 'detached-head',
      detached: true,
    });
  });

  it('parses NUL-delimited git status including renames and copies', () => {
    const raw = [
      ' M src/a.ts',
      'R  src/new.ts',
      'src/old.ts',
      '?? extra/file.txt',
      '',
    ].join('\0');
    expect(parsePorcelainStatusZ(raw)).toEqual([
      'src/a.ts',
      'src/new.ts',
      'src/old.ts',
      'extra/file.txt',
    ]);
  });

  it('rejects non-git directories and empty repositories', async () => {
    await expect(inspectLocalRepository(root)).rejects.toThrow(
      /not inside a Git repository/,
    );
    const emptyRepo = path.join(root, 'empty');
    fs.mkdirSync(emptyRepo);
    git(emptyRepo, 'init', '-b', 'main');
    await expect(inspectLocalRepository(emptyRepo)).rejects.toThrow(
      /no HEAD commit/,
    );
  });

  it('inspects a repository, detects detached HEAD, and reports uncommitted paths', async () => {
    const repo = path.join(root, 'sample.app');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    git(repo, 'init', '-b', 'main');
    fs.writeFileSync(
      path.join(repo, 'src', 'keep.ts'),
      'export const a = 1;\n',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'drop.ts'),
      'export const b = 2;\n',
    );
    fs.writeFileSync(path.join(repo, 'src', 'old.ts'), 'export const c = 3;\n');
    git(repo, 'add', '.');
    git(
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'initial',
    );
    const sha = git(repo, 'rev-parse', 'HEAD');

    const clean = await inspectLocalRepository(path.join(repo, 'src'));
    expect(clean).toEqual({
      repoRoot: fs.realpathSync(repo),
      repoKey: 'sample-app',
      baseSha: sha,
      branch: 'main',
      detached: false,
      dirty: false,
      changedPaths: [],
    });

    // Modify, delete, rename, add untracked, plus files that must be skipped
    fs.writeFileSync(
      path.join(repo, 'src', 'keep.ts'),
      'export const a = 99;\n',
    );
    fs.unlinkSync(path.join(repo, 'src', 'drop.ts'));
    git(repo, 'mv', 'src/old.ts', 'src/renamed.ts');
    fs.writeFileSync(
      path.join(repo, 'src', 'new-file.ts'),
      'export const d = 4;\n',
    );
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(repo, '.env.local'), 'SECRET=2\n');
    fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'x\n');
    fs.writeFileSync(
      path.join(repo, 'huge.bin'),
      Buffer.alloc(2 * 1024 * 1024 + 10, 65),
    );
    git(repo, 'checkout', '--detach', sha);
    const dirtyInfo = await inspectLocalRepository(repo);
    expect(dirtyInfo.detached).toBe(true);
    expect(dirtyInfo.branch).toBe('detached-head');
    expect(dirtyInfo.dirty).toBe(true);
    expect(dirtyInfo.changedPaths).toEqual(
      expect.arrayContaining([
        'src/keep.ts',
        'src/drop.ts',
        'src/renamed.ts',
        'src/old.ts',
        'src/new-file.ts',
      ]),
    );
  });

  it('resolves and validates CODEX_HOME', () => {
    const custom = path.join(root, '.codex');
    expect(resolveCodexHome(custom)).toBe(custom);
    expect(() => resolveCodexHome('')).toThrow(/BUG_RCA_CODEX_HOME/);
    expect(() => resolveCodexHome('relative/.codex')).toThrow(
      /BUG_RCA_CODEX_HOME/,
    );
    expect(() => resolveCodexHome('\\\\server\\share\\.codex')).toThrow(
      /BUG_RCA_CODEX_HOME/,
    );
  });
});
