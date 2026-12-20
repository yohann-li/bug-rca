import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
const inspector = jest.requireActual('../runtime/evidence-reference.cjs');
describe('read-only evidence references', () => {
  let root: string;
  let context: any;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rca-reference-'));
    context = {
      evidenceDirectory: root,
      repoVersions: [{ repoKey: 'fixture', baseSha: 'a'.repeat(40) }],
      sourceRoots: [
        { repoKey: 'fixture', baseSha: 'a'.repeat(40), directory: root },
      ],
    };
    fs.writeFileSync(path.join(root, 'fact.txt'), 'line one\nline two');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const inspect = (args: any) =>
    inspector.handle({
      directory: root,
      context,
      name: 'inspect_reference',
      args,
    });
  it('exposes a flat inspect_reference input schema', () => {
    const schema = inspector.tools.find(
      (tool: any) => tool.name === 'inspect_reference',
    ).inputSchema;
    expect(schema).toMatchObject({
      type: 'object',
      required: ['kind', 'file'],
      additionalProperties: false,
      properties: {
        file: { type: 'string' },
        lineCount: { type: 'integer', minimum: 1, maximum: 100 },
      },
    });
    expect(schema).not.toHaveProperty('oneOf');
    expect(schema).not.toHaveProperty('anyOf');
    expect(schema).not.toHaveProperty('not');
  });
  it('returns observed bytes and excerpts without classifying a report', () => {
    expect(inspector.tools.map((t: any) => t.name)).toEqual([
      'inspect_reference',
    ]);
    const actual = inspect({
      kind: 'artifact',
      file: 'fact.txt',
      startLine: 2,
      lineCount: 1,
    });
    expect(actual).toMatchObject({
      excerpt: 'line two',
      sha256: createHash('sha256').update('line one\nline two').digest('hex'),
    });
    expect(
      inspect({ kind: 'source', file: 'fact.txt', ...context.repoVersions[0] })
        .sha256,
    ).toBe(actual.sha256);
  });
  it('names unexpected argument keys and the supported replacements', () => {
    expect(() =>
      inspect({
        kind: 'source',
        repoKey: 'fixture',
        baseSha: 'a'.repeat(40),
        path: 'fact.txt',
        endLine: 400,
      }),
    ).toThrow(/(?=.*path)(?=.*endLine)(?=.*file)(?=.*lineCount)/s);
  });
  it('reports the valid lineCount bounds', () => {
    expect(() =>
      inspect({ kind: 'artifact', file: 'fact.txt', lineCount: 101 }),
    ).toThrow(/lineCount.*1\.\.100/);
  });
  it.each([
    { kind: 'artifact', file: '../fact.txt' },
    { kind: 'artifact', file: 'fact.txt', repoKey: 'fixture' },
    {
      kind: 'source',
      file: 'fact.txt',
      repoKey: 'foreign',
      baseSha: 'a'.repeat(40),
    },
    { kind: 'artifact', file: 'fact.txt', startLine: 100 },
  ])('rejects an unsafe or unbound reference %j', (args) =>
    expect(() => inspect(args)).toThrow(),
  );
  it('rejects binary evidence', () => {
    fs.writeFileSync(path.join(root, 'bad.txt'), Buffer.from([255]));
    expect(() => inspect({ kind: 'artifact', file: 'bad.txt' })).toThrow(
      'UTF-8',
    );
  });
  it('linux-only rejects hard-linked evidence', () => {
    fs.linkSync(path.join(root, 'fact.txt'), path.join(root, 'alias.txt'));
    expect(() => inspect({ kind: 'artifact', file: 'alias.txt' })).toThrow();
  });
});
