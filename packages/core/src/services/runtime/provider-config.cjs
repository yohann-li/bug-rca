const path = require('node:path');
const { bounded } = require('./acpx-session-shared.cjs');

function validAgent(value) {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value)
  );
}

function agentName(raw) {
  const agent = typeof raw === 'string' && raw.trim();
  if (!validAgent(agent))
    throw Error('Invalid BUG_RCA_AGENT: specify an acpx agent name.');
  return agent.toLowerCase();
}

function validToken(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[\r\n\0]/.test(value)
  );
}

function validCodexHome(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 32768 &&
    !/[\r\n\0]/.test(value) &&
    path.isAbsolute(value) &&
    !/^[/\\]{2}/.test(value)
  );
}

function agentEnvironment(name, command, options = {}) {
  const agent = agentName(name);
  const { copilotToken, codexHome } = options ?? {};
  if (copilotToken !== undefined && copilotToken !== '') {
    if (agent !== 'copilot') {
      throw Error(
        'COPILOT_GITHUB_TOKEN is only supported when BUG_RCA_AGENT is copilot.',
      );
    }
    if (!validToken(copilotToken)) {
      throw Error(
        'Invalid COPILOT_GITHUB_TOKEN: expected a single-line non-empty string.',
      );
    }
  }
  if (codexHome !== undefined && codexHome !== '') {
    if (agent !== 'codex') {
      throw Error(
        'BUG_RCA_CODEX_HOME is only supported when BUG_RCA_AGENT is codex.',
      );
    }
    if (!validCodexHome(codexHome)) {
      throw Error(
        'Invalid BUG_RCA_CODEX_HOME: expected an absolute non-UNC path without control characters.',
      );
    }
  }
  return {
    BUG_RCA_AGENT: agent,
    ...(command !== undefined && { BUG_RCA_ACP_AGENT_COMMAND: command }),
    ...(copilotToken !== undefined &&
      copilotToken !== '' && { COPILOT_GITHUB_TOKEN: copilotToken }),
    ...(codexHome !== undefined &&
      codexHome !== '' && { BUG_RCA_CODEX_HOME: codexHome }),
  };
}

function isolatedHome(home) {
  return { HOME: home, USERPROFILE: home };
}

function isolatedEnv(dir) {
  const env = isolatedHome(dir);
  for (const key of [
    'PATH',
    'SystemRoot',
    'ComSpec',
    'PATHEXT',
    'TMP',
    'TEMP',
    'TMPDIR',
  ])
    if (process.env[key]) env[key] = process.env[key];
  return env;
}

function configuredAdapter(env, injectedAdapter) {
  let adapter = injectedAdapter;
  if (env.BUG_RCA_ACP_AGENT_COMMAND !== undefined) {
    let configured;
    try {
      configured = JSON.parse(env.BUG_RCA_ACP_AGENT_COMMAND);
    } catch {}
    if (
      !Array.isArray(configured) ||
      !configured.length ||
      !bounded(configured[0], 32768) ||
      !configured.every(
        (value) => typeof value === 'string' && !value.includes('\0'),
      )
    )
      throw Error(
        'BUG_RCA_ACP_AGENT_COMMAND must be a JSON array of strings starting with an executable',
      );
    adapter ??= configured;
  }
  return adapter;
}

function provider(env, dir, { adapter: injectedAdapter, scoped = false } = {}) {
  const agent = agentName(env.BUG_RCA_AGENT);
  const adapter = configuredAdapter(env, injectedAdapter);
  const stateDirectory = path.join(dir, 'agent-state');
  const copilotToken =
    agent === 'copilot' && validToken(env.COPILOT_GITHUB_TOKEN)
      ? env.COPILOT_GITHUB_TOKEN
      : undefined;
  let codexHome;
  if (
    agent === 'codex' &&
    env.BUG_RCA_CODEX_HOME !== undefined &&
    env.BUG_RCA_CODEX_HOME !== ''
  ) {
    if (!validCodexHome(env.BUG_RCA_CODEX_HOME)) {
      throw Error(
        'Invalid BUG_RCA_CODEX_HOME: expected an absolute non-UNC path without control characters.',
      );
    }
    codexHome = env.BUG_RCA_CODEX_HOME;
  }
  return {
    agent,
    stateDirectory,
    agentProcessEnv: {
      ...isolatedHome(stateDirectory),
      ...(copilotToken !== undefined && { COPILOT_GITHUB_TOKEN: copilotToken }),
      ...(codexHome !== undefined && { CODEX_HOME: codexHome }),
    },
    ...(adapter ? { adapter } : {}),
    ...(scoped
      ? {
          inlineTaskGuidance: true,
          scopeInstruction:
            'Call the rca_context MCP get_context tool first for the task guidance. Use only rca_context tools and native collaboration to read evidence, coordinate the investigation as needed, and run approved follow-up checks.',
        }
      : {}),
  };
}

module.exports = {
  agentName,
  validAgent,
  agentEnvironment,
  isolatedEnv,
  provider,
};
