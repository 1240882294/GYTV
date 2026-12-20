/* eslint-disable @typescript-eslint/no-explicit-any,no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { toSimplified } from '@/lib/chinese';
import { getAvailableApiSites, getCacheTime, getConfig } from '@/lib/config';
import { searchFromApi } from '@/lib/downstream';
import { rewriteEpisodesForAdFilterMany } from '@/lib/episode-rewriter';
import {
  SearchAggregateCache,
  buildSearchAggregateKey,
  collectWithBudget,
  resolveSearchBudgetMs,
} from '@/lib/search-budget';
import { rankSearchResults } from '@/lib/search-ranking';
import type { SearchResult } from '@/lib/types';
import {
  buildResolutionFilterFromSearchParams,
  filterSearchResultsByResolution,
  formatResolutionLabel,
  serializeResolutionFilter,
} from '@/lib/video-quality';
import { yellowWords } from '@/lib/yellow';

export const runtime = 'nodejs';

const SEARCH_SITE_TIMEOUT_MS = 20000;
const aggregateSearchCache = new SearchAggregateCache(200);

/**
 * 单个片源 + 关键词的搜索（带独立超时，失败返回空数组）。
 * 超时或失败不抛出，保证聚合层可统计“已完成片源数”。
 */
function searchSiteWithTimeout(
  site: any,
  query: string,
): Promise<SearchResult[]> {
  return new Promise((resolve) => {
    let settled = false;
    const siteLabel = site?.name || site?.key || '未知源';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.warn(`搜索超时 ${siteLabel} (query: ${query})`);
      resolve([]);
    }, SEARCH_SITE_TIMEOUT_MS);

    Promise.resolve()
      .then(() => searchFromApi(site, query))
      .then((results) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(Array.isArray(results) ? results : []);
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        console.warn(
          `搜索失败 ${siteLabel} (query: ${query}):`,
          err instanceof Error ? err.message : err,
        );
        resolve([]);
      });
  });
}

export async function GET(request: NextRequest) {
  // 使用统一的认证函数，支持本地模式和数据库模式
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // 获取用户名（本地模式可能没有 username）
  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authInfo?.username || (authResult.isLocalMode ? '__local__' : '');

  const { searchParams } = new URL(request.url);
  const query = searchParams.get('q');
  const resolutionFilter = buildResolutionFilterFromSearchParams(searchParams);

  if (!query) {
    const cacheTime = await getCacheTime();
    return NextResponse.json(
      { results: [] },
      {
        headers: {
          'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
          'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Netlify-Vary': 'query',
        },
      },
    );
  }

  const config = await getConfig();
  const apiSites = await getAvailableApiSites(username);

  // 🔒 成人内容过滤逻辑
  // URL 参数优先级: ?adult=1 (显示成人) > ?filter=off (显示成人) > 全局配置
  const adultParam = searchParams.get('adult'); // OrionTV 风格参数
  const filterParam = searchParams.get('filter'); // TVBox 风格参数

  let shouldFilterAdult = !config.SiteConfig.DisableYellowFilter; // 默认使用全局配置

  // URL 参数覆盖全局配置
  if (adultParam === '1' || adultParam === 'true') {
    shouldFilterAdult = false; // 显式启用成人内容
  } else if (adultParam === '0' || adultParam === 'false') {
    shouldFilterAdult = true; // 显式禁用成人内容
  } else if (filterParam === 'off' || filterParam === 'disable') {
    shouldFilterAdult = false; // 禁用过滤 = 显示成人内容
  } else if (filterParam === 'on' || filterParam === 'enable') {
    shouldFilterAdult = true; // 启用过滤 = 隐藏成人内容
  }

  // 将搜索关键词规范化为简体中文，提升繁体用户搜索体验
  let normalizedQuery = query;
  try {
    if (query) {
      normalizedQuery = await toSimplified(query);
    }
  } catch (e) {
    console.warn('繁体转简体失败，使用原始关键词', (e as any)?.message || e);
    normalizedQuery = query;
  }

  // 准备搜索关键词列表：如果转换后的关键词与原词不同，则同时搜索两者
  const searchQueries = [normalizedQuery];
  if (query && normalizedQuery !== query) {
    searchQueries.push(query);
  }

  // v2.3.7：总时间预算（请求参数 budgetMs > SEARCH_BUDGET_MS > 3000ms）
  const budgetMs = resolveSearchBudgetMs(
    searchParams.get('budgetMs'),
    process.env.SEARCH_BUDGET_MS,
  );
  const startedAt = Date.now();
  const cacheKey = buildSearchAggregateKey({
    normalizedQuery,
    rawQuery: query,
    siteKeys: apiSites.map((site) => site.key),
    searchQueries,
    adultFilter: shouldFilterAdult,
    resolution: serializeResolutionFilter(resolutionFilter),
  });

  try {
    let baseResults: SearchResult[] = [];
    let completedSources = 0;
    let totalSources = apiSites.length;
    let partial = false;
    let cacheHit = false;

    const cached = aggregateSearchCache.get(cacheKey);
    if (cached) {
      cacheHit = true;
      baseResults = cached.results;
      completedSources = cached.completedSources;
      totalSources = cached.totalSources;
      partial = cached.partial;
    } else {
      // 对每个站点，尝试搜索所有关键词；一个站点算一个任务
      const tasks = apiSites.map((site) => async () => {
        const perQueryResults = await Promise.all(
          searchQueries.map((searchQuery) =>
            searchSiteWithTimeout(site, searchQuery),
          ),
        );
        return perQueryResults.flat();
      });

      const outcome = await collectWithBudget(
        tasks,
        budgetMs,
        (index, error) => {
          const site = apiSites[index];
          console.warn(
            `搜索失败 ${site?.name || site?.key || index}:`,
            error instanceof Error ? error.message : error,
          );
        },
      );
      completedSources = outcome.completed;
      totalSources = outcome.total;
      partial = outcome.partial;

      // 去重：根据 source 和 id 去重
      const uniqueResultsMap = new Map<string, SearchResult>();
      outcome.items.forEach((item: any) => {
        const key = `${item.source}|${item.id}`;
        if (!uniqueResultsMap.has(key)) {
          uniqueResultsMap.set(key, item);
        }
      });
      let flattenedResults = Array.from(uniqueResultsMap.values());

      // 🔒 成人内容过滤逻辑
      // shouldFilterAdult=true 表示启用过滤(过滤成人内容)
      // shouldFilterAdult=false 表示禁用过滤(显示所有内容)
      if (shouldFilterAdult) {
        flattenedResults = flattenedResults.filter((result) => {
          const typeName = result.type_name || '';
          const sourceKey = (result as any).source_key || '';

          // 检查视频源是否标记为成人资源
          const source = apiSites.find((s) => s.key === sourceKey);
          if (source && source.is_adult) {
            return false; // 过滤掉标记为成人资源的源
          }

          // 检查分类名称是否包含敏感关键词
          return !yellowWords.some((word: string) => typeName.includes(word));
        });
      }

      // 🎯 智能排序：按相关性对搜索结果排序（使用规范化关键词）
      flattenedResults = rankSearchResults(
        flattenedResults,
        normalizedQuery || query,
      );

      flattenedResults = filterSearchResultsByResolution(
        flattenedResults,
        resolutionFilter,
      );
      baseResults = flattenedResults;

      if (baseResults.length > 0) {
        aggregateSearchCache.set(cacheKey, {
          results: baseResults,
          completedSources,
          totalSources,
          partial,
        });
      }
      console.log(
        `[search] q=${query} budget=${budgetMs}ms elapsed=${Date.now() - startedAt}ms ` +
          `sources=${completedSources}/${totalSources} partial=${partial} results=${baseResults.length}`,
      );
    }

    const cacheTime = await getCacheTime();
    const debugHeaders = {
      'X-GYTV-Search-Budget': `${budgetMs}ms`,
      'X-GYTV-Search-Partial': partial ? '1' : '0',
      'X-GYTV-Search-Cache': cacheHit ? 'hit' : 'miss',
      'X-GYTV-Search-Sources': `${completedSources}/${totalSources}`,
    };

    if (baseResults.length === 0) {
      // no cache if empty
      return NextResponse.json(
        {
          results: [],
          partial,
          sourcesCompleted: completedSources,
          sourcesTotal: totalSources,
        },
        { status: 200, headers: debugHeaders },
      );
    }

    const rewrittenResults = await rewriteEpisodesForAdFilterMany(
      baseResults,
      request,
    );

    return NextResponse.json(
      {
        results: rewrittenResults,
        normalizedQuery,
        partial,
        sourcesCompleted: completedSources,
        sourcesTotal: totalSources,
      },
      {
        headers: {
          'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
          'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Netlify-Vary': 'query',
          'X-Adult-Filter': shouldFilterAdult ? 'enabled' : 'disabled', // 调试信息
          'X-Min-Resolution': resolutionFilter.minLevel
            ? formatResolutionLabel(resolutionFilter.minLevel)
            : 'off',
          'X-Resolution-Strict': resolutionFilter.strict ? 'true' : 'false',
          ...debugHeaders,
        },
      },
    );
  } catch {
    return NextResponse.json({ error: '搜索失败' }, { status: 500 });
  }
}
