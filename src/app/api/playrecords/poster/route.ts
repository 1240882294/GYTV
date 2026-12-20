import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { db } from '@/lib/db';
import { getOrFetchStoredPoster } from '@/lib/playrecord-poster';

export const runtime = 'nodejs';

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cookie',
  };
}

async function resolveAuthorizedUsername(
  request: NextRequest,
): Promise<{ username: string } | NextResponse> {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: corsHeaders() },
    );
  }
  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authResult.username ||
    authInfo?.username ||
    (authResult.isLocalMode ? '__local__' : '');

  if (!username) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: corsHeaders() },
    );
  }

  if (!authResult.isLocalMode) {
    const config = await getConfig();
    if (username !== process.env.USERNAME) {
      const user = config.UserConfig.Users.find(
        (item) => item.username === username,
      );
      if (!user || user.banned) {
        return NextResponse.json(
          { error: 'Unauthorized' },
          { status: 401, headers: corsHeaders() },
        );
      }
    }
  }

  return { username };
}

function jsonError(error: string, status: number) {
  return NextResponse.json(
    { error },
    { status, headers: corsHeaders() },
  );
}

/**
 * GET /api/playrecords/poster?key=<source+id>&v=<cover版本>
 * 返回当前用户某条观看记录保存在服务端的海报图片。
 * 已保存的海报直接命中磁盘/内存；尚未保存时即时抓取原图并保存，供后续所有设备复用。
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const key = request.nextUrl.searchParams.get('key') || '';
    if (
      !key ||
      key.startsWith('private:progress:') ||
      key.startsWith('private-progress:')
    ) {
      return jsonError('Invalid key format', 400);
    }
    const [source, id] = key.split('+');
    if (!source || !id) {
      return jsonError('Invalid key format', 400);
    }

    const record = await db.getPlayRecordByKey(auth.username, key);
    if (!record) {
      return jsonError('Play record not found', 404);
    }
    if (!record.cover || !record.cover.trim()) {
      return jsonError('Play record has no cover', 404);
    }

    const poster = await getOrFetchStoredPoster(
      auth.username,
      key,
      record.cover,
    );
    if (!poster) {
      return jsonError('Failed to store poster', 502);
    }

    const headers = new Headers(corsHeaders());
    headers.set('Content-Type', poster.contentType || 'image/jpeg');
    // 地址带 cover 版本参数 v，内容变化时地址变化，可长期缓存且仅限当前用户
    headers.set('Cache-Control', 'private, max-age=31536000, immutable');
    headers.set('X-GYTV-Poster-Cache', poster.source);

    return new Response(Buffer.from(poster.data), {
      status: 200,
      headers,
    });
  } catch (error) {
    console.error('Failed to serve play record poster', error);
    return jsonError('Internal Server Error', 500);
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...corsHeaders(),
      'Access-Control-Max-Age': '86400',
    },
  });
}
