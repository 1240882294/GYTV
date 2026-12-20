import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  IMAGE_FETCH_TIMEOUT_MS,
  assertPublicHttpUrl,
  fetchRemoteImage,
} from './image-fetch';
import { deleteImageCache, getImageCache, setImageCache } from './media-cache';

/**
 * 公共海报 / 剧照服务端持久化缓存（v2.3.6）：
 *  - 所有终端、所有用户共用的首页热门/详情/搜索图片统一按图片地址哈希写入服务端磁盘
 *    （默认 .cache/shared-posters，SHARED_POSTER_STORE_DIR 可调）
 *  - 默认容量上限 512MB（SHARED_POSTER_STORE_MAX_MB 可调），超出按最近使用时间 LRU 清理
 *  - 命中顺序：内存图片缓存 → 磁盘 → 回源抓取后落盘
 *  - 供 /api/image-proxy 直接复用；/api/home 计算完成时会后台预热全部分类海报
 */

const STORE_SYMBOL = Symbol.for('gytv.shared.poster.store');
const DEFAULT_MAX_MB = 512;
const MAX_BACKGROUND_TASKS = 2;
const MIN_VALID_BYTES = 64;
const TRIM_INTERVAL_MS = 30_000;

interface SharedPosterMeta {
  contentType: string;
  sourceUrl: string;
  savedAt: number;
}

export interface StoredSharedPoster {
  data: Uint8Array;
  contentType: string;
  source: 'memory' | 'disk' | 'remote';
}

interface SharedPosterState {
  inflight: Map<string, Promise<StoredSharedPoster | null>>;
  queue: Array<() => Promise<void>>;
  queuedKeys: Set<string>;
  active: number;
  lastTrimAt: number;
}

function getState(): SharedPosterState {
  const holder = globalThis as typeof globalThis & {
    [STORE_SYMBOL]?: SharedPosterState;
  };
  if (!holder[STORE_SYMBOL]) {
    holder[STORE_SYMBOL] = {
      inflight: new Map(),
      queue: [],
      queuedKeys: new Set(),
      active: 0,
      lastTrimAt: 0,
    };
  }
  return holder[STORE_SYMBOL] as SharedPosterState;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function primaryDir(): string {
  const custom = (process.env.SHARED_POSTER_STORE_DIR || '').trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(process.cwd(), '.cache', 'shared-posters');
}

function fallbackDir(): string {
  return path.join(os.tmpdir(), 'gytv-shared-posters');
}

function dirCandidates(): string[] {
  const primary = primaryDir();
  const fallback = fallbackDir();
  return primary === fallback ? [primary] : [primary, fallback];
}

function memoryKey(id: string): string {
  return `shared-poster:${id}`;
}

function maxStoreBytes(): number {
  const raw = Number(process.env.SHARED_POSTER_STORE_MAX_MB || DEFAULT_MAX_MB);
  const mb = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_MB;
  return Math.floor(mb * 1024 * 1024);
}

/** 标准化公共图片地址为 http/https 绝对地址；非法返回空字符串。 */
export function normalizeSharedImageUrl(raw: string): string {
  let value = (raw || '').trim();
  if (!value) return '';
  if (value.startsWith('//')) {
    value = `https:${value}`;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

function inferContentType(data: Uint8Array): string {
  if (
    data.length >= 3 &&
    data[0] === 0xff &&
    data[1] === 0xd8 &&
    data[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    data.length >= 4 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return 'image/png';
  }
  if (
    data.length >= 4 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38
  ) {
    return 'image/gif';
  }
  if (
    data.length >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46
  ) {
    return 'image/webp';
  }
  return 'image/jpeg';
}

async function readDiskPoster(
  id: string,
): Promise<Omit<StoredSharedPoster, 'source'> | null> {
  for (const dir of dirCandidates()) {
    const imgPath = path.join(dir, `${id}.img`);
    const metaPath = path.join(dir, `${id}.json`);
    try {
      const data = await fs.readFile(imgPath);
      if (data.byteLength < MIN_VALID_BYTES) continue;
      let contentType = '';
      try {
        const parsed = JSON.parse(
          await fs.readFile(metaPath, 'utf8'),
        ) as Partial<SharedPosterMeta>;
        if (parsed && typeof parsed.contentType === 'string') {
          contentType = parsed.contentType;
        }
      } catch {
        contentType = '';
      }
      // 触摸 mtime 作为 LRU 使用时间
      const now = new Date();
      await fs.utimes(imgPath, now, now).catch(() => undefined);
      return {
        data: new Uint8Array(data),
        contentType: contentType || inferContentType(new Uint8Array(data)),
      };
    } catch {
      // 尝试下一个候选目录
    }
  }
  return null;
}

async function writeDiskPoster(
  id: string,
  data: Uint8Array,
  contentType: string,
  sourceUrl: string,
): Promise<boolean> {
  const meta: SharedPosterMeta = {
    contentType,
    sourceUrl,
    savedAt: Date.now(),
  };
  for (const dir of dirCandidates()) {
    try {
      await fs.mkdir(dir, { recursive: true });
      const imgPath = path.join(dir, `${id}.img`);
      const metaPath = path.join(dir, `${id}.json`);
      const imgTmp = `${imgPath}.${process.pid}.${Date.now()}.part`;
      const metaTmp = `${metaPath}.${process.pid}.${Date.now()}.part`;
      await fs.writeFile(imgTmp, data);
      await fs.rename(imgTmp, imgPath);
      await fs.writeFile(metaTmp, JSON.stringify(meta), 'utf8');
      await fs.rename(metaTmp, metaPath);
      return true;
    } catch {
      // 主目录不可写时回退到临时目录
    }
  }
  return false;
}

/** 读取已落盘的公共海报（内存 → 磁盘），不存在返回 null。 */
export async function getStoredSharedPoster(
  url: string,
): Promise<StoredSharedPoster | null> {
  const normalized = normalizeSharedImageUrl(url);
  if (!normalized) return null;
  const id = sha256(normalized);
  const cached = getImageCache(memoryKey(id));
  if (cached) {
    return {
      data: cached.data,
      contentType: cached.contentType,
      source: 'memory',
    };
  }
  const disk = await readDiskPoster(id);
  if (!disk) return null;
  setImageCache(memoryKey(id), disk.data, disk.contentType);
  return { ...disk, source: 'disk' };
}

/** 写入公共海报缓存（内存 + 磁盘，并在需要时按容量上限清理旧图）。 */
export async function saveSharedPoster(
  url: string,
  data: Uint8Array,
  contentType: string,
): Promise<boolean> {
  const normalized = normalizeSharedImageUrl(url);
  if (!normalized || !data || data.byteLength < MIN_VALID_BYTES) {
    return false;
  }
  const id = sha256(normalized);
  setImageCache(memoryKey(id), data, contentType);
  const saved = await writeDiskPoster(id, data, contentType, normalized);
  scheduleTrim();
  return saved;
}

/**
 * 确保公共海报已缓存：已有（内存/磁盘）直接返回；否则回源抓取并落盘。
 * 抓取失败返回已有缓存或 null。
 */
export async function ensureSharedPoster(
  url: string,
): Promise<StoredSharedPoster | null> {
  const normalized = normalizeSharedImageUrl(url);
  if (!normalized) return null;
  const existing = await getStoredSharedPoster(normalized);
  if (existing) return existing;

  const state = getState();
  const id = sha256(normalized);
  const running = state.inflight.get(id);
  if (running) return running;

  const task = (async (): Promise<StoredSharedPoster | null> => {
    try {
      const parsed = new URL(normalized);
      await assertPublicHttpUrl(parsed);
      const image = await fetchRemoteImage(parsed, IMAGE_FETCH_TIMEOUT_MS);
      if (!image.data || image.data.byteLength < MIN_VALID_BYTES) {
        throw new Error('公共海报内容为空');
      }
      setImageCache(memoryKey(id), image.data, image.contentType);
      await writeDiskPoster(id, image.data, image.contentType, normalized);
      scheduleTrim();
      return {
        data: image.data,
        contentType: image.contentType,
        source: 'remote',
      };
    } catch (error) {
      console.warn(
        `[shared-poster] 缓存公共海报失败 url=${normalized}:`,
        error instanceof Error ? error.message : error,
      );
      return null;
    } finally {
      state.inflight.delete(id);
    }
  })();

  state.inflight.set(id, task);
  return task;
}

function enqueueBackground(
  dedupeKey: string,
  task: () => Promise<void>,
): void {
  const state = getState();
  if (state.queuedKeys.has(dedupeKey)) {
    return;
  }
  state.queuedKeys.add(dedupeKey);
  state.queue.push(async () => {
    try {
      await task();
    } catch {
      // 后台任务失败不影响主流程
    } finally {
      state.queuedKeys.delete(dedupeKey);
    }
  });
  pumpQueue();
}

function pumpQueue(): void {
  const state = getState();
  while (state.active < MAX_BACKGROUND_TASKS && state.queue.length > 0) {
    const next = state.queue.shift();
    if (!next) break;
    state.active += 1;
    void next().finally(() => {
      state.active -= 1;
      pumpQueue();
    });
  }
}

/**
 * 后台预热公共海报（首页热门/新番分类计算完成后调用）：
 * 逐张检查本地缓存，缺失时抓取并落盘，最多 limit 张、并发 2。
 */
export function prewarmSharedPosters(urls: string[], limit = 80): void {
  if (!Array.isArray(urls) || urls.length === 0) return;
  const seen = new Set<string>();
  let queued = 0;
  for (const raw of urls) {
    if (queued >= limit) break;
    const normalized = normalizeSharedImageUrl(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    queued += 1;
    const id = sha256(normalized);
    enqueueBackground(`prewarm:${id}`, async () => {
      const existing = await getStoredSharedPoster(normalized);
      if (existing) return;
      await ensureSharedPoster(normalized);
    });
  }
}

export async function deleteStoredSharedPoster(url: string): Promise<void> {
  const normalized = normalizeSharedImageUrl(url);
  if (!normalized) return;
  const id = sha256(normalized);
  deleteImageCache(memoryKey(id));
  for (const dir of dirCandidates()) {
    const imgPath = path.join(dir, `${id}.img`);
    const metaPath = path.join(dir, `${id}.json`);
    await Promise.all([
      fs.unlink(imgPath).catch(() => undefined),
      fs.unlink(metaPath).catch(() => undefined),
    ]);
  }
}

async function trimOnce(): Promise<void> {
  const dir = primaryDir();
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  const entries: Array<{
    imgPath: string;
    metaPath: string;
    mtime: number;
    size: number;
  }> = [];
  let total = 0;
  for (const name of names) {
    if (!name.endsWith('.img')) continue;
    const imgPath = path.join(dir, name);
    const metaPath = path.join(dir, `${name.slice(0, -4)}.json`);
    try {
      const stat = await fs.stat(imgPath);
      if (!stat.isFile()) continue;
      entries.push({
        imgPath,
        metaPath,
        mtime: stat.mtimeMs,
        size: stat.size,
      });
      total += stat.size;
    } catch {
      // 忽略已删除文件
    }
  }
  const maxBytes = maxStoreBytes();
  if (total <= maxBytes) return;
  entries.sort((a, b) => a.mtime - b.mtime);
  for (const entry of entries) {
    if (total <= maxBytes) break;
    await fs.unlink(entry.imgPath).catch(() => undefined);
    await fs.unlink(entry.metaPath).catch(() => undefined);
    total -= entry.size;
  }
}

export async function trimSharedPosterStore(): Promise<void> {
  await trimOnce();
}

function scheduleTrim(): void {
  const state = getState();
  if (Date.now() - state.lastTrimAt < TRIM_INTERVAL_MS) {
    return;
  }
  state.lastTrimAt = Date.now();
  void trimOnce().catch(() => undefined);
}

/** 供测试/管理脚本使用：当前磁盘缓存目录与容量上限。 */
export function sharedPosterStoreConfig(): { dir: string; maxBytes: number } {
  return { dir: primaryDir(), maxBytes: maxStoreBytes() };
}
