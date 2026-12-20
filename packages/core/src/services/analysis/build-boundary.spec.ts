import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';

it('excludes RCA repository snapshots from the service build file list', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'rca-build-boundary-'));
  try {
    const core = path.resolve(__dirname, '../../..');
    const config = JSON.parse(
      readFileSync(path.join(core, 'tsconfig.build.json'), 'utf8'),
    ) as Record<string, unknown>;
    config.extends = path.join(core, 'tsconfig.json');
    mkdirSync(path.join(root, 'src'), { recursive: true });
    mkdirSync(path.join(root, 'rca-workspaces/comparison/external-repo/src'), {
      recursive: true,
    });
    writeFileSync(path.join(root, 'src/main.ts'), 'export {};');
    writeFileSync(
      path.join(root, 'rca-workspaces/comparison/external-repo/src/page.ts'),
      'import missing from "external-project-only";',
    );
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root);
    expect(parsed.errors).toHaveLength(0);
    expect(parsed.fileNames).toEqual([
      path.join(root, 'src/main.ts').replaceAll('\\', '/'),
    ]);
  } finally {
    // Only the unique directory created by this test is removed.
    rmSync(root, { recursive: true, force: true });
  }
});
