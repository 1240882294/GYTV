/** @jest-environment node */

/* global describe, expect, it, jest */

const {
  probePlaybackUrl,
} = require('../src/lib/playback-probe');

describe('playback probe overall budget', () => {
  it('returns partial within the budget when upstream stalls', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          if (init && init.signal) {
            init.signal.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }
        }),
    );

    try {
      const startedAt = Date.now();
      const result = await probePlaybackUrl(
        'https://8.8.8.8/slow-movie.m3u8',
        {
          request: new Request('https://example.com/api/playback/probe'),
          timeoutMs: 260,
          mediaType: 'hls',
        },
      );
      const elapsed = Date.now() - startedAt;

      expect(result.status).toBe('partial');
      expect(result.hasError).toBe(false);
      expect(result.failureKind).toBe('timeout');
      expect(result.resolvedUrl).toBe(
        'https://8.8.8.8/slow-movie.m3u8',
      );
      expect(elapsed).toBeLessThan(800);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
