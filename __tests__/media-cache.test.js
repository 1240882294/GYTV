/**
 * @jest-environment node
 */

const cache = require('../src/lib/media-cache.ts');

describe('media-cache (TTL + LRU + 容量上限)', () => {
  beforeEach(() => {
    cache.clearMediaCaches();
  });

  test('JSON 缓存读写与 TTL 过期', () => {
    cache.setMediaCache('k1', { a: 1 }, 60);
    expect(cache.getMediaCache('k1')).toEqual({ a: 1 });
    expect(cache.getMediaCache('missing')).toBeNull();

    cache.setMediaCache('k2', 'hello', 0.001);
    return new Promise((resolve) => {
      setTimeout(() => {
        expect(cache.getMediaCache('k2')).toBeNull();
        const stats = cache.getMediaCacheStats().media;
        expect(stats.expired).toBeGreaterThanOrEqual(1);
        resolve(undefined);
      }, 20);
    });
  });

  test('withMediaCache 命中缓存后不再执行 loader', async () => {
    let calls = 0;
    const loader = async () => {
      calls += 1;
      return { value: calls };
    };
    const first = await cache.withMediaCache('home-test', 60, loader);
    const second = await cache.withMediaCache('home-test', 60, loader);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.value).toEqual({ value: 1 });
    expect(calls).toBe(1);
  });

  test('超出条目上限时按 LRU 淘汰最久未使用的条目', () => {
    const cfg = cache.mediaCacheConfig();
    // 使用一个极小容量的临时验证：通过写入大量条目触发淘汰
    const maxEntries = cfg.mediaMaxEntries;
    cache.setMediaCache('oldest', 'x', 300);
    // 命中一次，让它变成最近使用
    expect(cache.getMediaCache('oldest')).toBe('x');

    for (let i = 0; i < maxEntries + 5; i += 1) {
      cache.setMediaCache(`key-${i}`, `v-${i}`, 300);
    }
    const stats = cache.getMediaCacheStats().media;
    expect(stats.entries).toBeLessThanOrEqual(maxEntries);
    expect(stats.evictions).toBeGreaterThan(0);
    // 最近写入的条目仍在
    expect(cache.getMediaCache(`key-${maxEntries + 4}`)).toBe(`v-${maxEntries + 4}`);
    // 最久未使用的最早条目已被淘汰
    expect(cache.getMediaCache('oldest')).toBeNull();
  });

  test('图片缓存按字节容量计算并支持命中统计', () => {
    const data = new Uint8Array(1024);
    cache.setImageCache('https://example.com/a.jpg', data, 'image/jpeg', 60);
    const hit = cache.getImageCache('https://example.com/a.jpg');
    expect(hit).not.toBeNull();
    expect(hit.contentType).toBe('image/jpeg');
    expect(hit.data.byteLength).toBe(1024);

    const stats = cache.getMediaCacheStats().image;
    expect(stats.entries).toBe(1);
    expect(stats.bytes).toBeGreaterThanOrEqual(1024);
    expect(stats.hits).toBe(1);
    expect(stats.maxBytes).toBeGreaterThan(0);
  });

  test('清空缓存后统计归零', () => {
    cache.setMediaCache('a', 'b', 60);
    cache.setImageCache('img', new Uint8Array(10), 'image/png', 60);
    cache.clearMediaCaches();
    const stats = cache.getMediaCacheStats();
    expect(stats.media.entries).toBe(0);
    expect(stats.media.bytes).toBe(0);
    expect(stats.image.entries).toBe(0);
    expect(stats.image.bytes).toBe(0);
  });

  test('单条数据超过容量上限一半时仍遵循容量约束', () => {
    const cfg = cache.mediaCacheConfig();
    // 写入超过缓存总容量的字符串不应抛错
    const huge = 'x'.repeat(Math.floor(cfg.mediaMaxBytes) + 10);
    cache.setMediaCache('huge', huge, 60);
    const stats = cache.getMediaCacheStats().media;
    expect(stats.bytes).toBeLessThanOrEqual(stats.maxBytes);
  });
});
