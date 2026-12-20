import { execFile } from 'node:child_process';
import path from 'node:path';
import type {
  RunnerInvoker,
  RunnerOperation,
  RunnerOptions,
} from '../src/services/sandbox/sandbox-transport';
const runnerCliPath = path.resolve(
  __dirname,
  '../src/services/runtime/runner-cli.cjs',
);
export class LocalProcessInvoker implements RunnerInvoker {
  constructor(
    private readonly workspace: string,
    private readonly transportRoot: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  execRunner(
    operation: RunnerOperation,
    stdin: Buffer,
    options: RunnerOptions,
  ) {
    return new Promise<{ stdout: string }>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [
          runnerCliPath,
          operation,
          '--workspace',
          this.workspace,
          '--transport-root',
          this.transportRoot,
        ],
        {
          cwd: this.workspace,
          env: this.env,
          windowsHide: true,
          timeout: options.timeoutMs,
          maxBuffer: options.maxBuffer,
          killSignal: 'SIGKILL',
        },
        (error, stdout) => {
          if (error)
            reject(new Error('Local ACP runner command failed: ' + operation));
          else resolve({ stdout });
        },
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(stdin);
    });
  }
}
