import { chmod, copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';

const runtimeDirectory = path.join(__dirname, '../runtime');
export const dockerRunnerDirectory = '/seed/.rca-runner';
export const dockerRunnerCliPath = dockerRunnerDirectory + '/runner-cli.cjs';

export async function stageRuntimeAssets(seed: string) {
  const target = path.join(seed, '.rca-runner');
  const files = (
    await readdir(runtimeDirectory, { withFileTypes: true })
  ).filter((entry) => entry.isFile() && entry.name.endsWith('.cjs'));
  if (!files.some((entry) => entry.name === 'runner-cli.cjs'))
    throw new Error('Missing runner-cli.cjs. Rebuild the core package.');
  await mkdir(target);
  await chmod(target, 0o755);
  for (const { name } of files) {
    const destination = path.join(target, name);
    await copyFile(path.join(runtimeDirectory, name), destination);
    await chmod(destination, 0o444);
  }
}
