import { createAnalyzer } from '../../index';
import type { RcaConfigPort } from '../contracts/ports';
import { LocalDockerRemote } from './local-docker-remote';

const configured = (values: Record<string, string> = {}): RcaConfigPort => ({
  get<T>(key: string, fallback?: T) {
    return (values[key] as T | undefined) ?? fallback;
  },
});
const command = (source: string) => [process.execPath, '-e', source];
const opts = { timeoutMs: 5000 };

describe('LocalDockerRemote', () => {
  it('uses only a validated Docker command name', () => {
    expect(new LocalDockerRemote(configured())).toMatchObject({
      dockerBin: 'docker',
    });
    expect(
      new LocalDockerRemote(configured({ BUG_RCA_DOCKER_BIN: ' docker.exe ' }))
        .dockerBin,
    ).toBe('docker.exe');
    for (const name of ['', '../docker', 'docker --flag', 'docker;sh'])
      expect(
        () => new LocalDockerRemote(configured({ BUG_RCA_DOCKER_BIN: name })),
      ).toThrow('BUG_RCA_DOCKER_BIN');
  });

  it('shares a self-check, allows retry on failure, and caches success', async () => {
    const remote = new LocalDockerRemote(configured());
    const exec = jest
      .spyOn(remote, 'exec')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({ stdout: '29.0.0\n', stderr: '' });
    const first = remote.selfCheck();
    expect(remote.selfCheck()).toBe(first);
    await expect(first).rejects.toThrow('unavailable');
    await remote.selfCheck();
    await remote.selfCheck();
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenLastCalledWith(
      ['docker', 'version', '--format', '{{.Server.Version}}'],
      { timeoutMs: 15000 },
    );
  });

  it('passes stdin bytes without shell expansion and keeps binary output intact', async () => {
    const remote = new LocalDockerRemote(configured());
    const input = Buffer.from([0, 10, 13, 255, 26]);
    const echo = command(
      'process.stdin.pipe(process.stdout); process.stderr.write(process.argv[1])',
    );
    const literal = '$(echo unsafe) & literal';
    await expect(
      remote.execBinary([...echo, literal], { ...opts, stdin: input }),
    ).resolves.toEqual({ stdout: input, stderr: literal });
    await expect(
      remote.exec(command("process.stdout.write('你好')"), opts),
    ).resolves.toEqual({ stdout: '你好', stderr: '' });
  });

  it.each([
    [['no-bug-rca-test-docker-binary'], opts, 'configuration', null],
    [
      command(
        "process.stderr.write('daemon unavailable'); process.exitCode = 17",
      ),
      opts,
      'command',
      17,
    ],
    [
      command("process.stdout.write('x'.repeat(10000))"),
      { ...opts, maxBuffer: 10 },
      'output_limit',
      null,
    ],
    [
      command('setInterval(() => {}, 1000)'),
      { timeoutMs: 100 },
      'timeout',
      null,
    ],
  ] as const)(
    'classifies local command errors (%j)',
    async (argv, options, kind, exitCode) => {
      const remote = new LocalDockerRemote(configured());
      await expect(remote.exec([...argv], options)).rejects.toMatchObject({
        name: 'DockerCommandError',
        kind,
        exitCode,
      });
    },
  );
});

it('uses the runner Docker CLI without a separate host', () => {
  expect(createAnalyzer({ archiveRoot: '.' }).analyze).toBeInstanceOf(Function);
});

it.each([
  { BUG_RCA_RUNTIME_BACKEND: 'local-process' },
  { BUG_RCA_DOCKER_MODE: 'ssh' },
  { BUG_RCA_DOCKER_HOST: 'host' },
])('rejects obsolete execution settings %j', (config) => {
  expect(() => createAnalyzer({ archiveRoot: '.', config })).toThrow(/Docker/);
});
