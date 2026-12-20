const fs = require('node:fs');
const path = require('node:path');
const { isolatedEnv } = require('./provider-config.cjs');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);

// Never turn an issue, repository name or arbitrary agent string into an npm spec.

const agents = new Map([
  ['codex', ['@agentclientprotocol/codex-acp', '@openai/codex']],
  [
    'claude',
    [
      '@agentclientprotocol/claude-agent-acp',
      '@anthropic-ai/claude-agent-sdk',
      '@anthropic-ai/claude-code',
    ],
  ],
  ['copilot', ['@github/copilot']],
  ['gemini', ['@google/gemini-cli']],
  ['pi', ['pi-acp', '@earendil-works/pi-coding-agent']],
  ['opencode', ['opencode-ai']],
  ['openclaw', ['openclaw']],
  ['kilocode', ['@kilocode/cli']],
  ['qwen', ['@qwen-code/qwen-code']],
  ['grok-build', ['@xai-official/grok']],
  ['qoder', ['@qoder-ai/qodercli']],
  ['kimi', ['@moonshot-ai/kimi-code']],
  ['droid', ['droid']],
]);

function packages(agent) {
  const spec = agents.get(agent);
  if (!spec) throw Error('No managed distribution for ' + agent);
  return ['acpx', '@modelcontextprotocol/sdk', '@agentclientprotocol/sdk', ...spec];
}

function npmCli() {
  const bin = path.dirname(fs.realpathSync(process.execPath));
  return [
    path.join(bin, 'node_modules'),
    path.resolve(bin, '../lib/node_modules'),
    '/usr/share/nodejs',
  ]
    .map((base) => path.join(base, 'npm/bin/npm-cli.js'))
    .find((file) => fs.existsSync(file));
}

// These packages normally link the native executable in a postinstall script.
// Resolve the platform dependency directly with lifecycle scripts disabled.
function nativeCli(dir, prefix, bin, windowsName = 'win32') {
  const os = process.platform === 'win32' ? windowsName : process.platform;
  const musl =
    os === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
  const platform = os + '-' + process.arch + (musl ? '-musl' : '');
  const base = path.join(dir, 'node_modules', prefix + '-' + platform);
  const file = process.platform === 'win32' ? bin + '.exe' : bin;
  const binary = [path.join(base, 'bin', file), path.join(base, file)].find(
    fs.existsSync,
  );
  if (!binary) throw Error('Missing platform binary for ' + prefix);
  fs.accessSync(binary, fs.constants.X_OK);
  return binary;
}

function launch(agent, dir, runtime) {
  const [name] = agents.get(agent);
  // Ask the installed runtime for the ACP command, without searching the host PATH.
  const registry = runtime.createAgentRegistry({
    resolveExecutable: (command) => command,
  });
  const launch = registry.inspect(agent)?.launch;
  if (launch?.kind !== 'installed')
    throw Error('No built-in ACP command for ' + agent);
  const [bin, ...args] = launch.argv;
  if (agent === 'opencode')
    return [nativeCli(dir, 'opencode', bin, 'windows'), ...args];
  if (agent === 'kilocode')
    return [nativeCli(dir, '@kilocode/cli', bin, 'windows'), ...args];
  if (agent === 'droid') return [nativeCli(dir, '@factory/cli', bin), ...args];
  if (agent === 'grok-build') return [nativeCli(dir, name, bin), ...args];
  const base = path.join(dir, 'node_modules', name);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(base, 'package.json'), 'utf8'),
  );
  const file = path.resolve(
    base,
    typeof manifest.bin === 'string' ? manifest.bin : manifest.bin[bin],
  );
  return [process.execPath, file, ...args];
}

function agentEnv(agent, dir) {
  if (agent === 'pi')
    return {
      PATH:
        path.join(dir, 'node_modules/.bin') + path.delimiter + process.env.PATH,
    };
  if (agent !== 'claude') return {};
  return {
    CLAUDE_CODE_EXECUTABLE: nativeCli(
      dir,
      '@anthropic-ai/claude-code',
      'claude',
    ),
  };
}

async function prepare(agent, dest, run = exec) {
  const names = packages(agent);
  // A readiness retry can repeat the probe in the same sandbox.
  const marker = 'resolved.json';
  if (fs.existsSync(path.join(dest, marker))) {
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(dest, marker), 'utf8'),
    );
    if (snapshot.agent !== agent) throw Error('Agent changed within a sandbox');
    return snapshot.versions;
  }
  const npm = npmCli();
  if (!npm) throw Error('Node.js with npm required');
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(dest + '-');
  try {
    const versions = await install(agent, names, npm, dir, run);
    fs.rmSync(path.join(dir, '.cache'), { recursive: true, force: true });
    fs.writeFileSync(
      path.join(dir, marker),
      JSON.stringify({ agent, versions }),
    );
    fs.renameSync(dir, dest);
    return versions;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function install(agent, names, npm, dir, run) {
  const options = {
    cwd: dir,
    env: isolatedEnv(dir),
    windowsHide: true,
    timeout: 180000,
  };
  // A new sandbox owns a fresh npm cache. No project .npmrc, global adapter
  // or previous lockfile can decide which release runs this investigation.
  const dependencies = Object.fromEntries(
    names.map((name) => [name, 'latest']),
  );
  const overrides = Object.fromEntries(
    agents.get(agent).slice(1).map((name) => [name, '$' + name]),
  );
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ private: true, dependencies, overrides }),
  );
  await run(
    process.execPath,
    [
      npm,
      'install',
      '--prefix',
      dir,
      '--cache',
      path.join(dir, '.cache'),
      '--prefer-online',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--package-lock=false',
      '--fetch-retries=1',
      '--fetch-timeout=60000',
    ],
    options,
  );
  const versions = {};
  for (const name of names) {
    const { version } = JSON.parse(
      fs.readFileSync(
        path.join(dir, 'node_modules', name, 'package.json'),
        'utf8',
      ),
    );
    if (!/^\d+\.\d+\.\d+$/.test(version))
      throw Error('Unstable release: ' + name);
    versions[name] = version;
  }
  return versions;
}

function directory(workspace) {
  return path.join(workspace, '.rca', 'runtime', 'toolchain');
}

module.exports = {
  managed: (agent) => agents.has(agent),
  launch,
  prepare,
  directory,
  agentEnv,
};
