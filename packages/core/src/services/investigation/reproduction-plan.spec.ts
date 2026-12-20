import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
describe('operator reproduction assertion contract', () => {
  const script = fs.readFileSync(
    path.resolve(
      __dirname,
      '../../../../../project-profiles/dayjs/test-plans/minimal-dst.cjs',
    ),
    'utf8',
  );
  function run(wrong: boolean) {
    const env: Record<string, string> = {},
      output: string[] = [];
    const dayjs = () => ({
      tz: (zone: string) => ({
        format: () =>
          wrong && env.TZ === 'Europe/London'
            ? 'incorrect offset'
            : zone === 'Europe/London'
              ? '13:00 +01:00'
              : '08:00 -04:00',
      }),
    });
    dayjs.extend = () => {};
    const req = (name: string): any =>
      name === 'node:path'
        ? path
        : name === 'node:assert/strict'
          ? assert
          : name === 'node:module'
            ? { _extensions: { '.js': () => {} } }
            : name.includes('@babel/core')
              ? {}
              : { default: dayjs };
    req.resolve = (name: string) => name;
    req.cache = {};
    let error: unknown;
    try {
      vm.runInNewContext(script, {
        require: req,
        process: {
          argv: ['node', 'plan', '/source'],
          env,
          version: 'v24.fixture',
        },
        Intl: {
          DateTimeFormat: () => ({
            resolvedOptions: () => ({ timeZone: env.TZ }),
          }),
        },
        console: { log: (line: string) => output.push(line) },
      });
    } catch (e) {
      error = e;
    }
    return { error, observations: output.map((line) => JSON.parse(line)) };
  }
  it('fails assertions on a reproduced difference while retaining all observations', () => {
    const r = run(true);
    expect(String(r.error)).toContain('reproductionFailures');
    expect(r.observations).toHaveLength(2);
    expect(
      r.observations[1].outputs.every(
        (o: any) => o.passed === false && o.expected,
      ),
    ).toBe(true);
  });
  it('passes the same assertion program when the observed behavior matches', () => {
    const r = run(false);
    expect(r.error).toBeUndefined();
    expect(
      r.observations.flatMap((o) => o.outputs).every((o) => o.passed),
    ).toBe(true);
  });
});
