import type { RcaConfigPort } from '../contracts/ports';
import { resolveBugRcaResourceOwner } from './resource-owner';

describe('RCA resource owner', () => {
  it('derives a stable owner from the analysis workspace', () => {
    const config = { get: () => undefined };
    const first = resolveBugRcaResourceOwner(config, '/work/a');
    expect(first).toMatch(/^rca-[a-f0-9]{24}$/);
    expect(resolveBugRcaResourceOwner(config, '/work/a')).toBe(first);
    expect(resolveBugRcaResourceOwner(config, '/work/b')).not.toBe(first);
  });

  it('supports explicit deployment owners and rejects label injection', () => {
    const owner = (value: string) =>
      resolveBugRcaResourceOwner(
        {
          get: (key) => (key === 'BUG_RCA_RESOURCE_OWNER' ? value : undefined),
        } as Pick<RcaConfigPort, 'get'>,
        '/any',
      );
    expect(owner('team-a')).toBe('team-a');
    expect(owner('a'.repeat(64))).toHaveLength(64);
    for (const invalid of ['a'.repeat(65), '-a', 'a,b=c', 'a\nb'])
      expect(() => owner(invalid)).toThrow('BUG_RCA_RESOURCE_OWNER');
  });
});
