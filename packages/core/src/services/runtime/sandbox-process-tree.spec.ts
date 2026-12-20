import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';

const runtime = readFileSync(
  path.join(__dirname, 'sandbox-process-tree.cjs'),
  'utf8',
);
const monitorPath = '/seed/.rca-runner/sandbox-monitor.cjs';

describe('owned sandbox process cleanup', () => {
  it('retains detached descendants after ACP adapter exits and rejects reused observed PIDs', () => {
    const invocation = 'b'.repeat(36),
      dir = '/workspace/.rca/runtime/transport/' + invocation;
    const rows = new Map([
      [10, { ppid: 1, state: 'S', start: '100', marker: '' }],
      [41, { ppid: 1, state: 'S', start: '410', marker: invocation }],
      [42, { ppid: 41, state: 'S', start: '420', marker: '' }],
      [44, { ppid: 42, state: 'S', start: '440', marker: '' }],
      [50, { ppid: 1, state: 'S', start: '500', marker: 'other-task' }],
    ]);
    let captured: unknown;
    let pending: unknown;
    const kill = jest.fn((pid: number, signal: string) => {
      rows.get(pid)!.state = signal === 'SIGKILL' ? 'Z' : 'T';
    });
    const files = {
      readdirSync: () => [...rows.keys()].map(String),
      writeFileSync: (file: string, value: string) => {
        if (file.endsWith('owned-processes.json.99.tmp'))
          pending = JSON.parse(value);
      },
      existsSync: () => captured !== undefined,
      renameSync: () => {
        captured = pending;
      },
      readFileSync: (file: string) => {
        if (file.endsWith('monitor.pid')) return '10';
        if (file.endsWith('owned-processes.json')) {
          if (!captured) throw Error('missing');
          return JSON.stringify(captured);
        }
        const pid = Number(file.split('/')[2]),
          row = rows.get(pid)!;
        if (file.endsWith('cmdline'))
          return 'node\0' + monitorPath + '\0' + dir + '\0';
        if (file.endsWith('environ'))
          return Buffer.from('BUG_RCA_INVOCATION_ID=' + row.marker + '\0');
        return (
          pid +
          ' (adapter) ' +
          [
            row.state,
            String(row.ppid),
            String(pid),
            ...Array<string>(16).fill('0'),
            row.start,
          ].join(' ')
        );
      },
    };
    const mod = {
      exports: {} as {
        captureOwned: (d: string) => unknown;
        recordOwned: (directory: string, pid: number) => void;
        freezeOwned: (d: string) => { pid: number; start: string }[];
        reapOwned: (p: { pid: number; start: string }[]) => void;
      },
    };
    runInNewContext(runtime, {
      require: (name: string) => (name === 'node:fs' ? files : path.posix),
      module: mod,
      process: { pid: 99, kill, platform: 'linux' },
      __dirname: '/seed/.rca-runner',
      Buffer,
      Atomics,
      Int32Array,
      SharedArrayBuffer,
    });
    mod.exports.recordOwned(dir, 42);
    mod.exports.captureOwned(dir);
    expect(kill).not.toHaveBeenCalled();
    rows.get(41)!.state = 'Z';
    rows.get(42)!.start = '999';
    rows.get(42)!.ppid = 1;
    rows.get(42)!.marker = 'other-task';
    rows.get(44)!.ppid = 1;
    const owned = mod.exports.freezeOwned(dir);
    mod.exports.reapOwned(owned);
    expect(kill).toHaveBeenCalledWith(44, 'SIGSTOP');
    expect(kill).toHaveBeenCalledWith(44, 'SIGKILL');
    expect(kill.mock.calls.some(([pid]) => [42, 50, 10].includes(pid))).toBe(
      false,
    );
  });
  it.each([false, true])(
    'kills detached invocation children without touching other tasks or reused PIDs (reuse=%s)',
    (reuse) => {
      const invocation = 'a'.repeat(36),
        dir = '/workspace/.rca/runtime/transport/' + invocation;
      const rows = new Map([
        [10, { ppid: 1, state: 'S', start: '100', marker: '' }],
        [11, { ppid: 10, state: 'S', start: '110', marker: '' }],
        // A tool already reparented to init, with its own process group.
        [12, { ppid: 1, state: 'S', start: '120', marker: invocation }],
        [
          13,
          { ppid: 1, state: 'S', start: '130', marker: 'another-invocation' },
        ],
        [14, { ppid: 12, state: 'S', start: '140', marker: '' }],
      ]);
      const kill = jest.fn((pid: number, signal: string) => {
        const row = rows.get(pid)!;
        row.state = signal === 'SIGKILL' ? 'Z' : 'T';
      });
      const files = {
        readdirSync: () => [...rows.keys()].map(String),
        writeFileSync: jest.fn(),
        renameSync: jest.fn(),
        readFileSync: (file: string) => {
          if (file.endsWith('monitor.pid')) return '10';
          const pid = Number(file.split('/')[2]),
            row = rows.get(pid)!;
          if (file.endsWith('cmdline'))
            return 'node\0' + monitorPath + '\0' + dir + '\0';
          if (file.endsWith('environ'))
            return Buffer.from(
              'OTHER=value\0BUG_RCA_INVOCATION_ID=' + row.marker + '\0',
            );
          const fields = [
            row.state,
            String(row.ppid),
            String(pid),
            ...Array<string>(16).fill('0'),
            row.start,
          ];
          return pid + ' (process (with spaces)) ' + fields.join(' ');
        },
      };
      const moduleObject = {
        exports: {} as {
          freezeOwned: (directory: string) => { pid: number; start: string }[];
          reapOwned: (owned: { pid: number; start: string }[]) => void;
        },
      };
      runInNewContext(runtime, {
        require: (name: string) => (name === 'node:fs' ? files : path.posix),
        module: moduleObject,
        process: { pid: 99, kill, platform: 'linux' },
        __dirname: '/seed/.rca-runner',
        Buffer,
        Atomics,
        Int32Array,
        SharedArrayBuffer,
      });
      const owned = moduleObject.exports.freezeOwned(dir);
      expect(owned.map((p) => p.pid)).toEqual([11, 12, 14]);
      expect(kill.mock.calls).toEqual([
        [11, 'SIGSTOP'],
        [12, 'SIGSTOP'],
        [14, 'SIGSTOP'],
      ]);
      if (reuse) rows.get(11)!.start = 'new-process';
      moduleObject.exports.reapOwned(owned);
      expect(kill).toHaveBeenCalledWith(12, 'SIGKILL');
      expect(kill).toHaveBeenCalledWith(14, 'SIGKILL');
      if (reuse) expect(kill).not.toHaveBeenCalledWith(11, 'SIGKILL');
      else expect(kill).toHaveBeenCalledWith(11, 'SIGKILL');
      expect(kill).not.toHaveBeenCalledWith(10, expect.anything());
      expect(kill).not.toHaveBeenCalledWith(13, expect.anything());
      expect(files.writeFileSync).toHaveBeenCalledWith(
        dir + '/owned-processes.json.99.tmp',
        expect.any(String),
        { mode: 0o600 },
      );
    },
  );

  it('terminates a real multi-process parent/child tree inside the Linux runtime', async () => {
    if (process.platform !== 'linux') return;
    const realTree = createRequire(__filename)(
      './sandbox-process-tree.cjs',
    ) as {
      recordOwned: (dir: string, pid: number) => void;
      freezeOwned: (dir: string) => unknown;
      reapOwned: (owned: unknown) => void;
    };
    const invId = 'd'.repeat(36);
    const root = mkdtempSync(path.join(tmpdir(), 'rca-real-tree-'));
    const invDir = path.join(root, invId);
    mkdirSync(invDir, { recursive: true });
    let parentPid = 0;
    let childPid = 0;
    try {
      const childScript = [
        "const { spawn } = require('node:child_process');",
        'const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'console.log(JSON.stringify({ parentPid: process.pid, childPid: grand.pid }));',
        'setInterval(() => {}, 1000);',
      ].join('\n');
      const proc = spawn(process.execPath, ['-e', childScript], {
        env: { ...process.env, BUG_RCA_INVOCATION_ID: invId },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const procClosed = new Promise<void>((resolve) =>
        proc.once('close', () => resolve()),
      );
      const info = await new Promise<{ parentPid: number; childPid: number }>(
        (resolve, reject) => {
          let buf = '';
          const timer = setTimeout(
            () => reject(new Error('Timed out spawning real child tree')),
            5000,
          );
          proc.stdout.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl >= 0) {
              clearTimeout(timer);
              resolve(JSON.parse(buf.slice(0, nl)));
            }
          });
          proc.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        },
      );
      parentPid = info.parentPid;
      childPid = info.childPid;
      realTree.recordOwned(invDir, parentPid);
      realTree.reapOwned(realTree.freezeOwned(invDir));
      await procClosed;

      const isAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const deadline = Date.now() + 2000;
      while (
        (isAlive(parentPid) || isAlive(childPid)) &&
        Date.now() < deadline
      ) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
      expect(isAlive(parentPid)).toBe(false);
      expect(isAlive(childPid)).toBe(false);
    } finally {
      for (const pid of [childPid, parentPid]) {
        if (pid > 1) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Process already terminated during cleanup.
          }
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
