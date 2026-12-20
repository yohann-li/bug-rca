import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { atomic } = createRequire(__filename)('./acpx-session-shared.cjs') as {
  atomic: (
    file: string,
    data: string | Uint8Array,
    deps?: { fs?: typeof fs; wait?: (milliseconds: number) => unknown },
  ) => void;
};

const lockError = () => Object.assign(new Error('locked'), { code: 'EPERM' });

describe('atomic runtime file replacement', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-atomic-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('retries a transient Windows lock and leaves no temporary file', () => {
    const target = path.join(directory, 'state.json');
    const waits: number[] = [];
    let attempts = 0;
    const injected = {
      ...fs,
      renameSync(from: fs.PathLike, to: fs.PathLike) {
        if (attempts++ < 2) throw lockError();
        fs.renameSync(from, to);
      },
    } as typeof fs;

    atomic(target, 'complete', {
      fs: injected,
      wait: (milliseconds) => waits.push(milliseconds),
    });

    expect(fs.readFileSync(target, 'utf8')).toBe('complete');
    expect(waits).toEqual([10, 20]);
    expect(fs.readdirSync(directory)).toEqual(['state.json']);
  });

  it('removes the temporary file after persistent Windows lock failures', () => {
    const target = path.join(directory, 'state.json');
    const injected = {
      ...fs,
      renameSync() {
        throw lockError();
      },
    } as typeof fs;

    expect(() =>
      atomic(target, 'complete', { fs: injected, wait: jest.fn() }),
    ).toThrow('locked');
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});
