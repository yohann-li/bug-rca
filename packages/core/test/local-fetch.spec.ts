import { localFixtureFetch } from './local-fetch';
describe('default verification external fetch boundary', () => {
  it('rejects an external fixture URL before invoking transport', () => {
    const transport = jest.fn();
    expect(() =>
      localFixtureFetch(transport)('https://external.example/fixture'),
    ).toThrow('allow only loopback requests');
    expect(transport).not.toHaveBeenCalled();
  });
  it('forces manual redirects even if a caller requests follow', async () => {
    const transport = jest.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://external.example/' },
      }),
    );
    const response = await localFixtureFetch(transport)(
      'http://127.0.0.1:1234/fixture',
      { redirect: 'follow' },
    );
    expect(response.status).toBe(302);
    expect(transport).toHaveBeenCalledWith('http://127.0.0.1:1234/fixture', {
      redirect: 'manual',
    });
  });
});
