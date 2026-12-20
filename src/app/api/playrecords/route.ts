/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { db } from '@/lib/db';
import {
  buildPlayRecordContentKey,
  dedupePlayRecords,
} from '@/lib/play-record-dedupe';
import { PlayRecord } from '@/lib/types';
import {
  backfillPosters,
  buildServerCoverUrl,
  deleteStoredPoster,
  schedulePosterSave,
} from '@/lib/playrecord-poster';

export const runtime = 'nodejs';

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cookie',
  };
}

function isLegacyPrivateLibraryPlayRecordKey(key: string): boolean {
  if (key.startsWith('private:progress:')) {
    return true;
  }

  const [source] = key.split('+');
  return Boolean(source?.startsWith('private-progress:'));
}

function isPublicPlayRecordKey(key: string): boolean {
  const [source, id] = key.split('+');
  return Boolean(source && id) && !isLegacyPrivateLibraryPlayRecordKey(key);
}

async function resolveAuthorizedUsername(
  request: NextRequest,
): Promise<{ username: string } | NextResponse> {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authResult.username ||
    authInfo?.username ||
    (authResult.isLocalMode ? '__local__' : '');

  if (!username) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!authResult.isLocalMode) {
    const config = await getConfig();
    if (username !== process.env.USERNAME) {
      const user = config.UserConfig.Users.find(
        (item) => item.username === username,
      );
      if (!user || user.banned) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    }
  }

  return { username };
}

export async function GET(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const records = await db.getAllPlayRecords(auth.username);
    const legacyKeys = Object.keys(records).filter(
      (key) => !isPublicPlayRecordKey(key),
    );

    if (legacyKeys.length > 0) {
      await Promise.all(
        legacyKeys.map(async (key) => {
          await db.deletePlayRecordByKey(auth.username, key);
        }),
      );
    }

    const publicRecords = Object.fromEntries(
      Object.entries(records).filter(([key]) => isPublicPlayRecordKey(key)),
    );

    // 同一内容只保留一条观看记录：切换播放源后旧源记录会被新记录覆盖，
    // 这里兜底清理历史遗留的同内容多源重复记录（保留 save_time 最新的一条）。
    const { records: dedupedRecords, replacedKeys } =
      dedupePlayRecords(publicRecords);
    if (replacedKeys.length > 0) {
      await Promise.all(
        replacedKeys.map(async (key) => {
          await db.deletePlayRecordByKey(auth.username, key).catch(() => undefined);
        }),
      );
    }

    const normalizedRecords = Object.fromEntries(
      Object.entries(dedupedRecords).map(([key, record]) => [
        key,
        {
          ...record,
          content_key: buildPlayRecordContentKey(record),
          cover_server: buildServerCoverUrl(key, record.cover),
        },
      ]),
    );

    // 历史观看记录海报后台回填到服务端，新设备登录后可直接从服务端获取
    backfillPosters(auth.username, normalizedRecords);

    return NextResponse.json(normalizedRecords, {
      status: 200,
      headers: corsHeaders(),
    });
  } catch (error) {
    console.error('Failed to load play records', error);
    return NextResponse.json(
      { error: 'Internal Server Error' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const body = (await request.json()) as {
      key?: string;
      record?: PlayRecord;
    };
    const { key, record } = body;

    if (!key || !record) {
      return NextResponse.json(
        { error: 'Missing key or record' },
        { status: 400 },
      );
    }

    if (!record.title || !record.source_name || record.index < 1) {
      return NextResponse.json(
        { error: 'Invalid record data' },
        { status: 400 },
      );
    }

    const [source, id] = key.split('+');
    if (!source || !id) {
      return NextResponse.json(
        { error: 'Invalid key format' },
        { status: 400 },
      );
    }

    const normalizedRecord: PlayRecord = {
      ...record,
      save_time: record.save_time ?? Date.now(),
      content_key: buildPlayRecordContentKey(record),
    };

    // 观看记录防呆：切换播放源后仍是同一部内容时，删除其它源下的旧记录，
    // 只保留新源这一条，避免「切一个源多出一条记录」。
    const existingRecords = await db.getAllPlayRecords(auth.username);
    const replacedKeys = Object.entries(existingRecords)
      .filter(([existingKey, existingRecord]) => {
        if (existingKey === key || !existingRecord) return false;
        return (
          buildPlayRecordContentKey(existingRecord) ===
          normalizedRecord.content_key
        );
      })
      .map(([existingKey]) => existingKey);

    await Promise.all(
      replacedKeys.map((existingKey) =>
        db.deletePlayRecordByKey(auth.username, existingKey),
      ),
    );

    await db.savePlayRecord(auth.username, source, id, normalizedRecord);

    // 跨源覆盖删除旧记录时同步清理旧海报
    await Promise.all(
      replacedKeys.map(async (existingKey) => {
        await deleteStoredPoster(auth.username, existingKey).catch(
          () => undefined,
        );
      }),
    );
    // 异步保存本记录海报到服务端（不阻塞保存接口）
    schedulePosterSave(auth.username, key, normalizedRecord.cover);

    return NextResponse.json(
      {
        success: true,
        key,
        content_key: normalizedRecord.content_key,
        cover_server: buildServerCoverUrl(key, normalizedRecord.cover),
        replaced: replacedKeys,
      },
      { status: 200, headers: corsHeaders() },
    );
  } catch (error) {
    console.error('Failed to save play record', error);
    return NextResponse.json(
      { error: 'Internal Server Error' },
      { status: 500 },
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const { searchParams } = new URL(request.url);
    const key = searchParams.get('key');

    if (key) {
      if (key.startsWith('private:progress:')) {
        await db.deletePlayRecordByKey(auth.username, key);
      } else {
        const [source, id] = key.split('+');
        if (!source || !id) {
          return NextResponse.json(
            { error: 'Invalid key format' },
            { status: 400 },
          );
        }

        await db.deletePlayRecord(auth.username, source, id);
      }
      await deleteStoredPoster(auth.username, key).catch(() => undefined);
    } else {
      const all = await db.getAllPlayRecords(auth.username);
      await Promise.all(
        Object.keys(all).map(async (rawKey) => {
          const [source, id] = rawKey.split('+');
          if (source && id) {
            await db.deletePlayRecord(auth.username, source, id);
            await deleteStoredPoster(auth.username, rawKey).catch(
              () => undefined,
            );
            return;
          }

          await db.deletePlayRecordByKey(auth.username, rawKey);
          await deleteStoredPoster(auth.username, rawKey).catch(
            () => undefined,
          );
        }),
      );
    }

    return NextResponse.json(
      { success: true },
      { status: 200, headers: corsHeaders() },
    );
  } catch (error) {
    console.error('Failed to delete play record', error);
    return NextResponse.json(
      { error: 'Internal Server Error' },
      { status: 500 },
    );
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
