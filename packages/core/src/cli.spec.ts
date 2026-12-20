import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runLocalCli } from './cli';

jest.setTimeout(60_000);

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

describe('bug-rca CLI', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'rca-cli-test-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('prints help, prints version, and validates arguments', async () => {
    let out = '';
    const stdout = (text: string) => {
      out += text;
    };

    expect(await runLocalCli(['--help'], { stdout })).toBe(0);
    expect(out).toContain('Usage: bug-rca <command>');
    expect(out).toContain('doctor');
    expect(out).toContain('run');

    out = '';
    expect(await runLocalCli([], { stdout })).toBe(1);
    expect(out).toContain('Usage: bug-rca');

    out = '';
    expect(await runLocalCli(['--version'], { stdout })).toBe(0);
    expect(out.trim()).toMatch(/^\d+\.\d+\.\d+/);

    await expect(
      runLocalCli(['--version', '--extra'], { stdout }),
    ).rejects.toThrow(/Unknown or unsupported/);
    await expect(runLocalCli(['unknown'], { stdout })).rejects.toThrow(
      /Unknown command/,
    );
    await expect(
      runLocalCli(['run', '--bogus'], { cwd: root, stdout }),
    ).rejects.toThrow(/Unknown or unsupported/);
    await expect(runLocalCli(['run'], { cwd: root, stdout })).rejects.toThrow(
      /Missing issue description/,
    );

    const emptyFile = path.join(root, 'empty.txt');
    fs.writeFileSync(emptyFile, '   \n');
    await expect(
      runLocalCli(['run', '--issue-file', emptyFile], { cwd: root, stdout }),
    ).rejects.toThrow(/Issue file is empty/);
  });

  it('runs doctor with local CODEX_HOME and ACP adapter checks', async () => {
    const codexHome = path.join(root, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');

    let out = '';
    const code = await runLocalCli(
      ['doctor', '--codex-home', codexHome, '--json'],
      {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        checkDocker: async () => 'fixture',
        stdout: (text) => {
          out += text;
        },
        inspectAcpxAgent: async () => ({
          installed: true,
          detail: 'installed (codex-acp)',
        }),
      },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as {
      ok: boolean;
      agent: string;
      checks: Array<{ name: string; ok: boolean; detail: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.agent).toBe('codex');
    expect(parsed.checks.find((c) => c.name === 'codex-login')?.ok).toBe(true);
    expect(parsed.checks.find((c) => c.name === 'acpx-agent')?.ok).toBe(true);

    let failOut = '';
    const failCode = await runLocalCli(
      ['doctor', '--codex-home', path.join(root, 'missing-codex'), '--json'],
      {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        checkDocker: async () => 'fixture',
        stdout: (text) => {
          failOut += text;
        },
        inspectAcpxAgent: async () => ({
          installed: false,
          detail: 'missing @agentclientprotocol/codex-acp',
        }),
      },
    );
    expect(failCode).toBe(1);
    const failParsed = JSON.parse(failOut) as { ok: boolean };
    expect(failParsed.ok).toBe(false);
  });

  it('pins HEAD for Docker and excludes dirty paths and ambient credentials', async () => {
    const repoDir = path.join(root, 'system-a');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    git(repoDir, 'init', '-b', 'main');
    fs.writeFileSync(path.join(repoDir, 'src', 'app.txt'), 'committed\n');
    git(repoDir, 'add', '.');
    git(
      repoDir,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'initial',
    );
    // Uncommitted local work that must be preserved untouched in repoDir.
    fs.writeFileSync(path.join(repoDir, 'src', 'app.txt'), 'user-dirty\n');

    const analyze = jest
      .fn()
      .mockResolvedValue({ id: 'fixture', status: 'success', evidence: [] });
    let out = '';
    const code = await runLocalCli(
      [
        'run',
        '--repo',
        repoDir,
        '--issue',
        'retry',
        '--archive',
        root,
        '--json',
      ],
      {
        env: { CODEX_HOME: 'private', BUG_RCA_ACPX_IMAGE: 'fixture' },
        stdout: (text) => {
          out += text;
        },
        createAnalyzer: ({ config }) => {
          expect(config).toEqual({
            BUG_RCA_AGENT: 'codex',
            BUG_RCA_ACPX_IMAGE: 'fixture',
          });
          return { analyze };
        },
      },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out).repository.dirty).toBe(true);
    expect(analyze.mock.calls[0][0].bugSnapshot.descriptionText).toBe('retry');
    expect(analyze.mock.calls[0][0].repository.baseSha).toBe(
      git(repoDir, 'rev-parse', 'HEAD'),
    );
    expect(fs.readFileSync(path.join(repoDir, 'src', 'app.txt'), 'utf8')).toBe(
      'user-dirty\n',
    );
  });
  it('reports an unavailable Docker daemon', async () => {
    let out = '';
    expect(
      await runLocalCli(['doctor', '--json'], {
        stdout: (x) => {
          out += x;
        },
        env: { PATH: process.env.PATH },
        checkDocker: async () => {
          throw Error('unavailable');
        },
      }),
    ).toBe(1);
    expect(JSON.parse(out).checks).toContainEqual(
      expect.objectContaining({ name: 'docker', ok: false }),
    );
  });
});
