/* eslint-disable @typescript-eslint/no-explicit-any,no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { toSimplified } from '@/lib/chinese';
import { getAvailableApiSites, getConfig } from '@/lib/config';
import { searchFromApi } from '@/lib/downstream';
import { mediaCacheConfig, withMediaCache } from '@/lib/media-cache';
import { yellowWords } from '@/lib/yellow';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic'; // 强制动态渲染，避免构建时静态生成报错

const MAX_SUGGESTION_SITES = 3;
const SITE_TIMEOUT_MS = 4000;
const MAX_SUGGESTIONS = 10;

export interface SearchSuggestion {
  text: string;
  type: 'exact' | 'related' | 'suggestion';
  score: number;
}

export async function GET(request: NextRequest) {
  try {
    // 使用统一的认证函数，支持本地模式和数据库模式
    const authResult = verifyApiAuth(request);
    if (!authResult.isValid) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // 获取用户名（本地模式可能没有 username）
    const authInfo = getAuthInfoFromCookie(request);
    const username =
      authInfo?.username || (authResult.isLocalMode ? '__local__' : '');

    const config = await getConfig();
    const { searchParams } = new URL(request.url);
    const query = searchParams.get('q')?.trim();

    if (!query) {
      return NextResponse.json({ suggestions: [] });
    }

    // 繁体转简体
    let normalizedQuery = query;
    try {
      normalizedQuery = await toSimplified(query);
    } catch (e) {
      console.warn('繁体转简体失败', e);
    }

    const cfg = mediaCacheConfig();
    const cacheKey = `search:suggest:v2:${normalizedQuery.toLowerCase()}`;
    const { value: suggestions, cached } = await withMediaCache<
      SearchSuggestion[]
    >(cacheKey, cfg.suggestionTtlSeconds, () =>
      generateSuggestions(config, normalizedQuery, username),
    );

    // 从配置中获取缓存时间，如果没有配置则使用默认值300秒（5分钟）
    const cacheTime = config.SiteConfig.SiteInterfaceCacheTime || 300;

    return NextResponse.json(
      { suggestions, cached },
      {
        headers: {
          'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
          'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Netlify-Vary': 'query',
          'X-GYTV-Cache': cached ? 'hit' : 'miss',
        },
      },
    );
  } catch (error) {
    console.error('获取搜索建议失败', error);
    return NextResponse.json({ error: '获取搜索建议失败' }, { status: 500 });
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error('timeout')), ms),
    ),
  ]);
}

/**
 * 联想词生成（v2.3.0 起并发查询最多 3 个可用片源，并写入服务端缓存）：
 * 1. 取每个片源返回的影片标题与拆词结果
 * 2. 按与输入词的匹配程度打分（完全匹配 > 前后缀 > 包含）
 * 3. 去重后返回最多 10 条
 */
async function generateSuggestions(
  config: Awaited<ReturnType<typeof getConfig>>,
  query: string,
  username: string,
): Promise<SearchSuggestion[]> {
  const queryLower = query.toLowerCase();
  const apiSites = await getAvailableApiSites(username);
  const disableYellowFilter = config.SiteConfig.DisableYellowFilter;

  let realKeywords: string[] = [];

  if (apiSites.length > 0) {
    const sites = apiSites
      .filter((site) => !(disableYellowFilter && site.is_adult))
      .slice(0, MAX_SUGGESTION_SITES);

    const settled = await Promise.allSettled(
      sites.map((site) =>
        withTimeout(searchFromApi(site, query), SITE_TIMEOUT_MS),
      ),
    );

    const candidates: string[] = [];
    settled.forEach((result, index) => {
      if (result.status !== 'fulfilled') return;
      const site = sites[index];
      const list = Array.isArray(result.value) ? result.value : [];
      list.forEach((r: any) => {
        const title = String(r?.title || '').trim();
        if (!title) return;
        const typeName = String(r?.type_name || '');
        if (
          !disableYellowFilter &&
          (site.is_adult ||
            yellowWords.some((word: string) => typeName.includes(word)))
        ) {
          return;
        }
        if (title.length <= 24 && title.toLowerCase().includes(queryLower)) {
          candidates.push(title);
        }
        title
          .split(/[ -:：·、]/)
          .filter(
            (word: string) =>
              word.length > 1 && word.toLowerCase().includes(queryLower),
          )
          .forEach((word: string) => candidates.push(word));
      });
    });

    realKeywords = Array.from(new Set(candidates)).slice(0, 16);
  }

  // 根据关键词与查询的匹配程度计算分数，并动态确定类型
  const realSuggestions: SearchSuggestion[] = realKeywords.map((word) => {
    const wordLower = word.toLowerCase();
    const queryWords = queryLower.split(/[ -:：·、]/);

    // 计算匹配分数：完全匹配得分更高
    let score = 1.0;
    if (wordLower === queryLower) {
      score = 2.0; // 完全匹配
    } else if (
      wordLower.startsWith(queryLower) ||
      wordLower.endsWith(queryLower)
    ) {
      score = 1.8; // 前缀或后缀匹配
    } else if (queryWords.some((qw) => wordLower.includes(qw))) {
      score = 1.5; // 包含查询词
    }

    // 根据匹配程度确定类型
    let type: SearchSuggestion['type'] = 'related';
    if (score >= 2.0) {
      type = 'exact';
    } else if (score >= 1.5) {
      type = 'related';
    } else {
      type = 'suggestion';
    }

    return {
      text: word,
      type,
      score,
    };
  });

  // 按分数降序排列，相同分数按类型优先级排列
  const sortedSuggestions = realSuggestions.sort((a, b) => {
    if (a.score !== b.score) {
      return b.score - a.score; // 分数高的在前
    }
    // 分数相同时，按类型优先级：exact > related > suggestion
    const typePriority = { exact: 3, related: 2, suggestion: 1 };
    return typePriority[b.type] - typePriority[a.type];
  });

  return sortedSuggestions.slice(0, MAX_SUGGESTIONS);
}
