/** Default tests may contact loopback HTTP fixtures and never follow redirects. */
export function localFixtureFetch(transport: typeof fetch): typeof fetch {
  return (input, init) => {
    const url = new URL(
      typeof input === 'string' || input instanceof URL ? input : input.url,
    );
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    ) {
      throw new Error(
        'RCA tests allow only loopback requests. Use a test adapter for ' +
          url.hostname,
      );
    }
    return transport(input, { ...init, redirect: 'manual' });
  };
}
