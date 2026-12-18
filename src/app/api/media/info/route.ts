import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { loadMediaInfo } from '@/lib/media-info';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/media/info?title=&year=&doubanId=&tmdbId=&comments=1&recommends=1
 *
 * 原生客户端节目信息接口（需登录 Cookie）：
 *  - 节目基本信息：标题、年份、评分、类型、地区、时长、简介、海报
 *  - 演职员：directors / casts（姓名、角色、头像）
 *  - 精彩短评：comments（作者、头像、星级、日期、内容、有用数）+ commentsTotal
 *  - 相关推荐：recommends
 *  - 数据来源：豆瓣（与 Web 播放页一致），失败时回退 TMDB
 *  - 服务端 media-cache 缓存（默认 30 分钟），?refresh=1 可强制刷新
 */
export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }
  getAuthInfoFromCookie(request);

  const { searchParams } = new URL(request.url);
  const title = (searchParams.get('title') || '').trim();
  const year = (searchParams.get('year') || '').trim();
  const doubanId = parseInt(searchParams.get('doubanId') || '0', 10);
  const tmdbId = parseInt(searchParams.get('tmdbId') || '0', 10);
  const includeComments = searchParams.get('comments') !== '0';
  const includeRecommends = searchParams.get('recommends') !== '0';

  if (!title && !doubanId) {
    return NextResponse.json(
      { ok: false, error: '缺少参数：title 或 doubanId' },
      { status: 400 },
    );
  }

  try {
    const { info, cached } = await loadMediaInfo({
      title,
      year,
      doubanId: Number.isFinite(doubanId) ? doubanId : 0,
      tmdbId: Number.isFinite(tmdbId) ? tmdbId : 0,
      includeComments,
      includeRecommends,
    });

    return NextResponse.json(
      {
        ok: true,
        cached,
        ...info,
      },
      {
        headers: {
          'Cache-Control': 'private, max-age=120',
        },
      },
    );
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error: '获取节目信息失败',
        details: error instanceof Error ? error.message : 'unknown error',
      },
      { status: 500 },
    );
  }
}
