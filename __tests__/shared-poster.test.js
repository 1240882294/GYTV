/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-var-requires */

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(80, 2),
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
const sharedPoster = require('@/lib/shared-poster');
const { deleteImageCache } = require('@/lib/media-cache');
const { createHash } = require('node:crypto');

function memoryKey(url) {
  const normalized = sharedPoster.normalizeSharedImageUrl(url);
  const id = createHash('sha256').update(normalized).digest('hex');
  return `shared-poster:${id}`;
}

describe('shared-poster', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gytv-shared-poster-'));
    process.env.SHARED_POSTER_STORE_DIR = tmpDir;
    process.env.SHARED_POSTER_STORE_MAX_MB = '512';
    imageFetch.fetchRemoteImage.mockClear();
  });

  afterEach(async () => {
    delete process.env.SHARED_POSTER_STORE_DIR;
    delete process.env.SHARED_POSTER_STORE_MAX_MB;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test('normalizeSharedImageUrl accepts http/https and rejects others', () => {
    expect(sharedPoster.normalizeSharedImageUrl('//img.example.com/a.jpg')).toBe(
      'https://img.example.com/a.jpg',
    );
    expect(
      sharedPoster.normalizeSharedImageUrl('https://img.example.com/a.jpg'),
    ).toBe('https://img.example.com/a.jpg');
    expect(sharedPoster.normalizeSharedImageUrl('ftp://x/a.jpg')).toBe('');
    expect(sharedPoster.normalizeSharedImageUrl('')).toBe('');
    expect(sharedPoster.normalizeSharedImageUrl('not-a-url')).toBe('');
  });

  test('ensureSharedPoster fetches once and reuses disk after memory loss', async () => {
    const url = 'https://img.example.com/shared-a.jpg';
    const first = await sharedPoster.ensureSharedPoster(url);
    expect(first).not.toBeNull();
    expect(first.source).toBe('remote');
    expect(Buffer.from(first.data).equals(PNG_BYTES)).toBe(true);
    expect(imageFetch.fetchRemoteImage).toHaveBeenCalledTimes(1);
    const imgs = (await fs.readdir(tmpDir)).filter((n) => n.endsWith('.img'));
    expect(imgs.length).toBe(1);

    // 模拟进程重启：清空内存，仍可从磁盘命中
    deleteImageCache(memoryKey(url));
    const second = await sharedPoster.ensureSharedPoster(url);
    expect(second).not.toBeNull();
    expect(second.source).toBe('disk');
    expect(Buffer.from(second.data).equals(PNG_BYTES)).toBe(true);
    expect(imageFetch.fetchRemoteImage).toHaveBeenCalledTimes(1);
  });

  test('saveSharedPoster serves memory hit and delete removes files', async () => {
    const url = 'https://img.example.com/shared-b.jpg';
    await sharedPoster.saveSharedPoster(url, new Uint8Array(PNG_BYTES), 'image/png');
    const hit = await sharedPoster.getStoredSharedPoster(url);
    expect(hit.source).toBe('memory');
    await sharedPoster.deleteStoredSharedPoster(url);
    expect(await sharedPoster.getStoredSharedPoster(url)).toBeNull();
    const imgs = (await fs.readdir(tmpDir)).filter((n) => n.endsWith('.img'));
    expect(imgs.length).toBe(0);
  });

  test('prewarmSharedPosters skips cached and fetches missing posters', async () => {
    const cached = 'https://img.example.com/shared-cached.jpg';
    const missing = 'https://img.example.com/shared-missing.jpg';
    await sharedPoster.saveSharedPoster(
      cached,
      new Uint8Array(PNG_BYTES),
      'image/png',
    );
    sharedPoster.prewarmSharedPosters(
      [cached, missing, missing, 'https://img.example.com/shared-missing.jpg'],
      10,
    );
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const stored = await sharedPoster.getStoredSharedPoster(missing);
      if (stored) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const stored = await sharedPoster.getStoredSharedPoster(missing);
    expect(stored).not.toBeNull();
    expect(imageFetch.fetchRemoteImage).toHaveBeenCalledTimes(1);
  });

  test('trim keeps disk cache under configured max size', async () => {
    process.env.SHARED_POSTER_STORE_MAX_MB = '0.00005';
    await sharedPoster.saveSharedPoster(
      'https://img.example.com/trim-1.jpg',
      new Uint8Array(PNG_BYTES),
      'image/png',
    );
    await sharedPoster.saveSharedPoster(
      'https://img.example.com/trim-2.jpg',
      new Uint8Array(PNG_BYTES),
      'image/png',
    );
    await sharedPoster.trimSharedPosterStore();
    const imgs = (await fs.readdir(tmpDir)).filter((n) => n.endsWith('.img'));
    expect(imgs.length).toBe(0);
  });
});
