import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitCodeService, gitFailureKind } from './git-code.service';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10000,
  }).trim();
}

describe('Git bundle handoff', () => {
  const service = new GitCodeService();
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'rca-git-'));
  });
  afterEach(() =>
    rmSync(root, { force: true, recursive: true, maxRetries: 3 }),
  );
  function fixture() {
    const src = path.join(root, 'repo');
    mkdirSync(src);
    git(src, 'init', '--template=', '-b', 'main');
    const commit = (text: string) => {
      writeFileSync(path.join(src, 'example'), text);
      git(src, 'add', 'example');
      git(
        src,
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-qm',
        text,
      );
      return git(src, 'rev-parse', 'HEAD');
    };
    const baseSha = commit('base');
    git(src, 'branch', 'old');
    const tip = commit('later');
    const gitUrl = path.join(root, 'source.bundle');
    git(src, 'bundle', 'create', gitUrl, '--branches');
    return {
      src,
      tip,
      repo: { repoKey: 'demo', gitUrl, branch: 'main', baseSha },
    };
  }
  it('exports two pins independently without sending later objects or other branches', async () => {
    const { repo, tip } = fixture();
    const outputs = ['one', 'two'].map((name) =>
      path.join(root, name + '.bundle'),
    );
    await Promise.all(
      [repo.baseSha, tip].map((baseSha, i) =>
        service.createBundle({ ...repo, baseSha }, outputs[i]),
      ),
    );
    const dst = path.join(root, 'target');
    git(root, 'init', '--template=', '--bare', dst);
    expect(git(dst, 'bundle', 'list-heads', outputs[0])).toBe(
      repo.baseSha + ' HEAD',
    );
    expect(git(dst, 'bundle', 'list-heads', outputs[1])).toBe(tip + ' HEAD');
    git(dst, 'bundle', 'verify', outputs[0]);
    git(dst, 'bundle', 'unbundle', outputs[0]);
    expect(git(dst, 'show', repo.baseSha + ':example')).toBe('base');
    expect(() => git(dst, 'cat-file', '-e', tip)).toThrow();
    expect(git(dst, 'for-each-ref')).toBe('');
    expect(
      readdirSync(root).filter((n) => n.startsWith('.git-source-')),
    ).toEqual([]);
  }, 30000);
  it('rejects wrong local HEAD and cleans up failed fetches', async () => {
    const { repo, src, tip } = fixture();
    const output = path.join(root, 'out.bundle');
    await expect(
      service.createBundle({ ...repo, gitUrl: src }, output),
    ).rejects.toThrow('does not match baseSha');
    expect(existsSync(output)).toBe(false);
    await expect(
      service.createBundle({ ...repo, branch: 'old', baseSha: tip }, output),
    ).rejects.toThrow(/unavailable|not an ancestor/);
    await expect(
      service.createBundle({ ...repo, branch: 'missing' }, output),
    ).rejects.toThrow(/pinned Git bundle/);
    expect(
      readdirSync(root).filter((n) => n.startsWith('.git-source-')),
    ).toEqual([]);
    expect(git(src, 'rev-parse', 'HEAD')).toBe(tip);
  }, 30000);
  it('rejects shallow history and missing or empty sources', async () => {
    const { repo, src, tip } = fixture();
    const out = path.join(root, 'out.bundle');
    writeFileSync(path.join(src, '.git', 'shallow'), tip + '\n');
    await expect(
      service.createBundle({ ...repo, gitUrl: src, baseSha: tip }, out),
    ).rejects.toThrow('Full Git history');
    await expect(
      service.createBundle(
        { ...repo, gitUrl: path.join(root, 'missing') },
        out,
      ),
    ).rejects.toThrow();
    const empty = path.join(root, 'empty');
    git(root, 'init', '--template=', empty);
    await expect(
      service.createBundle({ ...repo, gitUrl: empty }, out),
    ).rejects.toThrow('pinned Git bundle');
    expect(existsSync(out)).toBe(false);
  });
  it.each([
    { gitUrl: '--upload-pack=foo' },
    { branch: '-test' },
    { branch: 'main:other' },
    { branch: '../other' },
    { baseSha: 'HEAD' },
  ])('rejects unsafe repository input %j', async (bad) => {
    await expect(
      service.createBundle(
        {
          repoKey: 'fixture',
          branch: 'main',
          baseSha: 'a'.repeat(40),
          gitUrl: root,
          ...bad,
        },
        path.join(root, 'bad.bundle'),
      ),
    ).rejects.toThrow(/Expected|Invalid/);
  });
  it.each([
    ['failed to connect', 'transport'],
    ['authentication failed', 'access_denied'],
    ["couldn't find remote ref", 'missing_ref'],
  ])('classifies %s without copying stderr', (stderr, kind) => {
    expect(gitFailureKind({ stderr: stderr + ' token=private' })).toBe(kind);
  });
});
