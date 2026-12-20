import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

import * as latest from './latest-agent.cjs';

describe('sandbox agent releases', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'rca-release-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each([
    ['codex', '@agentclientprotocol/codex-acp', '@openai/codex'],
    [
      'claude',
      '@agentclientprotocol/claude-agent-acp',
      '@anthropic-ai/claude-agent-sdk',
    ],
    ['gemini', '@google/gemini-cli', ''],
    ['copilot', '@github/copilot', ''],
  ])(
    'resolves %s in a clean directory and launches its own entry',
    async (agent, adapter, cli) => {
      const dir = path.join(root, 'agent');
      const versions = await latest.prepare(
        agent,
        dir,
        async (exe, args, { cwd, env }) => {
          expect(exe).toBe(process.execPath);
          expect(args).toEqual(
            expect.arrayContaining([
              '--ignore-scripts',
              '--prefer-online',
              '--package-lock=false',
            ]),
          );
          expect(env.HOME).toBe(cwd);
          expect(env).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
          const manifest = JSON.parse(
            fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'),
          ) as {
            dependencies: Record<string, string>;
            overrides: Record<string, string>;
          };
          expect(manifest.dependencies).toMatchObject({
            acpx: 'latest',
            '@agentclientprotocol/sdk': 'latest',
            '@modelcontextprotocol/sdk': 'latest',
            [adapter]: 'latest',
          });
          if (cli) expect(manifest.overrides[cli]).toBe('$' + cli);
          if (agent === 'claude')
            expect(manifest.dependencies['@anthropic-ai/claude-code']).toBe(
              'latest',
            );
          for (const [name, tag] of Object.entries(manifest.dependencies)) {
            expect(tag).toBe('latest');
            const pkg = path.join(cwd, 'node_modules', name);
            fs.mkdirSync(pkg, { recursive: true });
            fs.writeFileSync(
              path.join(pkg, 'package.json'),
              JSON.stringify({ version: '9.1.0', bin: 'cli.js' }),
            );
          }
        },
      );
      expect(versions[adapter]).toBe('9.1.0');
      const retry = jest.fn();
      await expect(latest.prepare(agent, dir, retry)).resolves.toEqual(
        versions,
      );
      expect(retry).not.toHaveBeenCalled();
      expect(latest.launch(agent, dir, await import('acpx/runtime'))).toEqual([
        process.execPath,
        path.join(dir, 'node_modules', adapter, 'cli.js'),
        ...(agent === 'copilot'
          ? ['--acp', '--stdio']
          : agent === 'gemini'
            ? ['--acp']
            : []),
      ]);
    },
  );

  it('rejects prereleases without publishing an incomplete toolchain', async () => {
    const install: latest.Install = async (_, __, { cwd }) => {
      const pkg = path.join(cwd, 'node_modules/acpx');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(
        path.join(pkg, 'package.json'),
        JSON.stringify({ version: '10.0.0-beta.1' }),
      );
    };
    await expect(
      latest.prepare('codex', latest.directory(root), install),
    ).rejects.toThrow('Unstable release');
    expect(fs.existsSync(latest.directory(root))).toBe(false);
  });

  it('uses the platform executable from the selected distribution', async () => {
    const platform =
      process.platform === 'win32' ? 'windows' : process.platform;
    const dir = path.join(
      root,
      'node_modules',
      'opencode-' + platform + '-' + process.arch,
      'bin',
    );
    fs.mkdirSync(dir, { recursive: true });
    const binary = path.join(
      dir,
      process.platform === 'win32' ? 'opencode.exe' : 'opencode',
    );
    fs.writeFileSync(binary, '', { mode: 0o755 });
    expect(
      latest.launch('opencode', root, await import('acpx/runtime')),
    ).toEqual([binary, 'acp']);
  });

  it('never reuses a global CLI after registry failure or installs arbitrary names', async () => {
    const install = jest
      .fn()
      .mockRejectedValue(new Error('registry unavailable'));
    const dest = path.join(root, 'toolchain');
    expect(latest.managed('mux')).toBe(false);
    expect(latest.managed('constructor')).toBe(false);
    await expect(latest.prepare('untrusted', dest, install)).rejects.toThrow(
      'No managed',
    );
    expect(install).not.toHaveBeenCalled();
    await expect(latest.prepare('codex', dest, install)).rejects.toThrow(
      'registry unavailable',
    );
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
