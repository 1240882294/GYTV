import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import {
  clearMediaCaches,
  getMediaCacheKeys,
  getMediaCacheStats,
} from '@/lib/media-cache';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function isAdminRequest(request: NextRequest): Promise<boolean> {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) return false;
  if (authResult.isLocalMode) return true;
  const storageType = process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage';
  if (storageType === 'localstorage') return true;
  const authInfo = getAuthInfoFromCookie(request);
  const username = authInfo?.username || '';
  if (!username) return false;
  if (username === process.env.USERNAME) return true;
  try {
    const config = await getConfig();
    const entry = (config.UserConfig?.Users || []).find(
      (user) => user.username === username,
    );
    return entry?.role === 'admin' && !entry?.banned;
  } catch {
    return false;
  }
}

/**
 * GET /api/cache/stats   查看服务端缓存统计（需管理员）
 * DELETE /api/cache/stats 清空服务端缓存（需管理员）
 */
export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ ok: false, error: '权限不足' }, { status: 403 });
  }
  return NextResponse.json(
    {
      ok: true,
      ...getMediaCacheStats(),
      sampleKeys: getMediaCacheKeys(),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function DELETE(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ ok: false, error: '权限不足' }, { status: 403 });
  }
  clearMediaCaches();
  return NextResponse.json(
    { ok: true, cleared: true, ...getMediaCacheStats() },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
