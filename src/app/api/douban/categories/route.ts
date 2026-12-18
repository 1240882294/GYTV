import { NextResponse } from 'next/server';

import { getCacheTime } from '@/lib/config';
import {
  fetchDoubanJson,
  isDoubanFetchError,
  resolveServerDoubanProxyConfig,
} from '@/lib/douban-proxy';
import { getMediaCache, setMediaCache } from '@/lib/media-cache';
import { DoubanItem, DoubanResult } from '@/lib/types';

interface DoubanCategoryApiResponse {
  total: number;
  items: Array<{
    id: string;
    title: string;
    card_subtitle: string;
    pic: {
      large: string;
      normal: string;
    };
    rating: {
      value: number;
    };
  }>;
}

export const runtime = 'nodejs';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);

  // 获取参数
  const kind = searchParams.get('kind') || 'movie';
  const category = searchParams.get('category');
  const type = searchParams.get('type');
  const pageLimit = parseInt(searchParams.get('limit') || '20');
  const pageStart = parseInt(searchParams.get('start') || '0');

  // 验证参数
  if (!kind || !category || !type) {
    return NextResponse.json(
      { error: '缺少必要参数: kind 或 category 或 type' },
      { status: 400 },
    );
  }

  if (!['tv', 'movie'].includes(kind)) {
    return NextResponse.json(
      { error: 'kind 参数必须是 tv 或 movie' },
      { status: 400 },
    );
  }

  if (pageLimit < 1 || pageLimit > 100) {
    return NextResponse.json(
      { error: 'pageSize 必须在 1-100 之间' },
      { status: 400 },
    );
  }

  if (pageStart < 0) {
    return NextResponse.json(
      { error: 'pageStart 不能小于 0' },
      { status: 400 },
    );
  }

  const targetParams = new URLSearchParams({
    start: pageStart.toString(),
    limit: pageLimit.toString(),
    category,
    type,
  });
  const target = `https://m.douban.com/rexxar/api/v2/subject/recent_hot/${kind}?${targetParams.toString()}`;

  const cacheTime = await getCacheTime();
  const cacheKey = `douban:categories:v1:${kind}|${category}|${type}|${pageLimit}|${pageStart}`;
  const forceRefresh =
    searchParams.get('refresh') === '1' || searchParams.get('refresh') === 'true';

  // v2.3.0：服务端内存缓存（TTL 10 分钟，命中直接返回，避免重复请求豆瓣）
  if (!forceRefresh) {
    const hit = getMediaCache<DoubanResult>(cacheKey);
    if (hit) {
      return NextResponse.json(hit, {
        headers: {
          'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
          'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
          'Netlify-Vary': 'query',
          'X-GYTV-Cache': 'hit',
        },
      });
    }
  }

  try {
    const proxyConfig = await resolveServerDoubanProxyConfig(request);
    const doubanResult = await fetchDoubanJson<DoubanCategoryApiResponse>(
      target,
      proxyConfig,
    );
    const doubanData = doubanResult.data;

    // 转换数据格式
    const list: DoubanItem[] = doubanData.items.map((item) => ({
      id: item.id,
      title: item.title,
      poster: item.pic?.normal || item.pic?.large || '',
      rate: item.rating?.value ? item.rating.value.toFixed(1) : '',
      year: item.card_subtitle?.match(/(\d{4})/)?.[1] || '',
    }));

    const response: DoubanResult = {
      code: 200,
      message: '获取成功',
      list: list,
    };

    if (list.length > 0) {
      setMediaCache(cacheKey, response, 600);
    }

    return NextResponse.json(response, {
      headers: {
        'Cache-Control': `public, max-age=${cacheTime}, s-maxage=${cacheTime}`,
        'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        'Netlify-Vary': 'query',
        'X-GYTV-Cache': 'miss',
        'X-DecoTV-Douban-Provider': doubanResult.provider,
        'X-DecoTV-Douban-Duration': doubanResult.durationMs.toString(),
      },
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: '获取豆瓣数据失败',
        details: (error as Error).message,
        providerAttempts: isDoubanFetchError(error)
          ? error.attempts
          : undefined,
      },
      { status: 500 },
    );
  }
}
