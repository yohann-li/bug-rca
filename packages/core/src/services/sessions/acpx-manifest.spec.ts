import { acpxDiagnosticsFixture } from '../../../test/helpers/acpx-diagnostics-fixture';
import { validateAcpxSessionManifest } from './acpx-manifest';

describe('ACP session manifest', () => {
  it('accepts an observed entry identity with optional agent identity', () => {
    const { manifest } = acpxDiagnosticsFixture();
    manifest.sessions[0].agentId = 'recorded-entry-agent';
    expect(validateAcpxSessionManifest(manifest)).toBe(true);
  });

  it('rejects fields outside the manifest contract', () => {
    const { manifest } = acpxDiagnosticsFixture();
    expect(validateAcpxSessionManifest({ ...manifest, unexpected: true })).toBe(
      false,
    );
  });

  it.each([
    [
      'entry session ID mismatch',
      (m: ReturnType<typeof acpxDiagnosticsFixture>['manifest']) => {
        m.entrySessionId = 'different-session-id';
      },
    ],
    [
      'sessionKey mismatch',
      (m: ReturnType<typeof acpxDiagnosticsFixture>['manifest']) => {
        m.sessions[0].sessionKey = 'worker-' + m.analysisId;
      },
    ],
    [
      'agent identity equal to its ACP session ID',
      (m: ReturnType<typeof acpxDiagnosticsFixture>['manifest']) => {
        m.sessions[0].agentId = m.sessions[0].sessionId;
      },
    ],
    [
      'multiple sessions',
      (m: ReturnType<typeof acpxDiagnosticsFixture>['manifest']) => {
        m.sessions.push({ ...m.sessions[0] });
      },
    ],
    [
      'turn count',
      (m: ReturnType<typeof acpxDiagnosticsFixture>['manifest']) => {
        m.sessions[0].turns = -1;
      },
    ],
  ])('rejects invalid %s', (_name, mutate) => {
    const { manifest } = acpxDiagnosticsFixture();
    mutate(manifest);
    expect(validateAcpxSessionManifest(manifest)).toBe(false);
  });
});
