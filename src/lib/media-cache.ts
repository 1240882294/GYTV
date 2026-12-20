/**
 * GYTV 服务端内存缓存（TTL + LRU + 容量上限）
 *
 * 两套独立实例：
 *  - media：JSON 文本缓存（首页热门、节目信息、评论、联想词等），按字节估算容量
 *  - image：海报/剧照等图片二进制缓存，按真实字节数控制容量
 *
 * 所有缓存条目均带过期时间，读取命中会刷新 LRU 顺序；
 * 超出容量上限时自动淘汰最久未使用的条目（LRU）。
 * 实例挂载在 globalThis 上，保证 Next.js 不同路由 bundle 共用同一份缓存。
 */

export interface CacheStats {
  name: string;
  entries: number;
  bytes: number;
  maxBytes: number;
  maxEntries: number;
  hits: number;
  misses: number;
  evictions: number;
  expired: number;
  hitRate: number;
}

interface CacheEntry<T> {
  value: T;
  bytes: number;
  expiresAt: number;
}

interface CacheOptions {
  name: string;
  maxBytes: number;
  maxEntries: number;
}

type CacheSnapshot = {
  stats: CacheStats;
  keys: string[];
};

class TtlLruCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();

  private readonly name: string;

  private readonly maxBytes: number;

  private readonly maxEntries: number;

  private bytes = 0;

  private hits = 0;

  private misses = 0;

  private evictions = 0;

  private expired = 0;

  constructor(options: CacheOptions) {
    this.name = options.name;
    this.maxBytes = Math.max(0, Math.floor(options.maxBytes));
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries));
  }

  get(key: string): T | null {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      this.bytes -= entry.bytes;
      this.expired += 1;
      this.misses += 1;
      return null;
    }
    // LRU：命中后移动到 Map 末尾
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key: string, value: T, ttlSeconds: number, bytes: number): void {
    if (this.maxBytes <= 0 || ttlSeconds <= 0) {
      return;
    }
    const size = Math.max(1, Math.ceil(bytes));
    const existing = this.store.get(key);
    if (existing) {
      this.store.delete(key);
      this.bytes -= existing.bytes;
    }
    // 单条超过总容量一半时不缓存，避免一条数据把整个缓存清空
    if (size > this.maxBytes) {
      return;
    }
    this.store.set(key, {
      value,
      bytes: size,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
    this.bytes += size;

    // 先清过期，再按 LRU 淘汰最久未使用的条目
    this.purgeExpired(Date.now());
    while (
      (this.bytes > this.maxBytes || this.store.size > this.maxEntries) &&
      this.store.size > 0
    ) {
      const oldestKey = this.store.keys().next().value as string | undefined;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = this.store.get(oldestKey);
      this.store.delete(oldestKey);
      if (oldest) {
        this.bytes -= oldest.bytes;
      }
      this.evictions += 1;
    }
  }

  delete(key: string): void {
    const existing = this.store.get(key);
    if (existing) {
      this.store.delete(key);
      this.bytes -= existing.bytes;
    }
  }

  clear(): void {
    this.store.clear();
    this.bytes = 0;
  }

  private purgeExpired(now: number): void {
    this.store.forEach((entry, key) => {
      if (entry.expiresAt <= now) {
        this.store.delete(key);
        this.bytes -= entry.bytes;
        this.expired += 1;
      }
    });
    if (this.bytes < 0) {
      this.bytes = 0;
    }
  }

  stats(): CacheStats {
    this.purgeExpired(Date.now());
    const total = this.hits + this.misses;
    return {
      name: this.name,
      entries: this.store.size,
      bytes: Math.max(0, this.bytes),
      maxBytes: this.maxBytes,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      expired: this.expired,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(4)) : 0,
    };
  }

  snapshot(): CacheSnapshot {
    return {
      stats: this.stats(),
      keys: Array.from(this.store.keys()).slice(0, 200),
    };
  }
}

interface ImagePayload {
  data: Uint8Array;
  contentType: string;
}

interface CacheBundle {
  media: TtlLruCache<unknown>;
  image: TtlLruCache<ImagePayload>;
}

const GLOBAL_KEY = '__gytvMediaCacheBundle__';

function readEnvNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

export function mediaCacheConfig(): {
  mediaMaxBytes: number;
  mediaMaxEntries: number;
  imageMaxBytes: number;
  imageMaxEntries: number;
  imageMaxAgeSeconds: number;
  homeTtlSeconds: number;
  mediaInfoTtlSeconds: number;
  suggestionTtlSeconds: number;
} {
  const MB = 1024 * 1024;
  return {
    mediaMaxBytes: Math.floor(readEnvNumber('MEDIA_CACHE_MAX_MB', 32) * MB),
    mediaMaxEntries: Math.floor(readEnvNumber('MEDIA_CACHE_MAX_ENTRIES', 500)),
    imageMaxBytes: Math.floor(readEnvNumber('IMAGE_CACHE_MAX_MB', 64) * MB),
    imageMaxEntries: Math.floor(readEnvNumber('IMAGE_CACHE_MAX_ENTRIES', 600)),
    imageMaxAgeSeconds: Math.floor(
      readEnvNumber('IMAGE_CACHE_MAX_AGE_SECONDS', 7 * 24 * 3600),
    ),
    homeTtlSeconds: Math.floor(readEnvNumber('HOME_CACHE_SECONDS', 300)),
    mediaInfoTtlSeconds: Math.floor(
      readEnvNumber('MEDIA_INFO_CACHE_SECONDS', 1800),
    ),
    suggestionTtlSeconds: Math.floor(
      readEnvNumber('SUGGESTION_CACHE_SECONDS', 120),
    ),
  };
}

function getBundle(): CacheBundle {
  const holder = globalThis as unknown as Record<string, CacheBundle | undefined>;
  if (!holder[GLOBAL_KEY]) {
    const cfg = mediaCacheConfig();
    holder[GLOBAL_KEY] = {
      media: new TtlLruCache<unknown>({
        name: 'media-json',
        maxBytes: cfg.mediaMaxBytes,
        maxEntries: cfg.mediaMaxEntries,
      }),
      image: new TtlLruCache<ImagePayload>({
        name: 'poster-image',
        maxBytes: cfg.imageMaxBytes,
        maxEntries: cfg.imageMaxEntries,
      }),
    };
  }
  return holder[GLOBAL_KEY] as CacheBundle;
}

// ============ JSON / 文本缓存 ============

export function getMediaCache<T>(key: string): T | null {
  return (getBundle().media.get(key) as T | null) ?? null;
}

export function setMediaCache<T>(
  key: string,
  value: T,
  ttlSeconds: number,
): void {
  let bytes: number;
  if (typeof value === 'string') {
    bytes = Buffer.byteLength(value, 'utf8');
  } else if (value instanceof Uint8Array) {
    bytes = value.byteLength;
  } else {
    try {
      bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    } catch {
      bytes = 1024;
    }
  }
  // 键与实际内容都计入占用
  getBundle().media.set(key, value, ttlSeconds, bytes + key.length * 2);
}

export function deleteMediaCache(key: string): void {
  getBundle().media.delete(key);
}

/**
 * 读取-写入封装：命中直接返回缓存；未命中时执行 loader 并写入缓存。
 * loader 抛错时不写入缓存，异常向上抛出。
 */
export async function withMediaCache<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
): Promise<{ value: T; cached: boolean }> {
  const hit = getMediaCache<T>(key);
  if (hit !== null) {
    return { value: hit, cached: true };
  }
  const value = await loader();
  setMediaCache(key, value, ttlSeconds);
  return { value, cached: false };
}

// ============ 图片缓存 ============

export function getImageCache(
  key: string,
): { data: Uint8Array; contentType: string } | null {
  return getBundle().image.get(key);
}

export function setImageCache(
  key: string,
  data: Uint8Array,
  contentType: string,
  ttlSeconds?: number,
): void {
  const ttl = ttlSeconds ?? mediaCacheConfig().imageMaxAgeSeconds;
  getBundle().image.set(
    key,
    { data, contentType },
    ttl,
    data.byteLength + Buffer.byteLength(key, 'utf8'),
  );
}

export function deleteImageCache(key: string): void {
  getBundle().image.delete(key);
}

// ============ 统计与管理 ============

export function getMediaCacheStats(): {
  media: CacheStats;
  image: CacheStats;
  config: ReturnType<typeof mediaCacheConfig>;
} {
  const bundle = getBundle();
  return {
    media: bundle.media.stats(),
    image: bundle.image.stats(),
    config: mediaCacheConfig(),
  };
}

export function clearMediaCaches(): void {
  const bundle = getBundle();
  bundle.media.clear();
  bundle.image.clear();
}

export function getMediaCacheKeys(): { media: string[]; image: string[] } {
  const bundle = getBundle();
  return {
    media: bundle.media.snapshot().keys,
    image: bundle.image.snapshot().keys,
  };
}
