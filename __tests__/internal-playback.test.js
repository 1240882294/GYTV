/** @jest-environment node */

/* global describe, expect, it */

const {
  resolveInternalPlaybackUrl,
  unwrapInternalProxyPlaybackUrl,
} = require('../src/lib/internal-playback');

function makeRequest(url, host) {
  return {
    headers: new Headers({ host }),
    url,
    nextUrl: new URL(url),
  };
}

describe('internal playback url detection', () => {
  const proxyUrl =
    'http://127.0.0.1:13020/api/proxy/m3u8-filter?url=' +
    encodeURIComponent('https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8') +
    '&referer=' +
    encodeURIComponent('https://test-streams.mux.dev/') +
    '&sig=abc';

  it('recognizes same-origin signed proxy URLs', () => {
    const found = resolveInternalPlaybackUrl(
      makeRequest(
        'http://127.0.0.1:13020/api/playback/probe',
        '127.0.0.1:13020',
      ),
      proxyUrl,
    );
    expect(found).toBe(proxyUrl);
  });

  it('treats loopback aliases (localhost vs 127.0.0.1) as the same origin', () => {
    const localhostUrl = proxyUrl.replace('127.0.0.1', 'localhost');
    const found = resolveInternalPlaybackUrl(
      makeRequest(
        'http://127.0.0.1:13020/api/playback/probe',
        '127.0.0.1:13020',
      ),
      localhostUrl,
    );
    expect(found).toBe(localhostUrl);
  });

  it('recognizes signed proxy URLs forwarded through another host', () => {
    const publicUrl = proxyUrl.replace('127.0.0.1:13020', 'tv.example.com');
    const found = resolveInternalPlaybackUrl(
      makeRequest('http://localhost:3000/api/playback/probe', 'localhost:3000'),
      publicUrl,
    );
    expect(found).toBe(publicUrl);
  });

  it('does not treat unsigned external paths as internal', () => {
    const externalUrl = proxyUrl
      .replace('127.0.0.1:13020', 'tv.example.com')
      .replace('&sig=abc', '');
    expect(
      resolveInternalPlaybackUrl(
        makeRequest(
          'http://127.0.0.1:13020/api/playback/probe',
          '127.0.0.1:13020',
        ),
        externalUrl,
      ),
    ).toBeNull();
  });

  it('does not treat external media urls as internal', () => {
    expect(
      resolveInternalPlaybackUrl(
        makeRequest(
          'http://127.0.0.1:13020/api/playback/probe',
          '127.0.0.1:13020',
        ),
        'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
      ),
    ).toBeNull();
  });

  it('unwraps signed proxy URL into upstream url and referer', () => {
    expect(unwrapInternalProxyPlaybackUrl(proxyUrl)).toEqual({
      clientUrl: proxyUrl,
      upstreamUrl: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
      referer: 'https://test-streams.mux.dev/',
    });
  });

  it('does not unwrap asset proxy or non-http upstream urls', () => {
    expect(
      unwrapInternalProxyPlaybackUrl(
        'http://127.0.0.1:13020/api/proxy/m3u8-asset?url=' +
          encodeURIComponent('https://cdn.example.com/a.ts') +
          '&sig=abc',
      ),
    ).toBeNull();
    expect(
      unwrapInternalProxyPlaybackUrl(
        'http://127.0.0.1:13020/api/proxy/m3u8-filter?url=' +
          encodeURIComponent('file:///etc/passwd') +
          '&sig=abc',
      ),
    ).toBeNull();
  });
});
