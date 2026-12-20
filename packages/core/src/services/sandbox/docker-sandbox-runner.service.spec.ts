import type { RcaConfigPort } from '../contracts/ports';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DockerSandboxRunner,
  HELPER_MEMORY,
  SANDBOX_MEMORY,
  parseMemAvailableGb,
} from './docker-sandbox-runner.service';
import { GitCodeService, execGit } from '../../adapters/git-code.service';
import {
  DockerCommandRemote,
  DockerCommandError,
} from './docker-command-remote';
import { BugRcaTrace } from '../diagnostics/trace';

/** Synthetic SHA independent of any real commit. */
const SHA = 'a'.repeat(40);
const ANALYSIS_ID = '11111111-2222-3333-4444-555555555555';
const SANDBOX = `bug-rca-${ANALYSIS_ID}`;
const SECRET_KEY = 'zhipu-secret-value-123';
const BUNDLE_BYTES = Buffer.from('fake bundle bytes');

const meminfo = (availableKb: number): string =>
  `MemTotal:       32617688 kB\nMemFree:         1234567 kB\nMemAvailable:   ${availableKb} kB\nBuffers:          123456 kB\n`;
const GB_KB = 1024 * 1024;

interface Call {
  argv: string[];
  stdin?: Buffer;
  timeoutMs?: number;
}

type Handler = (argv: string[]) => string | Buffer | Error | undefined;

class FakeRemote {
  selfCheck = jest.fn().mockResolvedValue(undefined);
  readonly dockerBin = 'docker';
  readonly host = 'fake';

  readonly calls: Call[] = [];
  envFile?: Buffer;

  overrides: Handler[] = [];

  async execBinary(
    argv: string[],
    opts: { stdin?: Buffer; timeoutMs?: number },
  ): Promise<{ stdout: Buffer; stderr: string }> {
    this.calls.push({ argv, stdin: opts.stdin, timeoutMs: opts.timeoutMs });
    for (const override of this.overrides) {
      const result = override(argv);
      if (result instanceof Error) throw result;
      if (Buffer.isBuffer(result)) return { stdout: result, stderr: '' };
    }
    throw Error('Unexpected binary read');
  }

  exec(
    argv: string[],
    opts: { stdin?: Buffer; timeoutMs?: number },
  ): Promise<{ stdout: string; stderr: string }> {
    if (argv.includes('--env-file'))
      this.envFile = readFileSync(argv[argv.indexOf('--env-file') + 1]);
    this.calls.push({ argv, stdin: opts.stdin, timeoutMs: opts.timeoutMs });
    for (const override of this.overrides) {
      const result = override(argv);
      if (result instanceof Error) return Promise.reject(result);
      if (typeof result === 'string')
        return Promise.resolve({ stdout: result, stderr: '' });
    }
    const result = defaultReply(argv);
    return result instanceof Error
      ? Promise.reject(result)
      : Promise.resolve({ stdout: result, stderr: '' });
  }

  argvs(): string[][] {
    return this.calls.map((call) => call.argv);
  }

  dockerCalls(sub: string): Call[] {
    return this.calls.filter(
      (call) => call.argv[0] === 'docker' && call.argv[1] === sub,
    );
  }
}

function remoteError(
  stderr: string,
  exitCode: number | null = 1,
  kind: DockerCommandError['kind'] = exitCode === 255 ? 'transport' : 'command',
): DockerCommandError {
  return new DockerCommandError(
    `Remote command failed: ${stderr}`,
    exitCode,
    '',
    stderr,
    kind,
  );
}

function defaultReply(argv: string[]): string | Error {
  const [program, sub] = argv;
  if (sub === 'info') return '';
  if (program !== 'docker') return new Error(`unexpected ${argv.join(' ')}`);
  if (sub === 'ps') return '';
  if (sub === 'image')
    return JSON.stringify(['registry.example/rca@sha256:' + 'c'.repeat(64)]);
  if (sub === 'inspect') {
    return argv.includes('{{.Image}}')
      ? 'sha256:' + 'a'.repeat(64)
      : 'running\n';
  }
  if (sub === 'exec' && argv.some((arg) => arg.includes('runner-cli.cjs')))
    return JSON.stringify({
      ready: true,
      protocol: 1,
      node: 'v24.22.0',
      agent: 'fixture-agent',
      adapter: 'official',
      dependencies: { acpx: '1.0.0' },
      sha256: 'b'.repeat(64),
    });
  if (sub === 'exec' && argv.includes('/workspace/.rca/setup.json')) {
    return JSON.stringify({
      status: 'ready',
      note: '',
      repos: [
        {
          repoKey: 'fixture-app',
          headSha: SHA,
          install: 'ok',
          devServerUrl: 'http://127.0.0.1:5173',
          note: '',
        },
      ],
    });
  }
  return '';
}

describe('DockerSandboxRunner', () => {
  let workspaceRoot: string;
  let remote: FakeRemote;
  let gitCode: { createBundle: jest.Mock };
  let env: Record<string, string | undefined>;

  const buildRunner = (): DockerSandboxRunner => {
    const runner = new DockerSandboxRunner(
      { get: (key: string) => env[key] } as unknown as RcaConfigPort,
      gitCode,
      remote as unknown as DockerCommandRemote,
    );
    Object.assign(runner, { pollIntervalMs: 0 });
    return runner;
  };
  const request = () => ({
    analysisId: ANALYSIS_ID,
    repository: {
      repoKey: 'fixture-app',
      gitUrl: 'https://example.invalid/fixture-app.git',
      branch: 'main',
      baseSha: SHA,
    },
    ttlMs: 20 * 60_000,
  });
  const allArgvText = (): string =>
    remote.calls.map((call) => call.argv.join(' ')).join('\n');

  it('rejects collection without a reliable run repository instead of probing the registry', async () => {
    remote.overrides.push((argv) =>
      argv.includes('/workspace/.rca/setup.json')
        ? JSON.stringify({ status: 'ready', repos: [] })
        : undefined,
    );
    await expect(
      buildRunner().collect(SANDBOX, {
        maxDiffBytes: 10,
        maxEvidenceFiles: 2,
        maxEvidenceBytes: 100,
      }),
    ).rejects.toThrow('Unable to identify the sandbox repository');
    expect(allArgvText()).not.toContain('sandbox-collect.cjs');
  });

  it('prepares a public library seed and accepts setup without a web server', async () => {
    remote.overrides.push((argv) => {
      if (argv.includes('/workspace/.rca/setup.json'))
        return JSON.stringify({
          status: 'ready',
          note: '',
          repos: [
            {
              repoKey: 'dayjs',
              headSha: SHA,
              install: 'ok',
              devServerUrl: null,
              note: 'library case',
            },
          ],
        });
      return undefined;
    });
    const runner = buildRunner();
    const handle = await runner.create({
      ...request(),
      repository: {
        repoKey: 'dayjs',
        gitUrl: 'https://github.com/iamkun/dayjs.git',
        branch: 'dev',
        baseSha: SHA,
      },
    });
    expect(gitCode.createBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        gitUrl: 'https://github.com/iamkun/dayjs.git',
        branch: 'dev',
        baseSha: SHA,
      }),
      expect.stringContaining('dayjs.bundle'),
    );
    expect(handle.setup.repos).toEqual([
      expect.objectContaining({ repoKey: 'dayjs', devServerUrl: null }),
    ]);
    expect(remote.envFile?.toString().includes(`RCA_REPOS=dayjs:${SHA}`)).toBe(
      true,
    );
    await runner.destroy(handle.sandboxId);
  });

  it('stops and preserves incomplete diagnostic resources for operator inspection', async () => {
    const runner = buildRunner();
    await runner.retainDiagnostics(SANDBOX);
    expect(
      existsSync(
        path.join(workspaceRoot, 'retained-diagnostics', `${ANALYSIS_ID}.json`),
      ),
    ).toBe(true);
    expect(remote.argvs()).toContainEqual([
      'docker',
      'stop',
      '--time',
      '5',
      SANDBOX,
    ]);
    expect(
      remote
        .argvs()
        .some(
          (argv) =>
            argv[1] === 'rm' || (argv[1] === 'volume' && argv[2] === 'rm'),
        ),
    ).toBe(false);
    await expect(runner.retainDiagnostics('../escape')).rejects.toThrow();
  });

  it('fails closed if a retention marker cannot be persisted', async () => {
    writeFileSync(path.join(workspaceRoot, 'retained-diagnostics'), 'blocked');
    await expect(buildRunner().retainDiagnostics(SANDBOX)).rejects.toThrow();
    expect(remote.argvs()).toEqual([]);
  });

  beforeEach(() => {
    workspaceRoot = mkdtempSync(path.join(os.tmpdir(), 'rca-runner-'));
    remote = new FakeRemote();
    gitCode = {
      createBundle: jest.fn(async (_repo: unknown, file: string) => {
        writeFileSync(file, BUNDLE_BYTES);
      }),
    };
    env = {
      BUG_RCA_WORKSPACE_DIR: workspaceRoot,
      BUG_RCA_RESOURCE_OWNER: 'runner-test',
      BUG_RCA_AGENT: 'fixture-agent',
      BUG_RCA_ACP_AGENT_COMMAND: JSON.stringify(['fixture', SECRET_KEY]),
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  describe('create', () => {
    it('packages only committed HEAD, even with a dirty detached checkout', async () => {
      const service = new GitCodeService();
      gitCode.createBundle.mockImplementation(
        service.createBundle.bind(service),
      );
      const received = path.join(workspaceRoot, 'received.bundle');
      remote.overrides.push((args) => {
        if (args[1] === 'cp')
          copyFileSync(path.join(args[2], 'fixture-app.bundle'), received);
        return undefined;
      });
      const repo = path.join(workspaceRoot, 'source');
      mkdirSync(repo);
      const git = async (cwd: string, ...args: string[]) =>
        (await execGit(args, { cwd, timeout: 5000 })).stdout.trim();
      await git(repo, 'init', '--quiet', '--template=');
      writeFileSync(path.join(repo, 'sample'), 'committed');
      await git(repo, 'add', 'sample');
      await git(
        repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-qm',
        'fixture',
      );
      const sha = await git(repo, 'rev-parse', 'HEAD');
      await git(repo, 'checkout', '--detach', sha);
      writeFileSync(path.join(repo, 'sample'), 'private');
      writeFileSync(path.join(repo, 'untracked'), 'private');
      const input = request();
      Object.assign(input.repository, {
        gitUrl: repo,
        branch: 'detached-head',
        baseSha: sha,
      });
      remote.overrides.push((args) =>
        args.includes('/workspace/.rca/setup.json')
          ? String(defaultReply(args)).replace(SHA, sha)
          : undefined,
      );
      await buildRunner().create(input);
      const dest = path.join(workspaceRoot, 'dest');
      mkdirSync(dest);
      await git(dest, 'init', '-q', '--template=');
      await git(dest, 'bundle', 'unbundle', received);
      expect(await git(dest, 'show', sha + ':sample')).toBe('committed');
      expect(await git(dest, 'ls-tree', '--name-only', sha)).toBe('sample');
      expect(readFileSync(path.join(repo, 'sample'), 'utf8')).toBe('private');
    });
    it('copies only an explicitly selected login over stdin to volatile storage', async () => {
      env.BUG_RCA_AGENT = 'codex';
      delete env.BUG_RCA_ACP_AGENT_COMMAND;
      env.BUG_RCA_CODEX_HOME = workspaceRoot;
      writeFileSync(path.join(workspaceRoot, 'auth.json'), SECRET_KEY);
      let auth = '';
      remote.overrides.push((args) => {
        if (args[1] === 'exec' && args.includes('-e')) {
          auth = remote.calls.at(-1)?.stdin?.toString() ?? '';
          return '';
        }
        return undefined;
      });
      await buildRunner().create(request());
      expect(auth).toBe(SECRET_KEY);
      expect(allArgvText()).not.toContain(SECRET_KEY);
      expect(remote.envFile?.toString()).toContain(
        'BUG_RCA_CODEX_HOME=/home/node/.codex',
      );
      expect(remote.envFile?.toString()).not.toContain(SECRET_KEY);
    });
    it('rejects host login settings for other agents before Docker', async () => {
      env.BUG_RCA_CODEX_HOME = workspaceRoot;
      await expect(buildRunner().create(request())).rejects.toThrow(
        'BUG_RCA_CODEX_HOME',
      );
      expect(remote.calls).toHaveLength(0);
    });

    it.each([
      ['git.bundle.create', 'transport', null],
      ['docker.start', 'command', 17],
    ] as const)(
      'archives the primary %s failure before cleanup without command output',
      async (operation, kind, exitCode) => {
        const trace = new BugRcaTrace(ANALYSIS_ID, workspaceRoot);
        const events = jest.spyOn(trace, 'event');
        if (operation === 'git.bundle.create') {
          gitCode.createBundle.mockRejectedValueOnce(
            new Error('failed to connect: ' + SECRET_KEY),
          );
        }
        remote.overrides.push((argv) => {
          if (argv[1] === 'start') return remoteError(SECRET_KEY, 17);
          if (argv[1] === 'rm' && argv.includes('-f'))
            return remoteError(SECRET_KEY, 255);
          return undefined;
        });
        await expect(
          trace.run(() => buildRunner().create(request())),
        ).rejects.toThrow();
        const calls = events.mock.calls;
        expect(
          calls.filter(([event]) => event === 'sandbox.start.failed'),
        ).toEqual([['sandbox.start.failed', { operation, kind, exitCode }]]);
        expect(
          calls.slice(
            calls.findIndex(([event]) => event === 'sandbox.start.failed') + 1,
          ),
        ).toContainEqual([
          'span.start',
          expect.objectContaining({ name: 'sandbox.docker.rm' }),
          expect.any(String),
        ]);
        expect(JSON.stringify(calls)).not.toContain(SECRET_KEY);
      },
    );
    const probeMatches = (probe: string, argv: string[]) =>
      probe === 'inspect'
        ? argv[1] === 'inspect' && argv[3] === '{{.State.Status}}'
        : probe === 'setup.json'
          ? argv.includes('/workspace/.rca/setup.json')
          : argv.some((arg) => arg.includes('runner-cli.cjs'));

    it.each([
      ['inspect', 'transport'],
      ['inspect', 'timeout'],
      ['setup.json', 'transport'],
      ['setup.json', 'timeout'],
      ['runner-cli', 'transport'],
      ['runner-cli', 'timeout'],
    ] as const)(
      'recovers %s %s on the original sandbox',
      async (probe, kind) => {
        let attempts = 0;
        remote.overrides.push((argv) => {
          if (probeMatches(probe, argv) && ++attempts === 1)
            return remoteError(
              'Connection timed out',
              kind === 'timeout' ? null : 255,
              kind,
            );
          return undefined;
        });
        await expect(buildRunner().create(request())).resolves.toMatchObject({
          sandboxId: SANDBOX,
        });
        expect(attempts).toBe(2);
        expect(remote.dockerCalls('start')).toHaveLength(1);
        expect(
          remote.dockerCalls('create').filter((c) => c.argv.includes(SANDBOX)),
        ).toHaveLength(1);
        expect(
          remote.dockerCalls('rm').some((c) => c.argv.includes(SANDBOX)),
        ).toBe(false);
      },
    );

    it.each([
      ['inspect', 255, 'configuration'],
      ['inspect', 1, 'command'],
      ['setup.json', 255, 'configuration'],
      ['setup.json', 1, 'command'],
      ['runner-cli', 255, 'configuration'],
      ['runner-cli', 1, 'command'],
    ] as const)(
      'does not retry %s exit %s / %s failures',
      async (probe, exitCode, kind) => {
        let attempts = 0;
        remote.overrides.push((argv) => {
          if (probeMatches(probe, argv)) {
            attempts++;
            return remoteError('Permission denied', exitCode, kind);
          }
          return undefined;
        });
        await expect(buildRunner().create(request())).rejects.toThrow(
          'Permission denied',
        );
        expect(attempts).toBe(1);
        expectDestroyed();
      },
    );

    it.each(['inspect', 'setup.json', 'runner-cli'])(
      'bounds each %s probe and retries by the original setup deadline',
      async (probe) => {
        let now = 1000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        env.BUG_RCA_SETUP_TIMEOUT_MS = '100';
        let attempts = 0;
        remote.overrides.push((argv) => {
          if (probeMatches(probe, argv)) {
            attempts++;
            now += 50;
            return remoteError('Connection timed out', 255);
          }
          return undefined;
        });
        await expect(buildRunner().create(request())).rejects.toThrow(
          /Sandbox setup timed out.*last check/,
        );
        expect(attempts).toBe(2);
        expect(
          remote.calls
            .filter((c) => probeMatches(probe, c.argv))
            .map((c) => c.timeoutMs),
        ).toEqual([100, 50]);
        expectDestroyed();
      },
    );

    it('rejects readiness returned after the original deadline', async () => {
      let now = 1000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      env.BUG_RCA_SETUP_TIMEOUT_MS = '100';
      remote.overrides.push((argv) => {
        if (argv.some((arg) => arg.includes('runner-cli.cjs'))) now += 100;
        return undefined;
      });
      await expect(buildRunner().create(request())).rejects.toThrow(
        /Sandbox setup timed out.*runner not ready/,
      );
      expectDestroyed();
    });

    it('recovers from a transient Docker readiness probe failure without rebuilding the sandbox', async () => {
      let attempts = 0;
      remote.overrides.push((argv) => {
        if (argv.some((arg) => arg.includes('runner-cli.cjs'))) {
          attempts++;
          if (attempts === 1)
            return remoteError('Connection reset by peer', 255);
        }
        return undefined;
      });
      await expect(buildRunner().create(request())).resolves.toMatchObject({
        sandboxId: SANDBOX,
      });
      expect(attempts).toBe(2);
      expect(
        remote.dockerCalls('rm').some((call) => call.argv.includes(SANDBOX)),
      ).toBe(false);
    });

    it('honors the preparation budget and cleans up after repeated readiness probe failures', async () => {
      let now = 1000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      env.BUG_RCA_SETUP_TIMEOUT_MS = '100';
      remote.overrides.push((argv) => {
        if (!argv.some((arg) => arg.includes('runner-cli.cjs')))
          return undefined;
        now += 100;
        return remoteError('Connection reset by peer', 255);
      });
      await expect(buildRunner().create(request())).rejects.toThrow(
        /Sandbox setup timed out.*runner not ready/,
      );
      expect(
        remote.dockerCalls('rm').some((call) => call.argv.includes(SANDBOX)),
      ).toBe(true);
    });
    it('sets the default sandbox image tag and honors an explicit override', async () => {
      await buildRunner().create(request());
      expect(remote.dockerCalls('create').at(-1)?.argv.at(-1)).toBe(
        'bug-rca-sandbox:acpx',
      );
      env.BUG_RCA_ACPX_IMAGE = '  bug-rca-sandbox:acpx-custom  ';
      await buildRunner().create(request());
      expect(remote.dockerCalls('create').at(-1)?.argv.at(-1)).toBe(
        'bug-rca-sandbox:acpx-custom',
      );
    });
    it('lets acpx resolve the named agent in the image without an override', async () => {
      delete env.BUG_RCA_ACP_AGENT_COMMAND;
      await buildRunner().create(request());
      const settings = remote.envFile?.toString('utf8');
      expect(settings).toContain('BUG_RCA_AGENT=fixture-agent');
      expect(settings).not.toContain('BUG_RCA_ACP_AGENT_COMMAND');
    });
    it('returns an ACP sandbox handle after creation', async () => {
      const handle = await buildRunner().create(request());

      expect(handle).toMatchObject({
        sandboxId: SANDBOX,
        workspaceDir: '/workspace',
        setup: {
          repos: [
            expect.objectContaining({ repoKey: 'fixture-app', install: 'ok' }),
          ],
        },
      });
      expect(Object.keys(handle).sort()).toEqual([
        'sandboxId',
        'setup',
        'workspaceDir',
      ]);

      expect(remote.argvs()).toContainEqual([
        'docker',
        'exec',
        '-i',
        SANDBOX,
        'node',
        '/seed/.rca-runner/runner-cli.cjs',
        'probe',
        '--workspace',
        '/workspace',
        '--runtime-modules-dir',
        '/opt/rca/acpx',
      ]);
      expect(gitCode.createBundle).toHaveBeenCalledWith(
        request().repository,
        expect.stringContaining('fixture-app.bundle'),
      );
    });

    it('creates and initializes the workspace volume before preparing the seed and starting the sandbox', async () => {
      await buildRunner().create(request());
      const sequence = remote
        .argvs()
        .map((argv) => (argv[0] === 'docker' ? `docker ${argv[1]}` : argv[0]));
      expect(sequence.slice(0, 10)).toEqual([
        'docker info',
        'docker volume',
        'docker volume',
        'docker run',
        'docker create',
        'docker cp',
        'docker rm',
        'docker create',
        'docker start',
        'docker inspect',
      ]);
    });

    it('sets workspace volume ownership through the isolated initializer', async () => {
      await buildRunner().create(request());
      const [initializer] = remote.dockerCalls('run');
      expect(initializer.stdin).toBeUndefined();
      expect(initializer.argv).toEqual(
        expect.arrayContaining([
          '--rm',
          `bug-rca-volume-init-${ANALYSIS_ID}`,
          '--read-only',
          '--network',
          'none',
          '--cap-drop',
          'ALL',
          '--cap-add',
          'CHOWN',
          `type=volume,src=bug-rca-ws-${ANALYSIS_ID},dst=/run-volume,volume-nocopy`,
        ]),
      );
      expect(initializer.argv.filter((arg) => arg === '--mount')).toHaveLength(
        1,
      );
      expect(initializer.argv).not.toContain('--env-file');
    });

    it('creates a labeled sandbox with a read-only root and seed, tmpfs, no published ports, credentials via a private file, and swap disabled', async () => {
      await buildRunner().create(request());
      const creates = remote.dockerCalls('create');
      const sandboxArgs = creates[1].argv.slice(1);
      expect(sandboxArgs).toEqual([
        'create',
        '--init',
        '--name',
        SANDBOX,
        '--label',
        'devops.bug-rca=1',
        '--label',
        'devops.bug-rca.role=sandbox',
        '--label',
        `devops.bug-rca.analysis-id=${ANALYSIS_ID}`,
        '--label',
        'devops.bug-rca.owner=runner-test',
        '--network',
        'bridge',
        '--read-only',
        '--tmpfs',
        '/tmp:rw,size=1g',
        '--tmpfs',
        '/home/node:rw,size=512m,uid=1000,gid=1000',
        '--mount',
        `type=volume,src=bug-rca-seed-${ANALYSIS_ID},dst=/seed,readonly`,
        '--mount',
        `type=volume,src=bug-rca-ws-${ANALYSIS_ID},dst=/workspace`,
        '--cpus',
        '4',
        '--memory',
        '8g',
        '--memory-swap',
        '8g',
        '--pids-limit',
        '2048',
        '--shm-size',
        '1g',
        '--security-opt',
        'no-new-privileges',
        '--env-file',
        expect.stringMatching(/\.docker-env-/),
        'bug-rca-sandbox:acpx',
      ]);
      expect(sandboxArgs).not.toContain('-p');
      expect(sandboxArgs).not.toContain('--publish');
      expect(sandboxArgs.join(' ')).not.toMatch(
        /bug-rca-pnpm-store|\.pnpm-store/,
      );
      for (const call of creates) {
        const memory = call.argv[call.argv.indexOf('--memory') + 1];
        const swap = call.argv[call.argv.indexOf('--memory-swap') + 1];
        expect(call.argv).toContain('--memory-swap');
        expect(swap).toBe(memory);
        expect(swap).not.toBe('-1');
      }
      expect([SANDBOX_MEMORY, HELPER_MEMORY]).toEqual(['8g', '64m']);
      const helperArgs = creates[0].argv;
      expect(helperArgs).toEqual(
        expect.arrayContaining([
          '--name',
          `bug-rca-seedload-${ANALYSIS_ID}`,
          '--entrypoint',
          '/bin/true',
        ]),
      );
      expect(remote.dockerCalls('volume').map((call) => call.argv)).toEqual([
        [
          'docker',
          'volume',
          'create',
          '--label',
          'devops.bug-rca=1',
          '--label',
          'devops.bug-rca.role=sandbox',
          '--label',
          `devops.bug-rca.analysis-id=${ANALYSIS_ID}`,
          '--label',
          'devops.bug-rca.owner=runner-test',
          `bug-rca-seed-${ANALYSIS_ID}`,
        ],
        [
          'docker',
          'volume',
          'create',
          '--label',
          'devops.bug-rca=1',
          '--label',
          'devops.bug-rca.role=sandbox',
          '--label',
          `devops.bug-rca.analysis-id=${ANALYSIS_ID}`,
          '--label',
          'devops.bug-rca.owner=runner-test',
          `bug-rca-ws-${ANALYSIS_ID}`,
        ],
      ]);
    });

    it('cleans staging and never starts the sandbox after a failed Docker copy', async () => {
      let directory = '';
      remote.overrides.push((args) => {
        if (args[1] !== 'cp') return undefined;
        directory = args[2];
        return remoteError('copy failed', 1);
      });
      await expect(buildRunner().create(request())).rejects.toThrow(
        /copy failed/,
      );
      expect(directory).not.toBe('');
      expect(existsSync(directory)).toBe(false);
      expect(remote.dockerCalls('start')).toHaveLength(0);
    });
    it('copies only the verified bundle and runtime files, then removes staging', async () => {
      let directory = '';
      remote.overrides.push((args) => {
        if (args[1] !== 'cp') return undefined;
        directory = args[2];
        expect(directory.endsWith(path.sep + '.')).toBe(true);
        expect(readdirSync(directory).sort()).toEqual([
          '.rca-runner',
          'fixture-app.bundle',
        ]);
        expect(
          readFileSync(path.join(directory, 'fixture-app.bundle')),
        ).toEqual(BUNDLE_BYTES);
        const files = readdirSync(path.join(directory, '.rca-runner'));
        expect(files).toEqual(
          expect.arrayContaining(['runner-cli.cjs', 'sandbox-monitor.cjs']),
        );
        expect(files.every((file) => file.endsWith('.cjs'))).toBe(true);
        return '';
      });
      await buildRunner().create(request());
      const cp = remote.dockerCalls('cp')[0];
      expect(cp.argv).toEqual([
        'docker',
        'cp',
        directory,
        'bug-rca-seedload-' + ANALYSIS_ID + ':/seed',
      ]);
      expect(cp.stdin).toBeUndefined();
      expect(existsSync(directory)).toBe(false);
      const envFile = remote.envFile?.toString('utf8') ?? '';
      expect(envFile.split('\n').filter(Boolean)).toEqual([
        `RCA_REPOS=fixture-app:${SHA}`,
        `RCA_SEED_SHA256=${createHash('sha256').update(BUNDLE_BYTES).digest('hex')}`,
        'RCA_TTL_SEC=1200',
        'BUG_RCA_AGENT=fixture-agent',
        `BUG_RCA_ACP_AGENT_COMMAND=${env.BUG_RCA_ACP_AGENT_COMMAND}`,
      ]);
    });

    it('passes secrets through a private file and keeps them out of local and remote arguments', async () => {
      await buildRunner().create(request());
      const text = allArgvText();
      expect(text).not.toContain(SECRET_KEY);
    });

    it('rejects missing model credentials before any remote operation', async () => {
      const fetch = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(Error('External fetch forbidden'));
      env = {};
      await expect(buildRunner().create(request())).rejects.toThrow(
        'BUG_RCA_AGENT',
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(remote.calls).toHaveLength(0);
    });

    it.each([
      ['BUG_RCA_AGENT', '../bad'],
      ['BUG_RCA_AGENT', 'bad --option'],
      ['COPILOT_GITHUB_TOKEN', 'ghs_scoped'],
    ])('rejects invalid %s before Docker calls', async (name, value) => {
      Object.assign(env, { BUG_RCA_AGENT: 'fixture-agent', [name]: value });
      await expect(buildRunner().create(request())).rejects.toThrow(name);
      expect(remote.calls).toHaveLength(0);
    });

    it('forwards COPILOT_GITHUB_TOKEN via env-file only for copilot without leaking into argv', async () => {
      env.BUG_RCA_AGENT = 'copilot';
      env.COPILOT_GITHUB_TOKEN = 'ghs_scoped_fixture';
      await buildRunner().create(request());
      const envFile = remote.envFile?.toString('utf8') ?? '';
      expect(envFile.split('\n').filter(Boolean)).toEqual([
        `RCA_REPOS=fixture-app:${SHA}`,
        `RCA_SEED_SHA256=${createHash('sha256').update(BUNDLE_BYTES).digest('hex')}`,
        'RCA_TTL_SEC=1200',
        'BUG_RCA_AGENT=copilot',
        `BUG_RCA_ACP_AGENT_COMMAND=${env.BUG_RCA_ACP_AGENT_COMMAND}`,
        'COPILOT_GITHUB_TOKEN=ghs_scoped_fixture',
      ]);
      expect(allArgvText()).not.toContain('ghs_scoped_fixture');
    });
    it('uses the local filesystem for Docker disk admission with a Docker Desktop fallback', async () => {
      env.BUG_RCA_MIN_FREE_GB = '1000000000000';
      remote.overrides.push((argv) =>
        argv[1] === 'info'
          ? path.join(workspaceRoot, 'missing-docker-root') + '\n'
          : undefined,
      );
      await expect(buildRunner().create(request())).rejects.toThrow(
        'Local Docker disk',
      );
      expect(remote.argvs()).toEqual([
        ['docker', 'info', '--format', '{{.DockerRootDir}}'],
      ]);
    });

    it.each(['win32', 'linux'] as const)(
      'uses a private Docker env-file on %s and removes it after create',
      async (platform) => {
        const originalPlatform = Object.getOwnPropertyDescriptor(
          process,
          'platform',
        )!;
        Object.defineProperty(process, 'platform', {
          ...originalPlatform,
          value: platform,
        });
        try {
          env.BUG_RCA_MIN_FREE_GB = '0.001';
          const read = fsPromises.readFile;
          jest
            .spyOn(fsPromises, 'readFile')
            .mockImplementation((...args) =>
              args[0] === '/proc/meminfo' ? Promise.resolve('') : read(...args),
            );
          const memory = jest
            .spyOn(os, 'freemem')
            .mockReturnValue(4 * 1024 ** 3);
          let file: string | undefined;
          let fileContents: string | undefined;
          remote.overrides.push((argv) => {
            if (argv[1] === 'info') return workspaceRoot + '\n';
            if (argv[1] === 'create' && argv.includes(SANDBOX)) {
              file = argv[argv.indexOf('--env-file') + 1];
              fileContents = readFileSync(file, 'utf8');
            }
          });
          await expect(buildRunner().create(request())).rejects.toThrow(
            '5 GiB',
          );
          memory.mockReturnValue(6 * 1024 ** 3);
          await expect(buildRunner().create(request())).resolves.toMatchObject({
            sandboxId: SANDBOX,
          });
          expect(
            remote.argvs().some(([cmd]) => cmd === 'df' || cmd === 'cat'),
          ).toBe(false);
          expect(fileContents).toContain(
            `BUG_RCA_ACP_AGENT_COMMAND=${env.BUG_RCA_ACP_AGENT_COMMAND}`,
          );
          expect(file).not.toBe('/dev/stdin');
          expect(existsSync(file!)).toBe(false);
          expect(remote.dockerCalls('create')[1].stdin).toBeUndefined();
          expect(allArgvText()).not.toContain(SECRET_KEY);
        } finally {
          Object.defineProperty(process, 'platform', originalPlatform);
        }
      },
    );

    it('sets configurable CPU and equal memory/swap limits', () => {
      env.BUG_RCA_SANDBOX_CPUS = '2.5';
      env.BUG_RCA_SANDBOX_MEMORY = '768M';
      const args = buildRunner().sandboxCreateArgs(ANALYSIS_ID);
      expect(args[args.indexOf('--cpus') + 1]).toBe('2.5');
      expect(args[args.indexOf('--memory') + 1]).toBe('768m');
      expect(args[args.indexOf('--memory-swap') + 1]).toBe('768m');
    });

    it.each([
      ['BUG_RCA_SANDBOX_CPUS', 'Infinity'],
      ['BUG_RCA_SANDBOX_CPUS', '0'],
      ['BUG_RCA_SANDBOX_CPUS', '65'],
      ['BUG_RCA_SANDBOX_MEMORY', '0g'],
      ['BUG_RCA_SANDBOX_MEMORY', '1tb'],
    ])('rejects %s=%s before provisioning', async (name, value) => {
      env[name] = value;
      await expect(buildRunner().create(request())).rejects.toThrow(name);
      expect(remote.calls).toHaveLength(0);
    });

    it('rejects newlines in environment values and cleans up', async () => {
      env.BUG_RCA_ACP_AGENT_COMMAND = 'line1\nline2';
      await expect(buildRunner().create(request())).rejects.toThrow(
        /Sandbox environment variable BUG_RCA_ACP_AGENT_COMMAND contains a newline/,
      );
      expect(remote.dockerCalls('create')).toHaveLength(0);
      expect(existsSync(path.join(workspaceRoot, ANALYSIS_ID))).toBe(false);
    });

    it('aborts when bundle list-heads disagrees with baseSha', async () => {
      gitCode.createBundle.mockRejectedValueOnce(
        new Error('Seed bundle ref does not match baseSha'),
      );
      await expect(buildRunner().create(request())).rejects.toThrow(
        /Seed bundle ref does not match baseSha/,
      );
      // No volumes were created. Cleanup attempts are idempotent.
      expect(
        remote
          .dockerCalls('volume')
          .filter((call) => call.argv[2] === 'create'),
      ).toHaveLength(0);
    });

    it('includes the tail of the Docker logs and cleans up if the container exits before readiness', async () => {
      remote.overrides.push((argv) => {
        if (argv[1] === 'inspect' && argv[3] === '{{.State.Status}}')
          return 'exited\n';
        if (argv[1] === 'logs') return 'Seed bundle sha256 mismatch\n';
        return undefined;
      });
      await expect(buildRunner().create(request())).rejects.toThrow(
        /Sandbox container exited before becoming ready \(status exited\): log tail: Seed bundle sha256 mismatch/,
      );
      expect(remote.argvs()).toContainEqual([
        'docker',
        'logs',
        '--tail',
        '50',
        SANDBOX,
      ]);
      expectDestroyed();
    });

    it('fails and cleans up when setup.json reports failure', async () => {
      remote.overrides.push((argv) =>
        argv.includes('/workspace/.rca/setup.json')
          ? JSON.stringify({
              status: 'failed',
              note: 'checkout failed',
              repos: [],
            })
          : undefined,
      );
      await expect(buildRunner().create(request())).rejects.toThrow(
        'Sandbox setup failed: checkout failed',
      );
      expectDestroyed();
    });

    it('cleans up before reporting a readiness timeout', async () => {
      let now = 1000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      env.BUG_RCA_SETUP_TIMEOUT_MS = '100';
      remote.overrides.push((argv) => {
        if (!argv.includes('/workspace/.rca/setup.json')) return undefined;
        now += 100;
        return remoteError(
          'cat: /workspace/.rca/setup.json: No such file or directory',
        );
      });
      await expect(buildRunner().create(request())).rejects.toThrow(
        /Sandbox setup timed out.*setup\.json not ready/,
      );
      expectDestroyed();
    });

    it('cleans up and gives environment guidance when the ACP readiness check fails', async () => {
      remote.overrides.push((argv) =>
        argv.some((arg) => arg.includes('runner-cli.cjs'))
          ? remoteError('Permission denied')
          : undefined,
      );
      await expect(buildRunner().create(request())).rejects.toThrow(
        /Sandbox creation failed.*Permission denied/,
      );
      expectDestroyed();
    });

    it.each([
      [{ analysisId: 'bad id;rm' }, /Invalid analysisId/],
      [
        { repository: { ...request().repository, repoKey: '../unsafe' } },
        /Invalid repository key/,
      ],
      [
        { repository: { ...request().repository, baseSha: 'A'.repeat(40) } },
        /Invalid baseSha/,
      ],
      [{ ttlMs: 1000 }, /Invalid sandbox TTL/],
    ])(
      'rejects request %j before contacting the host',
      async (override, message) => {
        await expect(
          buildRunner().create({ ...request(), ...override } as never),
        ).rejects.toThrow(message);
        expect(remote.calls).toHaveLength(0);
      },
    );

    function expectDestroyed(): void {
      expect(remote.argvs()).toContainEqual([
        'docker',
        'rm',
        '-f',
        SANDBOX,
        `bug-rca-seedload-${ANALYSIS_ID}`,
        `bug-rca-volume-init-${ANALYSIS_ID}`,
      ]);
      expect(remote.argvs()).toContainEqual([
        'docker',
        'volume',
        'rm',
        `bug-rca-seed-${ANALYSIS_ID}`,
        `bug-rca-ws-${ANALYSIS_ID}`,
      ]);
      expect(existsSync(path.join(workspaceRoot, ANALYSIS_ID))).toBe(false);
    }
  });

  describe('destroy', () => {
    it('treats missing containers and volumes as successful deletion and removes the local directory', async () => {
      mkdirSync(path.join(workspaceRoot, ANALYSIS_ID, 'seed'), {
        recursive: true,
      });
      remote.overrides.push((argv) => {
        if (argv[1] === 'rm')
          return remoteError(
            `Error response from daemon: No such container: ${SANDBOX}\nError response from daemon: No such container: bug-rca-seedload-${ANALYSIS_ID}`,
          );
        if (argv[1] === 'volume')
          return remoteError(
            `Error response from daemon: get bug-rca-seed-${ANALYSIS_ID}: no such volume`,
          );
        return undefined;
      });
      const runner = buildRunner();
      await expect(runner.destroy(SANDBOX)).resolves.toBeUndefined();
      await expect(runner.destroy(SANDBOX)).resolves.toBeUndefined();
      expect(existsSync(path.join(workspaceRoot, ANALYSIS_ID))).toBe(false);
    });

    it('propagates other deletion errors', async () => {
      remote.overrides.push((argv) =>
        argv[1] === 'rm'
          ? remoteError('Cannot connect to the Docker daemon')
          : undefined,
      );
      await expect(buildRunner().destroy(SANDBOX)).rejects.toThrow(
        /Cannot connect to the Docker daemon/,
      );
    });

    it.each(['other-app', 'bug-rca-', 'bug-rca-../x', 'bug-rca-a;b'])(
      'rejects invalid sandboxId %s before contacting the host',
      async (id) => {
        await expect(buildRunner().destroy(id)).rejects.toThrow(
          /Invalid sandboxId/,
        );
        expect(remote.calls).toHaveLength(0);
      },
    );
  });

  describe('status', () => {
    it.each([
      ['running', 'running'],
      ['created', 'starting'],
      ['restarting', 'starting'],
      ['exited', 'exited'],
      ['dead', 'exited'],
    ])('maps Docker status %s to %s', async (dockerStatus, expected) => {
      remote.overrides.push((argv) =>
        argv[1] === 'inspect' ? `${dockerStatus}\n` : undefined,
      );
      await expect(buildRunner().status(SANDBOX)).resolves.toBe(expected);
    });

    it('reports missing containers and propagates other errors', async () => {
      remote.overrides.push(() =>
        remoteError(`Error: No such object: ${SANDBOX}`),
      );
      await expect(buildRunner().status(SANDBOX)).resolves.toBe('missing');
      remote.overrides.unshift(() => remoteError('permission denied'));
      await expect(buildRunner().status(SANDBOX)).rejects.toThrow(
        /permission denied/,
      );
    });
  });

  describe('collect', () => {
    const limits = {
      maxDiffBytes: 10,
      maxEvidenceFiles: 2,
      maxEvidenceBytes: 100,
    };

    function stubCollect(
      diffSize: number,
      listing: string,
      files: Record<string, Buffer>,
    ): void {
      remote.overrides.push((argv) => {
        if (argv[1] !== 'exec') return undefined;
        if (argv[3] === 'rca-collect') return '';
        if (argv[3] === 'stat') return `${diffSize}\n`;
        if (argv[3] === 'head')
          return 'x'.repeat(Math.min(diffSize, Number(argv[5])));
        if (argv[3] === 'find') return listing;
        if (argv[3] === 'cat') {
          const name = path.posix.basename(argv[4]);
          return files[name];
        }
        return undefined;
      });
    }

    it('archives the report attachment first within the evidence limit', async () => {
      const appendix = Buffer.from('# Receipts\n');
      stubCollect(0, `4 a.txt\n${appendix.length} execution-receipts.md\n`, {
        'a.txt': Buffer.from('note'),
        'execution-receipts.md': appendix,
      });
      const result = await buildRunner().collect(SANDBOX, {
        ...limits,
        maxEvidenceFiles: 1,
      });
      expect(result.evidence).toEqual([
        expect.objectContaining({
          name: 'execution-receipts.md',
          mime: 'text/markdown',
          content: appendix,
        }),
      ]);
      expect(result.collection?.complete).toBe(false);
    });

    it.each([
      ['does not truncate at the limit', 10, false],
      ['truncates one byte above the limit', 11, true],
    ])('captures a diff that %s', async (_label, size, truncated) => {
      stubCollect(size, '', {});
      const artifacts = await buildRunner().collect(SANDBOX, limits);
      expect(artifacts.diffs).toEqual([
        {
          repoKey: 'fixture-app',
          diff: 'x'.repeat(Math.min(size, 10)),
          truncated,
          bytes: size,
        },
      ]);
      expect(remote.argvs()).toContainEqual([
        'docker',
        'exec',
        SANDBOX,
        'head',
        '-c',
        '10',
        '/workspace/.rca/out/fixture-app.diff',
      ]);
    });

    it('sorts evidence by name, skips invalid names and exceeded limits, and reads binary data intact', async () => {
      const a = Buffer.from('a'.repeat(40));
      const b = Buffer.from('b'.repeat(70));
      const c = Buffer.from('c'.repeat(30));
      const d = Buffer.from('d'.repeat(10));
      stubCollect(
        1,
        [
          '40 a.png',
          '70 b.png',
          '30 c.json',
          '10 d.png',
          '5 ../evil.png',
          '5 名字.png',
        ].join('\n'),
        {
          'a.png': a,
          'b.png': b,
          'c.json': c,
          'd.png': d,
        },
      );
      const artifacts = await buildRunner().collect(SANDBOX, limits);
      expect(
        artifacts.evidence.map((item) => [item.name, item.mime, item.bytes]),
      ).toEqual([
        ['a.png', 'image/png', 40],
        ['c.json', 'application/json', 30],
      ]);
      expect(artifacts.evidence[0].content.equals(a)).toBe(true);
      expect(artifacts.collection).toMatchObject({ complete: false });
      expect(remote.argvs()).toContainEqual([
        'docker',
        'exec',
        SANDBOX,
        'find',
        '/workspace/.rca/evidence',
        '-maxdepth',
        '1',
        '-type',
        'f',
        '-printf',
        '%s %f\\n',
      ]);
      expect(allArgvText()).not.toContain('evil');
    });
    it('transfers the complete frontend bundle with its actual MIME type', async () => {
      const archive = Buffer.from([0x1f, 0x8b, 0xff, 0x00, 0xfe, 0x0a]);
      stubCollect(0, `${archive.length} frontend-observability.tar.gz`, {
        'frontend-observability.tar.gz': archive,
      });
      const artifacts = await buildRunner().collect(SANDBOX, limits);
      expect(artifacts.evidence).toEqual([
        {
          name: 'frontend-observability.tar.gz',
          mime: 'application/gzip',
          bytes: archive.length,
          content: archive,
        },
      ]);
      expect(artifacts.collection).toEqual({ complete: true, warnings: [] });
    });

    it.each([
      ['not_started', 'not_started', true],
      ['finalized', 'finalized', false],
      ['partial', 'partial', true],
      ['invalid', 'partial', true],
    ])(
      'keeps frontend coverage %s separate from transfer completeness',
      async (state, expected, warns) => {
        const summary = Buffer.from(
          JSON.stringify({ scope: 'frontend-browser', state }),
        );
        stubCollect(0, `${summary.length} frontend-observability.json`, {
          'frontend-observability.json': summary,
        });
        const artifacts = await buildRunner().collect(SANDBOX, limits);
        expect(artifacts.collection).toMatchObject({
          complete: true,
          frontendState: expected,
        });
        expect(Boolean(artifacts.collection?.warnings.length)).toBe(warns);
      },
    );

    it('retains the sandbox when transferred bytes differ from the listing', async () => {
      stubCollect(0, '10 trace.zip', { 'trace.zip': Buffer.from('partial') });
      const artifacts = await buildRunner().collect(SANDBOX, limits);
      expect(artifacts.collection).toMatchObject({ complete: false });
      expect(artifacts.collection?.warnings.join(' ')).toContain(
        'Transferred size',
      );
    });
    it('retries a transient read once and archives the original bytes', async () => {
      let reads = 0;
      remote.overrides.push((argv) => {
        if (
          argv[3] === 'cat' &&
          argv[4].endsWith('/report.md') &&
          ++reads === 1
        )
          return new DockerCommandError(
            'SECRET transport details',
            255,
            'SECRET',
            'SECRET',
            'transport',
          );
        return undefined;
      });
      stubCollect(0, '2 report.md', { 'report.md': Buffer.from('ok') });
      const result = await buildRunner().collect(SANDBOX, limits);
      expect(reads).toBe(2);
      expect(new TextDecoder().decode(result.evidence[0].content)).toBe('ok');
      expect(result.collection?.warnings.join()).toContain('transport');
      expect(result.collection?.warnings.join()).not.toContain('SECRET');
    });
    it.each(['transport', 'timeout', 'configuration', 'output_limit'] as const)(
      'records safe failure metadata and bounds retries for %s',
      async (kind) => {
        let reads = 0;
        remote.overrides.push((argv) => {
          if (argv[3] === 'cat' && argv[4].endsWith('/report.md')) {
            reads++;
            return new DockerCommandError(
              'SECRET',
              255,
              'SECRET',
              'SECRET',
              kind,
            );
          }
          return undefined;
        });
        stubCollect(0, '2 report.md', {});
        await expect(
          buildRunner().collect(SANDBOX, limits),
        ).rejects.toMatchObject({
          operation: 'download',
          kind,
          file: 'report.md',
          exitCode: 255,
        });
        expect(reads).toBe(['transport', 'timeout'].includes(kind) ? 2 : 1);
      },
    );
    it('does not begin downloads after the collection deadline', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(0);
      remote.overrides.push((argv) => {
        if (argv[3] === 'find') now.mockReturnValue(180_000);
        return undefined;
      });
      stubCollect(0, '2 report.md', { 'report.md': Buffer.from('ok') });
      try {
        await expect(
          buildRunner().collect(SANDBOX, limits),
        ).rejects.toMatchObject({
          operation: 'deadline',
          kind: 'timeout',
          file: 'report.md',
        });
        expect(
          remote
            .argvs()
            .some(
              (argv) => argv[3] === 'cat' && argv[4].endsWith('/report.md'),
            ),
        ).toBe(false);
      } finally {
        now.mockRestore();
      }
    });
    it('rejects binary data that exceeds the budget despite an understated remote listing', async () => {
      stubCollect(0, '3 trace.zip', {
        'trace.zip': Buffer.from([0xff, 0x00, 0xfe, 0x1f, 0x8b, 0x0a]),
      });
      await expect(
        buildRunner().collect(SANDBOX, { ...limits, maxEvidenceBytes: 5 }),
      ).rejects.toThrow('Evidence size exceeded the transfer budget');
    });
  });

  describe('parsing representative command output', () => {
    it('reads MemAvailable from meminfo', () => {
      expect(parseMemAvailableGb(meminfo(20 * GB_KB))).toBe(20);
      expect(parseMemAvailableGb('MemTotal: 1 kB\n')).toBeNull();
    });
  });
});
