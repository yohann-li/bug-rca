export function managed(agent: string): boolean;
export type Install = (
  executable: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    windowsHide: boolean;
  },
) => Promise<void>;
export function prepare(
  agent: string,
  directory: string,
  run?: Install,
): Promise<Record<string, string>>;
export function directory(workspace: string): string;
export function launch(
  agent: string,
  directory: string,
  runtime: Pick<typeof import('acpx/runtime'), 'createAgentRegistry'>,
): string[];
export function agentEnv(agent: string, directory: string): NodeJS.ProcessEnv;
