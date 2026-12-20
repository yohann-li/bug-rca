import { analysisDelivery } from '../../../test/helpers/analysis-delivery';
import { createDockerRunnerBackend } from '../sandbox/sandbox-transport';
import {
  BugRcaAcpxService,
  BUG_RCA_TOOLS_DISABLED,
} from './acpx-agent.service';
import {
  AcpxSessionsError,
  runAcpxScreenshotDescribe,
  runAcpxSessions,
} from '../sessions/acpx-sessions';
import { SandboxTransportError } from '../sandbox/sandbox-transport';
import type { DockerCommandRemote } from '../sandbox/docker-command-remote';

jest.mock('../sessions/acpx-sessions', () => ({
  ...jest.requireActual<typeof import('../sessions/acpx-sessions')>(
    '../sessions/acpx-sessions',
  ),
  runAcpxSessions: jest.fn(),
  runAcpxScreenshotDescribe: jest.fn(),
}));

const remote = {
  dockerBin: 'docker',
  exec: jest.fn(),
} as unknown as DockerCommandRemote;
const target = {
  sandboxId: 'bug-rca-test',
  directory: '/workspace',
  model: 'fixture',
  repoVersions: [{ repoKey: 'fixture', baseSha: 'a'.repeat(40) }],
};
const files = [
  {
    filename: 'image.png',
    mime: 'image/png' as const,
    content: new TextEncoder().encode('image'),
  },
];

describe('ACP agent service', () => {
  beforeEach(() => jest.resetAllMocks());

  it('requires a sandbox and rejects tool-enabled requests outside the analysis entry', async () => {
    const service = new BugRcaAcpxService(createDockerRunnerBackend(remote));
    await expect(service.createClient()).rejects.toThrow('Missing sandbox');
    const client = await service.createClient(target);
    await expect(service.createSession(client, 'x')).rejects.toThrow(
      'Missing sandbox',
    );
    await expect(service.promptAgentJson(client, 'x', 'p', '')).rejects.toThrow(
      'Missing sandbox',
    );
    await expect(
      service.promptAgentJson(client, 'x', 'p', '', undefined, { target }),
    ).rejects.toThrow('Use the ACP analysis entry point');
    expect(runAcpxSessions).not.toHaveBeenCalled();
    expect(runAcpxScreenshotDescribe).not.toHaveBeenCalled();
  });

  it('starts formal analysis once with the selected sandbox, source and original prompt', async () => {
    jest.mocked(runAcpxSessions).mockResolvedValue(analysisDelivery('report'));
    const service = new BugRcaAcpxService(createDockerRunnerBackend(remote));
    const analysisTarget = {
      ...target,
    };
    const client = await service.createClient(analysisTarget);
    const id = await service.createSession(client, 'analysis', analysisTarget);
    const options = { target: analysisTarget, acpxAnalysis: true };
    await expect(
      service.promptAgentJson(
        client,
        id,
        'original prompt',
        '',
        undefined,
        options,
      ),
    ).resolves.toEqual(analysisDelivery('report'));
    expect(runAcpxSessions).toHaveBeenCalledWith(
      expect.objectContaining({ execRunner: expect.any(Function) }),
      expect.objectContaining({
        sandboxId: target.sandboxId,
        sessionId: id,
        prompt: 'original prompt',
        repoVersions: target.repoVersions,
      }),
    );
    await expect(
      service.promptAgentJson(client, id, 'new prompt', '', undefined, options),
    ).rejects.toMatchObject({ code: 'REQUEST_FAILED' });
    expect(runAcpxSessions).toHaveBeenCalledTimes(1);
  });

  it('routes screenshot attachments to the isolated ACP invocation and parses its response', async () => {
    jest
      .mocked(runAcpxScreenshotDescribe)
      .mockResolvedValue('{"screenshots":[]}');
    const service = new BugRcaAcpxService(createDockerRunnerBackend(remote));
    const client = await service.createClient(target);
    await expect(
      service.promptAgentJson(
        client,
        'image',
        'describe',
        '',
        BUG_RCA_TOOLS_DISABLED,
        { target, files },
      ),
    ).resolves.toEqual({ screenshots: [] });
    expect(runAcpxScreenshotDescribe).toHaveBeenCalledWith(
      expect.objectContaining({ execRunner: expect.any(Function) }),
      expect.objectContaining({
        prompt: 'describe',
        attachments: [{ mediaType: 'image/png', data: 'aW1hZ2U=' }],
      }),
    );
    expect(runAcpxSessions).not.toHaveBeenCalled();
  });

  it('rejects empty screenshot data before transmission', async () => {
    const service = new BugRcaAcpxService(createDockerRunnerBackend(remote));
    const client = await service.createClient(target);
    await expect(
      service.promptAgentJson(
        client,
        'image',
        'describe',
        '',
        BUG_RCA_TOOLS_DISABLED,
        {
          target,
          files: [{ ...files[0], content: new Uint8Array() }],
        },
      ),
    ).rejects.toMatchObject({ code: 'REJECTED' });
    expect(runAcpxScreenshotDescribe).not.toHaveBeenCalled();
  });

  it.each([
    [new AcpxSessionsError('MODEL_ERROR', 'tool called'), 'MODEL_ERROR'],
    [new SandboxTransportError('lost'), 'TRANSPORT_LOST'],
  ])(
    'preserves the actionable screenshot failure code %s',
    async (error, code) => {
      jest.mocked(runAcpxScreenshotDescribe).mockRejectedValue(error);
      const service = new BugRcaAcpxService(createDockerRunnerBackend(remote));
      const client = await service.createClient(target);
      await expect(
        service.promptAgentJson(
          client,
          'image',
          'describe',
          '',
          BUG_RCA_TOOLS_DISABLED,
          { target, files },
        ),
      ).rejects.toMatchObject({ code });
    },
  );
});
