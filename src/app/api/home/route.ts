import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { loadHomePayload, normalizeHomeRegion } from '@/lib/home-data';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/home?limit=24&refresh=1&region=cn
 *
 * 原生客户端首页聚合接口（需登录 Cookie）：
 *  - hotMovies / hotTvShows / hotVarietyShows / bangumiToday
 *  - 与 Web 首页同一数据源，服务端 media-cache TTL 缓存（默认 300 秒）
 *  - posterProxy 为服务端图片代理地址（带服务端图片缓存）
 *  - region=cn：热门电影 / 热门剧集只返回豆瓣地区含「中国大陆」的条目；
 *    不传或其它值返回完整榜单（TV 端与旧客户端保持原行为）
 */
export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }
  // 记录访问用户（与原 Web 接口保持一致的鉴权流程）
  getAuthInfoFromCookie(request);

  const { searchParams } = new URL(request.url);
  const limit = parseInt(searchParams.get('limit') || '24', 10);
  const refresh =
    searchParams.get('refresh') === '1' || searchParams.get('refresh') === 'true';
  const region = normalizeHomeRegion(searchParams.get('region'));

  try {
    const { payload, cached, cacheAgeSeconds } = await loadHomePayload(
      request,
      {
        limit: Number.isFinite(limit) ? limit : 24,
        forceRefresh: refresh,
        region,
      },
    );

    return NextResponse.json(
      {
        ok: true,
        cached,
        cacheAgeSeconds,
        region,
        ...payload,
      },
      {
        headers: {
          'Cache-Control': 'private, max-age=60',
        },
      },
    );
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error: '获取首页数据失败',
        details: error instanceof Error ? error.message : 'unknown error',
      },
      { status: 500 },
    );
  }
}
