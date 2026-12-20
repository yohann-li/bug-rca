const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');

function copyTrackedFiles(root, target) {
  const sourceRoot = fs.realpathSync(root);
  const names = execFileSync('git', ['ls-files', '--cached', '--deduplicate', '-z'], {
    cwd: sourceRoot, encoding: 'utf8', windowsHide: true,
  }).split('\0').filter(Boolean);
  for (const name of names) {
    const source = path.resolve(sourceRoot, name);
    const relative = path.relative(sourceRoot, source);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw new Error(`Tracked Git path is outside the workspace: ${name}`);
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!stat) continue; // Respect deletions in the current working tree.
    if (!stat.isFile() || fs.realpathSync(source) !== source)
      throw new Error(`The verification copy accepts only regular tracked Git files: ${name}`);
    const destination = path.join(target, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function verifyClean(root, npm) {
  if (!npm) throw new Error('Run this script through npm run verify:clean');
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  const target = fs.mkdtempSync(path.join(temporaryRoot, 'bug-rca-clean-'));
  const receiptDir = path.join(root, 'artifacts', path.basename(target));
  const results = [];
  const receipt = { target, receiptDir, results, cleaned: false };
  try {
    fs.mkdirSync(receiptDir, { recursive: true });
    copyTrackedFiles(root, target);
    const env = { ...process.env, npm_config_offline: 'true' };
    delete env.GIT_INDEX_FILE;
    for (const args of [
      ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
      ['run', 'verify'],
    ]) {
      const result = spawnSync(process.execPath, [npm, ...args], {
        cwd: target, env, encoding: 'utf8', windowsHide: true, maxBuffer: 30 * 1024 * 1024,
      });
      fs.writeFileSync(
        path.join(receiptDir, args[0] + '.log'),
        (result.stdout ?? '') + (result.stderr ?? '') + (result.error?.stack ?? ''),
      );
      results.push({ command: args.join(' '), exitCode: result.status });
      if (result.status !== 0) break;
    }
  } catch (error) {
    receipt.error = error.message;
  } finally {
    try {
      if (path.dirname(target) !== temporaryRoot || !path.basename(target).startsWith('bug-rca-clean-'))
        throw new Error('The temporary verification path is outside its expected location');
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
      receipt.cleaned = true;
    } catch (error) {
      receipt.cleanupError = error.message;
    }
    writeJson(path.join(receiptDir, 'receipt.json'), receipt);
    writeJson(path.join(root, 'artifacts', 'current-clean.json'), receipt);
  }
  return receipt;
}

if (require.main === module) {
  const receipt = verifyClean(path.resolve(__dirname, '..'), process.env.npm_execpath);
  console.log(JSON.stringify(receipt));
  process.exitCode = receipt.cleaned && receipt.results.length === 2 &&
    receipt.results.every(result => result.exitCode === 0) ? 0 : 1;
}

module.exports = { verifyClean };
