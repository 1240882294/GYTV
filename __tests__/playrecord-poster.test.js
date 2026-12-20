/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-var-requires */

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(80, 1),
]);

jest.mock('@/lib/image-fetch', () => {
  const actual = jest.requireActual('@/lib/image-fetch');
  return {
    ...actual,
    assertPublicHttpUrl: jest.fn(async () => undefined),
    fetchRemoteImage: jest.fn(async () => ({
      data: PNG_BYTES,
      contentType: 'image/png',
      recognizable: true,
    })),
  };
});

const imageFetch = require('@/lib/image-fetch');
const poster = require('@/lib/playrecord-poster');

describe('playrecord-poster', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gytv-poster-test-'));
    process.env.POSTER_STORE_DIR = tmpDir;
    process.env.POSTER_STORE_MAX_MB = '512';
    imageFetch.fetchRemoteImage.mockClear();
  });

  afterEach(async () => {
    delete process.env.POSTER_STORE_DIR;
    delete process.env.POSTER_STORE_MAX_MB;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test('normalizeCoverSource resolves image-proxy and absolute urls', () => {
    expect(
      poster.normalizeCoverSource(
        '/api/image-proxy?url=' +
          encodeURIComponent('https://img.example.com/a.jpg'),
      ),
    ).toBe('https://img.example.com/a.jpg');
    expect(
      poster.normalizeCoverSource(
        'https://tv.example.com/api/image-proxy?url=' +
          encodeURIComponent('https://img.example.com/b.jpg'),
      ),
    ).toBe('https://img.example.com/b.jpg');
    expect(poster.normalizeCoverSource('//img.example.com/c.jpg')).toBe(
      'https://img.example.com/c.jpg',
    );
    expect(poster.normalizeCoverSource('http://img.example.com/d.jpg')).toBe(
      'http://img.example.com/d.jpg',
    );
    expect(poster.normalizeCoverSource('/api/playrecords/poster?key=a%2B1')).toBe(
      '',
    );
    expect(poster.normalizeCoverSource('/other/local/path')).toBe('');
    expect(poster.normalizeCoverSource('')).toBe('');
  });

  test('buildServerCoverUrl generates versioned server poster address', () => {
    const url = poster.buildServerCoverUrl(
      'mock+1001',
      'https://img.example.com/a.jpg',
    );
    expect(url).toMatch(
      /^\/api\/playrecords\/poster\?key=mock%2B1001&v=[0-9a-f]{10}$/,
    );
    expect(
      poster.buildServerCoverUrl('mock+1001', 'https://img.example.com/a.jpg'),
    ).toBe(url);
    expect(poster.buildServerCoverUrl('mock+1001', '')).toBe('');
  });

  test('ensurePosterStored fetches once, persists to disk and reuses for new devices', async () => {
    const first = await poster.ensurePosterStored(
      'alice',
      'mock+1001',
      '/api/image-proxy?url=' + encodeURIComponent('https://img.example.com/a.jpg'),
    );
    expect(first).not.toBeNull();
    expect(first.source).toBe('remote');
    expect(first.contentType).toBe('image/png');
    expect(Buffer.from(first.data).equals(PNG_BYTES)).toBe(true);
    expect(imageFetch.fetchRemoteImage).toHaveBeenCalledTimes(1);

    // 模拟重启进程：清空内存图片缓存，仍可从磁盘返回
    const { deleteImageCache } = require('@/lib/media-cache');
    deleteImageCache(
      `playrecords-poster:${require('node:crypto')
        .createHash('sha256')
        .update('alice\nmock+1001')
        .digest('hex')}`,
    );
    const second = await poster.getOrFetchStoredPoster(
      'alice',
      'mock+1001',
      '/api/image-proxy?url=' + encodeURIComponent('https://img.example.com/a.jpg'),
    );
    expect(second).not.toBeNull();
    expect(second.source).toBe('disk');
    expect(Buffer.from(second.data).equals(PNG_BYTES)).toBe(true);
    expect(imageFetch.fetchRemoteImage).toHaveBeenCalledTimes(1);

    // 其它用户同名 key 互不共享
    const otherUser = await poster.getStoredPoster('bob', 'mock+1001');
    expect(otherUser).toBeNull();
  });

  test('deleteStoredPoster removes disk files and cache', async () => {
    await poster.ensurePosterStored(
      'alice',
      'mock+2001',
      'https://img.example.com/x.jpg',
    );
    const files = await fs.readdir(tmpDir);
    expect(files.filter((n) => n.endsWith('.img')).length).toBe(1);
    await poster.deleteStoredPoster('alice', 'mock+2001');
    const remaining = (await fs.readdir(tmpDir)).filter((n) => n.endsWith('.img'));
    expect(remaining.length).toBe(0);
    expect(await poster.getStoredPoster('alice', 'mock+2001')).toBeNull();
  });

  test('fetch failure returns existing stored poster when refreshing', async () => {
    await poster.ensurePosterStored(
      'alice',
      'mock+3001',
      'https://img.example.com/old.jpg',
    );
    imageFetch.fetchRemoteImage.mockRejectedValueOnce(
      new Error('network down'),
    );
    const refreshed = await poster.ensurePosterStored(
      'alice',
      'mock+3001',
      'https://img.example.com/new.jpg',
      { refresh: true },
    );
    expect(refreshed).not.toBeNull();
    expect(Buffer.from(refreshed.data).equals(PNG_BYTES)).toBe(true);
  });

  test('trim keeps disk cache under configured max size', async () => {
    process.env.POSTER_STORE_MAX_MB = '0.00005'; // ~52 字节，单张 88 字节也放不下
    await poster.ensurePosterStored('alice', 'mock+4001', 'https://img.example.com/1.jpg');
    await poster.ensurePosterStored('alice', 'mock+4002', 'https://img.example.com/2.jpg');
    await poster.trimPosterStore();
    const imgs = (await fs.readdir(tmpDir)).filter((n) => n.endsWith('.img'));
    expect(imgs.length).toBe(0);
  });
});
