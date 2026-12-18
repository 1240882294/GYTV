import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface PublicUser {
  username: string;
  role: 'owner' | 'admin' | 'user';
  banned: boolean;
  isCurrent: boolean;
}

/**
 * GET /api/users
 *
 * 客户端「用户管理」列表（需登录 Cookie）：只返回用户名、角色、是否封禁、是否当前登录，
 * 不返回任何密码/凭证信息。
 *  - 数据库模式：读取 UserConfig.Users
 *  - localstorage 模式：仅返回当前固定账号，canManage=false
 */
export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const storageType = process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage';
  const authInfo = getAuthInfoFromCookie(request);
  const currentUsername =
    authInfo?.username ||
    (authResult.isLocalMode ? process.env.USERNAME || '__local__' : '');

  if (storageType === 'localstorage' || authResult.isLocalMode) {
    const users: PublicUser[] = [
      {
        username: currentUsername || process.env.USERNAME || '__local__',
        role: 'owner',
        banned: false,
        isCurrent: true,
      },
    ];
    return NextResponse.json(
      { ok: true, current: users[0].username, canManage: false, users },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const config = await getConfig();
    const rawUsers = config.UserConfig?.Users || [];
    const users: PublicUser[] = rawUsers
      .filter((user) => user && user.username)
      .map((user) => ({
        username: user.username,
        role:
          user.role === 'owner' || user.username === process.env.USERNAME
            ? 'owner'
            : user.role === 'admin'
              ? 'admin'
              : 'user',
        banned: Boolean(user.banned),
        isCurrent: user.username === currentUsername,
      }));

    const currentEntry = rawUsers.find((user) => user.username === currentUsername);
    const canManage =
      currentUsername === process.env.USERNAME ||
      currentEntry?.role === 'admin';

    return NextResponse.json(
      {
        ok: true,
        current: currentUsername,
        canManage,
        users,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error: '获取用户列表失败',
        details: error instanceof Error ? error.message : 'unknown error',
      },
      { status: 500 },
    );
  }
}
