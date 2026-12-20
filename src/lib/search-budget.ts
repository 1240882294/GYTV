import type { SearchResult } from '@/lib/types';

/**
 * 服务端搜索聚合总时间预算与聚合缓存（v2.3.7）：
 *  - /api/search 不再等待所有片源（原先 Promise.allSettled 会被单个慢源拖满 20 秒）；
 *    在总预算内先返回已拿到的源，慢源在后台继续完成并通过单源 search-cache 落缓存，供下次秒回。
 *  - 聚合结果按「关键词 + 可用源集合 + 成人过滤 + 分辨率过滤」缓存：
 *    完整结果缓存 60 秒，预算到期提前返回的部分结果只缓存 8 秒，避免长时间返回残缺结果。
 */

export const DEFAULT_SEARCH_BUDGET_MS = 3000;
export const MIN_SEARCH_BUDGET_MS = 500;
export const MAX_SEARCH_BUDGET_MS = 15000;

export const SEARCH_AGGREGATE_COMPLETE_TTL_MS = 60 * 1000;
export const SEARCH_AGGREGATE_PARTIAL_TTL_MS = 8 * 1000;

export interface BudgetedSearchOutcome<T> {
  items: T[];
  completed: number;
  total: number;
  partial: boolean;
  elapsedMs: number;
}

function clampBudgetMs(value: number): number {
  return Math.min(
    MAX_SEARCH_BUDGET_MS,
    Math.max(MIN_SEARCH_BUDGET_MS, Math.round(value)),
  );
}

/**
 * 解析搜索总预算：请求参数 budgetMs > 环境变量 SEARCH_BUDGET_MS > 默认 3000ms。
 */
export function resolveSearchBudgetMs(
  rawValue: string | null | undefined,
  envValue?: string | null,
): number {
  const candidates = [rawValue, envValue];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    const text = String(candidate).trim();
    if (!text) continue;
    const parsed = Number(text);
    if (!Number.isFinite(parsed) || parsed <= 0) continue;
    return clampBudgetMs(parsed);
  }
  return DEFAULT_SEARCH_BUDGET_MS;
}

/**
 * 并发执行多个检索任务并在总预算内收集已完成任务的结果。
 * 未完成的任务继续在后台运行（不阻塞本次响应），其单源结果仍会写入 search-cache。
 */
export async function collectWithBudget<T>(
  tasks: Array<() => Promise<T[]>>,
  budgetMs: number,
  onError?: (index: number, error: unknown) => void,
): Promise<BudgetedSearchOutcome<T>> {
  const startedAt = Date.now();
  const total = tasks.length;
  const collected: T[] = [];

  if (total === 0) {
    return {
      items: collected,
      completed: 0,
      total: 0,
      partial: false,
      elapsedMs: 0,
    };
  }

  let settledCount = 0;
  let notifyAllSettled: (() => void) | null = null;
  const allSettled = new Promise<void>((resolve) => {
    notifyAllSettled = resolve;
  });

  tasks.forEach((task, index) => {
    Promise.resolve()
      .then(() => task())
      .then((items) => {
        if (Array.isArray(items)) {
          for (const item of items) collected.push(item);
        }
      })
      .catch((error) => {
        if (onError) onError(index, error);
      })
      .then(() => {
        settledCount += 1;
        if (settledCount >= total && notifyAllSettled) {
          notifyAllSettled();
        }
      });
  });

  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  await Promise.race([
    allSettled,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, Math.max(1, budgetMs));
    }),
  ]);
  if (timer) {
    clearTimeout(timer);
  }

  const completed = Math.min(settledCount, total);
  return {
    items: collected.slice(),
    completed,
    total,
    partial: timedOut || completed < total,
    elapsedMs: Date.now() - startedAt,
  };
}

export interface SearchAggregateEntry {
  expiresAt: number;
  results: SearchResult[];
  completedSources: number;
  totalSources: number;
  partial: boolean;
}

/**
 * 搜索聚合结果短期缓存（进程内 LRU，超限淘汰最早写入项）。
 */
export class SearchAggregateCache {
  private readonly entries = new Map<string, SearchAggregateEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = 200) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(key: string, now = Date.now()): SearchAggregateEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  set(
    key: string,
    value: Omit<SearchAggregateEntry, 'expiresAt'>,
    now = Date.now(),
  ): void {
    this.prune(now);
    const ttl = value.partial
      ? SEARCH_AGGREGATE_PARTIAL_TTL_MS
      : SEARCH_AGGREGATE_COMPLETE_TTL_MS;
    this.entries.delete(key);
    this.entries.set(key, { ...value, expiresAt: now + ttl });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
      }
    }
  }
}

export interface SearchAggregateKeyInput {
  normalizedQuery: string;
  rawQuery: string;
  siteKeys: string[];
  searchQueries: string[];
  adultFilter: boolean;
  resolution: Record<string, string>;
}

export function buildSearchAggregateKey(input: SearchAggregateKeyInput): string {
  return JSON.stringify([
    input.normalizedQuery,
    input.rawQuery,
    [...input.siteKeys].sort(),
    [...input.searchQueries].sort(),
    input.adultFilter ? 'adult-filter:on' : 'adult-filter:off',
    input.resolution,
  ]);
}
