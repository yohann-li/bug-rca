import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  linkSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadProjectProfile } from './project-profile';

const baseSha = 'a'.repeat(40);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
describe('external version-bound project profiles', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'rca-profile-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  it.each([
    ['dayjs', 'ed9629b5ab2895652111fc854e6081422ed5c010'],
    ['ms', '7920885eb232fbe7a5efdab956d3e7c507c92ddf'],
  ])(
    'loads the checked-in %s profile with matching file digests',
    (repoKey, sha) => {
      const profiles = path.resolve(
        __dirname,
        '../../../../../project-profiles',
      );
      const snapshot = loadProjectProfile(profiles, repoKey, sha);
      expect(snapshot.status).toBe('loaded');
      expect(snapshot.files.map((file) => file.path)).toEqual([
        'AGENTS.md',
        'references/testing.md',
      ]);
    },
  );
  it('linux-only rejects linked profile directories', () => {
    const target = path.join(root, 'actual');
    mkdirSync(target);
    symlinkSync(target, path.join(root, 'library'), 'dir');
    expect(() => loadProjectProfile(root, 'library', baseSha)).toThrow(
      'Project profile',
    );
  });
  function fixture() {
    mkdirSync(path.join(root, 'library'));
    writeFileSync(
      path.join(root, 'library', 'AGENTS.md'),
      'Project testing instructions\n',
    );
    return {
      schemaVersion: 1,
      repoKey: 'library',
      version: '1',
      reviewedAt: '2026-11-12T00:00:00.000Z',
      commits: [baseSha],
      sources: ['repo:fixed:package.json'],
      files: [
        { path: 'AGENTS.md', sha256: hash('Project testing instructions\n') },
      ],
    };
  }
  function save(manifest: unknown) {
    writeFileSync(
      path.join(root, 'library', 'profile.json'),
      JSON.stringify(manifest),
    );
  }
  it('captures immutable content, version and reproducible hashes; refuses edits under the same manifest', () => {
    save(fixture());
    const snapshot = loadProjectProfile(root, 'library', baseSha);
    expect(snapshot.status).toBe('loaded');
    expect(snapshot.files[0].text).toBe('Project testing instructions\n');
    expect(loadProjectProfile(root, 'library', baseSha)).toEqual(snapshot);
    writeFileSync(path.join(root, 'library', 'AGENTS.md'), 'changed');
    expect(() => loadProjectProfile(root, 'library', baseSha)).toThrow(
      'Project profile',
    );
    expect(snapshot.files[0].text).toBe('Project testing instructions\n');
  });
  it('distinguishes missing from inapplicable and rejects an explicitly missing root', () => {
    expect(loadProjectProfile(root, 'absent', baseSha)).toMatchObject({
      status: 'missing',
      files: [],
    });
    expect(
      loadProjectProfile(path.join(root, 'absent'), 'library', baseSha).status,
    ).toBe('missing');
    expect(() =>
      loadProjectProfile(path.join(root, 'absent'), 'library', baseSha, true),
    ).toThrow('Project profile');
    save(fixture());
    expect(loadProjectProfile(root, 'library', 'b'.repeat(40))).toMatchObject({
      status: 'not_applicable',
      files: [],
      version: '1',
    });
  });
  it.each([
    '../outside.md',
    '/absolute.md',
    'C:/outside.md',
    'references/../../outside.md',
  ])('rejects unsafe reference %s', (file) => {
    const manifest = fixture();
    manifest.files.push({ path: file, sha256: hash('outside') });
    save(manifest);
    expect(() => loadProjectProfile(root, 'library', baseSha)).toThrow(
      'Project profile',
    );
  });
  it('linux-only rejects hard-linked instructions', () => {
    const manifest = fixture();
    save(manifest);
    linkSync(
      path.join(root, 'library', 'AGENTS.md'),
      path.join(root, 'linked.md'),
    );
    expect(() => loadProjectProfile(root, 'library', baseSha)).toThrow(
      'Project profile',
    );
  });
  it('rejects oversized files and foreign manifests', () => {
    const manifest = fixture();
    save(manifest);
    writeFileSync(path.join(root, 'library', 'AGENTS.md'), 'x'.repeat(65537));
    expect(() => loadProjectProfile(root, 'library', baseSha)).toThrow(
      'Project profile',
    );
    save({ ...manifest, repoKey: 'other' });
    expect(() => loadProjectProfile(root, 'library', baseSha)).toThrow(
      'Project profile',
    );
  });
  it('rejects invalid metadata, duplicate paths and missing instruction entry', () => {
    const manifest = fixture();
    for (const value of [
      { ...manifest, extra: true },
      { ...manifest, files: [...manifest.files, ...manifest.files] },
      { ...manifest, files: [{ path: 'other.md', sha256: hash('x') }] },
    ]) {
      save(value);
      expect(() => loadProjectProfile(root, 'library', baseSha)).toThrow(
        'Project profile',
      );
    }
  });
  it('does not provide expired instructions, even on a matching commit', () => {
    save({
      ...fixture(),
      reviewedAt: new Date(Date.now() - 120000).toISOString(),
      expiresAt: new Date(Date.now() - 60000).toISOString(),
    });
    expect(loadProjectProfile(root, 'library', baseSha)).toMatchObject({
      status: 'expired',
      files: [],
    });
  });
});
