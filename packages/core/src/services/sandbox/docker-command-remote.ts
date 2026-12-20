export interface DockerExecResult {
  stdout: string;
  stderr: string;
}

/** Carry stderr and the exit code so callers can recognize errors such as No such container. */
export class DockerCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stdout: string,
    readonly stderr: string,
    readonly kind:
      'command' | 'transport' | 'timeout' | 'configuration' | 'output_limit',
  ) {
    super(message);
    this.name = 'DockerCommandError';
  }
}

export const NAME_REGEX = /^[A-Za-z0-9._-]+$/;
export const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

export interface DockerCommandOptions {
  stdin?: Buffer;
  timeoutMs: number;
  maxBuffer?: number;
}

export interface DockerCommandRemote {
  readonly dockerBin: string;
  selfCheck(): Promise<void>;
  exec(argv: string[], opts: DockerCommandOptions): Promise<DockerExecResult>;
  execBinary(
    argv: string[],
    opts: DockerCommandOptions,
  ): Promise<{ stdout: Buffer; stderr: string }>;
}
