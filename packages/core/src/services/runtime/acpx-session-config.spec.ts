import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const { readTask } = jest.requireActual<{
  readTask: (directory: string, request: object) => unknown;
}>('./acpx-session-config.cjs');

const { provider, agentEnvironment } = jest.requireActual<{
  agentEnvironment: (
    agent: string,
    command: string | undefined,
    options?: { copilotToken?: string; codexHome?: string },
  ) => Record<string, string>;
  provider: (
    env: Record<string, string | undefined>,
    dir: string,
    options?: { scoped?: boolean },
  ) => {
    agent: string;
    inlineTaskGuidance?: boolean;
    scopeInstruction?: string;
    agentProcessEnv: Record<string, string>;
  };
}>('./provider-config.cjs');

describe('ACP invocation input', () => {
  const task = {
    mode: 'analysis',
    invocationId: randomUUID(),
    prompt: 'Investigate the fixture',
    deadline: Date.now() + 1000,
  };
  const request = { mode: 'acpx-sessions', invocation: task.invocationId };

  afterEach(() => jest.restoreAllMocks());

  it('accepts the nested task without reading the sandbox input file', () => {
    const read = jest.spyOn(fs, 'readFileSync');
    expect(readTask(__dirname, { ...request, task })).toEqual(task);
    expect(read).not.toHaveBeenCalled();
  });

  it('reads sandbox input even if the request contains a stray prompt', () => {
    const read = jest
      .spyOn(fs, 'readFileSync')
      .mockReturnValue(JSON.stringify(task));
    expect(readTask(__dirname, { ...request, prompt: 'stray' })).toEqual(task);
    expect(read).toHaveBeenCalledWith(
      path.join(__dirname, 'input.jsonl'),
      'utf8',
    );
    expect(() =>
      readTask(__dirname, { ...request, mode: 'acpx-screenshot' }),
    ).toThrow('Invalid ACP invocation request');
  });

  it('does not accept a flat task as a substitute for the input file', () => {
    jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('missing input');
    });
    expect(() => readTask(__dirname, task)).toThrow('missing input');
  });

  it('passes only agent selection and an explicit command to the runner', () => {
    expect(agentEnvironment(' Fixture ', undefined)).toEqual({
      BUG_RCA_AGENT: 'fixture',
    });
    expect(agentEnvironment('fixture', '["custom"]')).toEqual({
      BUG_RCA_AGENT: 'fixture',
      BUG_RCA_ACP_AGENT_COMMAND: '["custom"]',
    });
  });

  it.each([undefined, '["custom"]'])(
    'isolates scoped and ordinary sessions with command %p',
    (command) => {
      const env = {
        BUG_RCA_AGENT: 'fixture',
        BUG_RCA_ACP_AGENT_COMMAND: command,
        HOME: '/private',
        USERPROFILE: '/private',
        API_TOKEN: 'synthetic',
      };
      const home = path.join(__dirname, 'agent-state');
      const scoped = provider(env, __dirname, { scoped: true });
      const ordinary = provider(env, __dirname);
      expect(scoped.agentProcessEnv).toEqual({ HOME: home, USERPROFILE: home });
      expect(ordinary.agentProcessEnv).toEqual(scoped.agentProcessEnv);
      expect(scoped.scopeInstruction).toContain('get_context');
      expect(scoped.inlineTaskGuidance).toBe(true);
      expect(ordinary).not.toHaveProperty('scopeInstruction');
    },
  );

  it.each([undefined, '', '  ', '../agent', '--agent'])(
    'rejects a missing or unsafe agent %p',
    (name) => {
      expect(() => provider({ BUG_RCA_AGENT: name }, __dirname)).toThrow(
        'BUG_RCA_AGENT',
      );
    },
  );

  it('leaves third-party agent selection to acpx', () => {
    const config = provider(
      { BUG_RCA_AGENT: 'external-agent', HOME: '/private' },
      __dirname,
      {},
    );
    expect(config.agent).toBe('external-agent');
    expect(config).not.toHaveProperty('adapter');
    expect(config.agentProcessEnv).toEqual({
      HOME: path.join(__dirname, 'agent-state'),
      USERPROFILE: path.join(__dirname, 'agent-state'),
    });
  });

  it('forwards COPILOT_GITHUB_TOKEN only for the copilot agent and rejects misuse', () => {
    expect(
      agentEnvironment('Copilot', undefined, { copilotToken: 'ghs_scoped' }),
    ).toEqual({
      BUG_RCA_AGENT: 'copilot',
      COPILOT_GITHUB_TOKEN: 'ghs_scoped',
    });
    expect(() =>
      agentEnvironment('codex', undefined, { copilotToken: 'ghs_scoped' }),
    ).toThrow(/copilot/);
    expect(() =>
      agentEnvironment('copilot', undefined, { copilotToken: 'bad\ntoken' }),
    ).toThrow(/COPILOT_GITHUB_TOKEN/);

    const copilotConfig = provider(
      {
        BUG_RCA_AGENT: 'copilot',
        COPILOT_GITHUB_TOKEN: 'ghs_scoped',
        GITHUB_TOKEN: 'ghp_must_not_forward',
      },
      __dirname,
    );
    expect(copilotConfig.agentProcessEnv).toEqual({
      HOME: path.join(__dirname, 'agent-state'),
      USERPROFILE: path.join(__dirname, 'agent-state'),
      COPILOT_GITHUB_TOKEN: 'ghs_scoped',
    });

    const otherConfig = provider(
      {
        BUG_RCA_AGENT: 'codex',
        COPILOT_GITHUB_TOKEN: 'ghs_ignored',
      },
      __dirname,
    );
    expect(otherConfig.agentProcessEnv).toEqual({
      HOME: path.join(__dirname, 'agent-state'),
      USERPROFILE: path.join(__dirname, 'agent-state'),
    });
  });

  it('forwards BUG_RCA_CODEX_HOME only for codex without forwarding API keys', () => {
    const absCodexHome = path.resolve(__dirname, '.codex-fixture');
    expect(
      agentEnvironment('Codex', undefined, { codexHome: absCodexHome }),
    ).toEqual({
      BUG_RCA_AGENT: 'codex',
      BUG_RCA_CODEX_HOME: absCodexHome,
    });
    expect(() =>
      agentEnvironment('claude', undefined, { codexHome: absCodexHome }),
    ).toThrow(/codex/);
    for (const badPath of [
      'relative/codex',
      '\\\\server\\share\\.codex',
      '//server/share/.codex',
      `${absCodexHome}\n`,
      `${absCodexHome}\0`,
    ]) {
      expect(() =>
        agentEnvironment('codex', undefined, { codexHome: badPath }),
      ).toThrow(/BUG_RCA_CODEX_HOME/);
      expect(() =>
        provider(
          { BUG_RCA_AGENT: 'codex', BUG_RCA_CODEX_HOME: badPath },
          __dirname,
        ),
      ).toThrow(/BUG_RCA_CODEX_HOME/);
    }

    const codexConfig = provider(
      {
        BUG_RCA_AGENT: 'codex',
        BUG_RCA_CODEX_HOME: absCodexHome,
        OPENAI_API_KEY: 'must-not-forward',
      },
      __dirname,
    );
    expect(codexConfig.agentProcessEnv).toEqual({
      HOME: path.join(__dirname, 'agent-state'),
      USERPROFILE: path.join(__dirname, 'agent-state'),
      CODEX_HOME: absCodexHome,
    });
    expect(codexConfig.agentProcessEnv).not.toHaveProperty('OPENAI_API_KEY');

    const nonCodexConfig = provider(
      {
        BUG_RCA_AGENT: 'claude',
        BUG_RCA_CODEX_HOME: absCodexHome,
        OPENAI_API_KEY: 'must-not-forward',
      },
      __dirname,
    );
    expect(nonCodexConfig.agentProcessEnv).toEqual({
      HOME: path.join(__dirname, 'agent-state'),
      USERPROFILE: path.join(__dirname, 'agent-state'),
    });
  });
});

describe('ACP session identity', () => {
  const { createSessionTurns } = jest.requireActual<{
    createSessionTurns: (options: object) => {
      begin: (options: object) => Promise<unknown>;
    };
  }>('./acpx-session-turns.cjs');

  function turns(agent: string, backendSessionId: string) {
    const runtime = {
      ensureSession: jest
        .fn()
        .mockResolvedValue({ backendSessionId, agentSessionId: 'worker-id' }),
      setMode: jest.fn(),
    };
    const { begin } = createSessionTurns({
      config: { agent },
      getRuntime: () => runtime,
      task: {},
      check: jest.fn(),
      sessions: new Map(),
      manifest: { sessions: [] },
      archiveManifest: jest.fn(),
      record: jest.fn(),
      workspace: 'workspace',
    });
    return { runtime, begin };
  }

  it.each(['fixture-agent', 'another-agent'])(
    'keeps opaque IDs and leaves %s in its selected mode',
    async (agent) => {
      const { runtime, begin } = turns(agent, 'opaque-session-17');
      await expect(begin({ sessionKey: 'main' })).resolves.toMatchObject({
        entry: { sessionId: 'opaque-session-17', agentId: 'worker-id' },
      });
      expect(runtime.setMode).not.toHaveBeenCalled();
      await expect(begin({ sessionKey: 'again' })).rejects.toMatchObject({
        reason: 'acpx_session_invalid',
      });
    },
  );

  it.each(['', 'bad id', 'bad\n', 'a'.repeat(257)])(
    'rejects invalid adapter IDs',
    async (id) => {
      await expect(
        turns('fixture', id).begin({ sessionKey: 'main' }),
      ).rejects.toMatchObject({ reason: 'acpx_session_invalid' });
    },
  );
});
