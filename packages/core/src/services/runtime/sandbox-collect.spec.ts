import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { collectSandboxArtifacts } = jest.requireActual<{
  collectSandboxArtifacts: (workspace: string, repos: string) => void;
}>('./sandbox-collect.cjs');

it('collects the pinned diff and frontend archive using only trusted scripts', () => {
  const workspace = fs.mkdtempSync(path.join(tmpdir(), 'rca-collector-'));
  const repo = path.join(workspace, 'fixture');
  const rca = path.join(workspace, '.rca');
  const transport = path.join(rca, 'runtime', 'transport', randomUUID());
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(transport, { recursive: true });
    fs.mkdirSync(path.join(rca, 'evidence'));
    fs.mkdirSync(
      path.join(rca, 'frontend-observability', path.basename(transport)),
      { recursive: true },
    );
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base\n');
    git('add', 'tracked.txt');
    const sha = git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit-tree',
      git('write-tree'),
      '-m',
      'collector fixture',
    );
    git('update-ref', 'refs/heads/main', sha);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
    fs.writeFileSync(path.join(repo, '.env.local'), 'fixture-private-key\n');
    const marker = path.join(transport, 'untrusted-script-ran');
    fs.writeFileSync(
      path.join(transport, 'frontend-observability.cjs'),
      "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", '')",
    );
    collectSandboxArtifacts(workspace, 'fixture:' + sha);
    const diff = fs.readFileSync(path.join(rca, 'out', 'fixture.diff'), 'utf8');
    expect(diff).toContain('+changed');
    expect(diff).toContain('+untracked');
    expect(diff).not.toContain('fixture-private-key');
    const evidence = path.join(rca, 'evidence');
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(evidence, 'frontend-observability.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({
      scope: 'frontend-browser',
      state: 'not_started',
    });
    expect(
      fs.statSync(path.join(evidence, 'frontend-observability.tar.gz')).size,
    ).toBeGreaterThan(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(() =>
      collectSandboxArtifacts(workspace, '../escape:' + sha),
    ).toThrow('Invalid pinned repository');
  } finally {
    fs.rmSync(workspace, {
      recursive: true,
      force: true,
      maxRetries: 4,
      retryDelay: 50,
    });
  }
}, 15_000);
