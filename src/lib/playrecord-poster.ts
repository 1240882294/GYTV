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
 * 观看记录海报服务端持久化（v2.3.5）：
 *  - 按「用户名 + 观看记录 key」将海报图片写入服务端磁盘目录（默认 .cache/playrecord-posters）
 *  - 默认容量上限 512MB（POSTER_STORE_MAX_MB 可调），超出按最近使用时间 LRU 清理
 *  - 写入后同时放入内存图片缓存，后续请求直接命中
 *  - 新设备登录只需从本服务拉取 /api/playrecords/poster，无需再逐张回源图床
 */

const STORE_SYMBOL = Symbol.for('gytv.playrecord.poster.store');
const DEFAULT_MAX_MB = 512;
const MAX_BACKGROUND_TASKS = 2;
const MAX_BACKFILL_PER_REQUEST = 200;
const MIN_VALID_BYTES = 64;
const TRIM_INTERVAL_MS = 30_000;

interface PosterMeta {
  contentType: string;
  sourceUrl: string;
  savedAt: number;
}

export interface StoredPoster {
  data: Uint8Array;
  contentType: string;
  source: 'memory' | 'disk' | 'remote';
}

interface PosterStoreState {
  inflight: Map<string, Promise<StoredPoster | null>>;
  queue: Array<() => Promise<void>>;
  queuedKeys: Set<string>;
  active: number;
  lastTrimAt: number;
}

function getState(): PosterStoreState {
  const holder = globalThis as typeof globalThis & {
    [STORE_SYMBOL]?: PosterStoreState;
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
  return holder[STORE_SYMBOL] as PosterStoreState;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function primaryDir(): string {
  const custom = (process.env.POSTER_STORE_DIR || '').trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(process.cwd(), '.cache', 'playrecord-posters');
}

function fallbackDir(): string {
  return path.join(os.tmpdir(), 'gytv-playrecord-posters');
}

function dirCandidates(): string[] {
  const primary = primaryDir();
  const fallback = fallbackDir();
  return primary === fallback ? [primary] : [primary, fallback];
}

function storeId(username: string, key: string): string {
  return sha256(`${username}\n${key}`);
}

function memoryKey(storeIdValue: string): string {
  return `playrecords-poster:${storeIdValue}`;
}

function maxStoreBytes(): number {
  const raw = Number(process.env.POSTER_STORE_MAX_MB || DEFAULT_MAX_MB);
  const mb = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_MB;
  return Math.floor(mb * 1024 * 1024);
}

function normalizeHttpUrl(raw: string): string {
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

/**
 * 从观看记录 cover 字段解析真正可抓取的原图地址：
 *  - /api/image-proxy?url=...（相对或绝对）→ 取内部 url 参数
 *  - 普通 http/https 图片地址 → 原样返回
 *  - 站内其它相对路径 / 自身海报接口 → 返回空（不抓取）
 */
export function normalizeCoverSource(cover: string): string {
  let raw = (cover || '').trim();
  if (!raw) return '';
  if (raw.startsWith('//')) {
    raw = `https:${raw}`;
  }
  try {
    if (raw.startsWith('/')) {
      const parsed = new URL(raw, 'http://gytv.local');
      if (parsed.pathname === '/api/image-proxy') {
        return normalizeHttpUrl(parsed.searchParams.get('url') || '');
      }
      return '';
    }
    const parsed = new URL(raw);
    if (
      parsed.pathname === '/api/image-proxy' ||
      parsed.pathname.endsWith('/api/image-proxy')
    ) {
      return normalizeHttpUrl(parsed.searchParams.get('url') || '');
    }
    if (parsed.pathname.includes('/api/playrecords/poster')) {
      return '';
    }
    return normalizeHttpUrl(parsed.toString());
  } catch {
    return '';
  }
}

/** 生成客户端可访问的服务端海报地址；cover 为空时不生成。 */
export function buildServerCoverUrl(key: string, cover: string): string {
  const cleanCover = (cover || '').trim();
  if (!key || !cleanCover) return '';
  const version = createHash('sha1').update(cleanCover).digest('hex').slice(0, 10);
  return `/api/playrecords/poster?key=${encodeURIComponent(key)}&v=${version}`;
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
  username: string,
  key: string,
): Promise<{ poster: StoredPoster; meta: PosterMeta | null } | null> {
  const id = storeId(username, key);
  for (const dir of dirCandidates()) {
    const imgPath = path.join(dir, `${id}.img`);
    const metaPath = path.join(dir, `${id}.json`);
    try {
      const data = await fs.readFile(imgPath);
      if (data.byteLength < MIN_VALID_BYTES) continue;
      let meta: PosterMeta | null = null;
      try {
        const parsed = JSON.parse(await fs.readFile(metaPath, 'utf8')) as Partial<PosterMeta>;
        if (parsed && typeof parsed.contentType === 'string') {
          meta = {
            contentType: parsed.contentType || inferContentType(data),
            sourceUrl: typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : '',
            savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
          };
        }
      } catch {
        meta = null;
      }
      const contentType =
        meta?.contentType || inferContentType(new Uint8Array(data));
      // 触摸 mtime 作为 LRU 使用时间
      const now = new Date();
      await fs.utimes(imgPath, now, now).catch(() => undefined);
      return {
        poster: {
          data: new Uint8Array(data),
          contentType,
          source: 'disk',
        },
        meta,
      };
    } catch {
      // 尝试下一个候选目录
    }
  }
  return null;
}

async function writeDiskPoster(
  username: string,
  key: string,
  data: Uint8Array,
  contentType: string,
  sourceUrl: string,
): Promise<boolean> {
  const id = storeId(username, key);
  const meta: PosterMeta = {
    contentType,
    sourceUrl,
    savedAt: Date.now(),
  };
  for (const dir of dirCandidates()) {
    try {
      await fs.mkdir(dir, { recursive: true });
      const imgPath = path.join(dir, `${id}.img`);
      const metaPath = path.join(dir, `${id}.json`);
      const imgTmp = `${imgPath}.${process.pid}.part`;
      const metaTmp = `${metaPath}.${process.pid}.part`;
      await fs.writeFile(imgTmp, data);
      await fs.rename(imgTmp, imgPath);
      await fs.writeFile(metaTmp, JSON.stringify(meta), 'utf8');
      await fs.rename(metaTmp, metaPath);
      return true;
    } catch {
      // 主目录不可写（如容器权限/只读）时回退到临时目录
    }
  }
  return false;
}

/** 读取已保存的海报（内存 → 磁盘），不存在返回 null。 */
export async function getStoredPoster(
  username: string,
  key: string,
): Promise<StoredPoster | null> {
  if (!username || !key) return null;
  const id = storeId(username, key);
  const cached = getImageCache(memoryKey(id));
  if (cached) {
    return {
      data: cached.data,
      contentType: cached.contentType,
      source: 'memory',
    };
  }
  const disk = await readDiskPoster(username, key);
  if (!disk) return null;
  setImageCache(memoryKey(id), disk.poster.data, disk.poster.contentType);
  return disk.poster;
}

async function persistPoster(
  username: string,
  key: string,
  data: Uint8Array,
  contentType: string,
  sourceUrl: string,
): Promise<void> {
  const id = storeId(username, key);
  setImageCache(memoryKey(id), data, contentType);
  await writeDiskPoster(username, key, data, contentType, sourceUrl);
  scheduleTrim();
}

/**
 * 确保观看记录海报已保存到服务端：已有则直接返回；没有则抓取原图落盘。
 * refresh=true 时，如果记录已保存但来源地址变化会重新抓取（失败保留旧图）。
 */
export async function ensurePosterStored(
  username: string,
  key: string,
  cover: string,
  options?: { refresh?: boolean },
): Promise<StoredPoster | null> {
  if (!username || !key) return null;
  const sourceUrl = normalizeCoverSource(cover);
  const existing = await getStoredPoster(username, key);

  if (existing) {
    if (!options?.refresh || !sourceUrl) {
      return existing;
    }
    // 来源未变化：无需重新抓取
    const disk = await readDiskPoster(username, key).catch(() => null);
    if (disk?.meta && disk.meta.sourceUrl === sourceUrl) {
      return existing;
    }
  }

  if (!sourceUrl) {
    return existing;
  }

  const state = getState();
  const flightKey = `${storeId(username, key)}|${sourceUrl}`;
  const running = state.inflight.get(flightKey);
  if (running) {
    return running;
  }

  const task = (async (): Promise<StoredPoster | null> => {
    try {
      const parsed = new URL(sourceUrl);
      await assertPublicHttpUrl(parsed);
      const image = await fetchRemoteImage(parsed, IMAGE_FETCH_TIMEOUT_MS);
      if (!image.data || image.data.byteLength < MIN_VALID_BYTES) {
        throw new Error('海报图片内容为空');
      }
      await persistPoster(
        username,
        key,
        image.data,
        image.contentType,
        sourceUrl,
      );
      return {
        data: image.data,
        contentType: image.contentType,
        source: 'remote',
      };
    } catch (error) {
      console.warn(
        `[playrecord-poster] 保存海报失败 user=${username} key=${key}:`,
        error instanceof Error ? error.message : error,
      );
      return existing;
    } finally {
      state.inflight.delete(flightKey);
    }
  })();

  state.inflight.set(flightKey, task);
  return task;
}

/** 客户端请求海报：命中持久化存储直接返回；未命中则即时抓取并保存。 */
export async function getOrFetchStoredPoster(
  username: string,
  key: string,
  cover: string,
): Promise<StoredPoster | null> {
  return ensurePosterStored(username, key, cover);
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

/** 保存观看记录后异步预取并持久化海报（不阻塞接口响应）。 */
export function schedulePosterSave(
  username: string,
  key: string,
  cover: string,
): void {
  if (!username || !key || !normalizeCoverSource(cover)) {
    return;
  }
  const dedupeKey = `save:${storeId(username, key)}`;
  enqueueBackground(dedupeKey, async () => {
    await ensurePosterStored(username, key, cover, { refresh: true });
  });
}

/**
 * 历史观看记录海报回填：读取观看记录列表时后台触发，把尚未保存的海报逐张落盘，
 * 首次登录的新设备即可直接命中服务端海报，无需现场等待回源。
 */
export function backfillPosters(
  username: string,
  records: Record<string, { cover?: string }>,
): void {
  if (!username || !records) return;
  const entries = Object.entries(records).slice(0, MAX_BACKFILL_PER_REQUEST);
  for (const [key, record] of entries) {
    const cover = record?.cover || '';
    if (!key || !normalizeCoverSource(cover)) continue;
    const dedupeKey = `fill:${storeId(username, key)}`;
    enqueueBackground(dedupeKey, async () => {
      const existing = await getStoredPoster(username, key);
      if (existing) return;
      await ensurePosterStored(username, key, cover);
    });
  }
}

/** 删除观看记录时同步清理服务端保存的海报。 */
export async function deleteStoredPoster(
  username: string,
  key: string,
): Promise<void> {
  if (!username || !key) return;
  const id = storeId(username, key);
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
  const entries: Array<{ imgPath: string; metaPath: string; mtime: number; size: number }> = [];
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

/** 立即按容量上限清理最久未使用的海报（返回已清理到的总字节数之外无副作用）。 */
export async function trimPosterStore(): Promise<void> {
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
export function posterStoreConfig(): { dir: string; maxBytes: number } {
  return { dir: primaryDir(), maxBytes: maxStoreBytes() };
}
