const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { provider, isolatedEnv } = require('./provider-config.cjs');
const { resolveRuntime } = require('./acpx-session-config.cjs');
const latest = require('./latest-agent.cjs');

const runnerProtocol = 1;

const { findPackageJSON } = require('node:module');
const { Readable, Writable } = require('node:stream');

function packageVersion(entry) {
  const file = findPackageJSON(pathToFileURL(entry));
  const { name, version } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!name || !version) throw Error('Package version unavailable.');
  return [name, version];
}

function runnerDigest() {
  const hash = createHash('sha256');
  for (const name of fs
    .readdirSync(__dirname, { withFileTypes: true })
    .filter((item) => item.isFile() && item.name.endsWith('.cjs'))
    .map((item) => item.name)
    .sort()) {
    const content = fs.readFileSync(path.join(__dirname, name));
    hash.update(JSON.stringify([name, content.length])).update(content);
  }
  return hash.digest('hex');
}

function initialize(adapter, workspace, env, sdk) {
  return new Promise((resolve) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(adapter[0], adapter.slice(1), {
      cwd: workspace,
      detached: grouped,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env,
    });
    let supported = false;
    const kill = () => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    };
    const timer = setTimeout(kill, 8000);
    child.once('error', kill);
    child.once('exit', kill);
    child.once('close', () => {
      clearTimeout(timer);
      resolve(supported);
    });
    child.stdin.on('error', kill);
    const stream = sdk.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout),
      { maxMessageBytes: 65536 },
    );
    const client = new sdk.ClientSideConnection(
      () => ({
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        sessionUpdate() {},
      }),
      stream,
    );
    client
      .initialize({
        protocolVersion: sdk.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'bug-rca', version: '1' },
      })
      .then((result) => {
        supported = result.protocolVersion === sdk.PROTOCOL_VERSION;
        if (!grouped) return child.stdin.end();
        kill();
      })
      .catch(kill);
  });
}

async function probe(request, workspace, runtimeModulesDir) {
  if (request?.protocol !== runnerProtocol || Object.keys(request).length !== 1)
    return { ready: false, code: 'protocol' };
  if (!process.versions.node.startsWith('24.'))
    return { ready: false, code: 'node' };
  let config, probeHome, dependencies, runtime, sdk;
  try {
    config = provider(process.env, workspace);
  } catch {
    return { ready: false, code: 'adapter' };
  }
  if (!config.adapter) {
    if (!latest.managed(config.agent))
      return { ready: false, code: 'distribution' };
    runtimeModulesDir = latest.directory(workspace);
    try {
      dependencies = await latest.prepare(config.agent, runtimeModulesDir);
    } catch {
      return { ready: false, code: 'latest' };
    }
  }
  try {
    const entry = resolveRuntime(runtimeModulesDir);
    sdk = await import(
      pathToFileURL(
        resolveRuntime(runtimeModulesDir, '@agentclientprotocol/sdk'),
      ).href
    );
    runtime = await import(pathToFileURL(entry).href);
    if (
      ![
        'createAcpRuntime',
        'createFileSessionStore',
        'createAgentRegistry',
      ].every((key) => typeof runtime[key] === 'function')
    )
      throw Error('Unsupported runtime.');
    dependencies ??= Object.fromEntries([packageVersion(entry)]);
  } catch {
    return { ready: false, code: 'acpx_runtime' };
  }
  try {
    const adapter =
      config.adapter ?? latest.launch(config.agent, runtimeModulesDir, runtime);
    probeHome = fs.mkdtempSync(path.join(workspace, '.rca-probe-'));
    const env = isolatedEnv(probeHome);
    if (config.agent === 'codex') env.CODEX_HOME = probeHome;
    if (!config.adapter)
      Object.assign(env, latest.agentEnv(config.agent, runtimeModulesDir));
    if (!(await initialize(adapter, workspace, env, sdk)))
      throw Error('ACP initialization failed.');
  } catch {
    return { ready: false, code: 'adapter' };
  } finally {
    if (probeHome)
      fs.rmSync(probeHome, { recursive: true, force: true, maxRetries: 3 });
  }
  return {
    ready: true,
    protocol: runnerProtocol,
    node: process.version,
    agent: config.agent,
    adapter: config.adapter ? 'configured' : 'official',
    dependencies,
    sha256: runnerDigest(),
  };
}

module.exports = { probe, runnerProtocol };
