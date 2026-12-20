import { promisify } from 'node:util';
import { execFile, type ExecFileException } from 'node:child_process';
import type { RcaConfigPort } from '../contracts/ports';
import {
  DEFAULT_MAX_BUFFER,
  NAME_REGEX,
  type DockerCommandOptions,
  type DockerCommandRemote,
  DockerCommandError,
  type DockerExecResult,
} from './docker-command-remote';

const run = promisify(execFile);

export class LocalDockerRemote implements DockerCommandRemote {
  readonly dockerBin: string;
  private checked?: Promise<void>;

  constructor(config: RcaConfigPort) {
    this.dockerBin = (
      config.get<string>('BUG_RCA_DOCKER_BIN') ?? 'docker'
    ).trim();
    if (!NAME_REGEX.test(this.dockerBin))
      throw new Error(
        'Invalid BUG_RCA_DOCKER_BIN: set a Docker executable name using letters, digits, dots, underscores or hyphens.',
      );
  }

  selfCheck(): Promise<void> {
    this.checked ??= this.exec(
      [this.dockerBin, 'version', '--format', '{{.Server.Version}}'],
      { timeoutMs: 15_000 },
    )
      .then(() => undefined)
      .catch((error: unknown) => {
        this.checked = undefined;
        throw error;
      });
    return this.checked;
  }

  async exec(
    argv: string[],
    opts: DockerCommandOptions,
  ): Promise<DockerExecResult> {
    const { stdout, stderr } = await this.execBinary(argv, opts);
    return { stdout: stdout.toString('utf8'), stderr };
  }

  async execBinary(
    argv: string[],
    opts: DockerCommandOptions,
  ): Promise<{ stdout: Buffer; stderr: string }> {
    const task = run(argv[0], argv.slice(1), {
      timeout: opts.timeoutMs,
      maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
      windowsHide: true,
      encoding: 'buffer',
    });
    task.child.stdin?.on('error', () => undefined);
    task.child.stdin?.end(opts.stdin);
    try {
      const { stdout, stderr } = await task;
      return { stdout, stderr: stderr.toString('utf8') };
    } catch (cause) {
      const error = cause as ExecFileException & {
        stdout?: Buffer;
        stderr?: Buffer;
      };
      const code = typeof error.code === 'number' ? error.code : null;
      const kind =
        error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          ? 'output_limit'
          : error.killed || error.signal
            ? 'timeout'
            : code === null
              ? 'configuration'
              : 'command';
      const message = {
        output_limit: 'Docker command exceeded its output limit.',
        timeout:
          'Docker command interrupted or timed out after ' +
          opts.timeoutMs +
          ' ms.',
        configuration:
          'Could not start Docker. Check BUG_RCA_DOCKER_BIN and PATH.',
        command:
          'Docker command failed (exit ' +
          code +
          '). Check the daemon and sandbox image.',
      }[kind];
      throw new DockerCommandError(
        message,
        code,
        error.stdout?.toString('utf8') ?? '',
        error.stderr?.toString('utf8') ?? '',
        kind,
      );
    }
  }
}
