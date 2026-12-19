/* eslint-disable no-console */

import { createReadStream, promises as fs } from 'fs';
import { NextRequest } from 'next/server';
import { Readable } from 'stream';

import { ensureAssetCached } from '@/lib/ota/cache';
import { getOtaPlatformConfig, parseOtaPlatform } from '@/lib/ota/config';
import {
  findAsset,
  getReleases,
  isPlatformAsset,
  matchesPlatformTag,
  OtaError,
  OtaRelease,
  pickLatestRelease,
} from '@/lib/ota/github';
import { otaErrorResponse, otaJson } from '@/lib/ota/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function buildCorsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Range, Content-Type',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Expose-Headers':
      'Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Content-Type',
  };
}

function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;

  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';

  const rawStart = match[1];
  const rawEnd = match[2];
  if (!rawStart && !rawEnd) return 'invalid';

  let start: number;
  let end: number;

  if (!rawStart) {
    // bytes=-500 表示最后 500 字节
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return 'invalid';
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= size ||
    end < start
  ) {
    return 'invalid';
  }

  return { start, end: Math.min(end, size - 1) };
}

async function resolveRelease(
  releases: OtaRelease[],
  tag: string | null,
  allowPrerelease: boolean,
  tagPrefix: string,
): Promise<OtaRelease | null> {
  // 只允许解析当前平台前缀（V* / T*）的 Release，显式指定 tag 时也不放行其它端/旧版 tag。
  if (tag) {
    if (!matchesPlatformTag(tag, tagPrefix)) return null;
    return releases.find((release) => release.tag === tag) || null;
  }
  return pickLatestRelease(releases, allowPrerelease, tagPrefix);
}

async function handleDownload(
  request: NextRequest,
  headOnly: boolean,
): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const platform = parseOtaPlatform(searchParams.get('platform'));
  if (!platform) {
    return otaErrorResponse(
      new OtaError(
        'OTA_INVALID_PLATFORM',
        400,
        '缺少或非法的 platform 参数，可选值: mobile | tv',
      ),
    );
  }

  const assetName = (searchParams.get('asset') || '').trim();
  if (!assetName) {
    return otaErrorResponse(
      new OtaError('OTA_ASSET_NOT_FOUND', 400, '缺少 asset 参数'),
    );
  }

  const tag = (searchParams.get('tag') || '').trim() || null;
  const cfg = getOtaPlatformConfig(platform);

  try {
    if (!assetName.startsWith(cfg.assetPrefix)) {
      return otaErrorResponse(
        new OtaError(
          'OTA_PLATFORM_MISMATCH',
          403,
          `${platform} 平台只允许下载 ${cfg.assetPrefix} 开头的安装包（版本线 ${cfg.versionLine}）`,
        ),
      );
    }

    const { releases } = await getReleases(cfg);
    const release = await resolveRelease(
      releases,
      tag,
      cfg.allowPrerelease,
      cfg.tagPrefix,
    );
    if (!release) {
      return otaErrorResponse(
        new OtaError(
          'OTA_NO_RELEASE',
          404,
          `暂无可用的 ${platform} 平台发布版本（版本必须以 ${cfg.tagPrefix} 开头）`,
        ),
      );
    }

    // 资产必须与当前平台、当前 tag 精确对应（gytv-tv-T2.0.0.apk / gytv-mobile-V1.4.0.apk），
    // 防止 Release 误挂另一端的安装包或旧版调试签名包被下载。
    if (!isPlatformAsset(assetName, cfg.tagPrefix, cfg.assetPrefix, release.tag)) {
      return otaErrorResponse(
        new OtaError(
          'OTA_PLATFORM_MISMATCH',
          403,
          `安装包 ${assetName} 与 ${platform} 平台版本 ${release.tag} 不匹配（应为 ${cfg.assetPrefix}${release.tag}.apk）`,
        ),
      );
    }

    const asset = findAsset(release, assetName);
    if (!asset) {
      return otaErrorResponse(
        new OtaError(
          'OTA_ASSET_NOT_FOUND',
          404,
          `版本 ${release.tag} 中不存在安装包 ${assetName}`,
        ),
      );
    }

    const cached = await ensureAssetCached(cfg, release, asset);
    const stat = await fs.stat(cached.filePath);
    const size = stat.size;

    const baseHeaders: Record<string, string> = {
      ...buildCorsHeaders(),
      'Content-Type': cached.contentType || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=3600',
      'Content-Disposition': `attachment; filename="${asset.name}"; filename*=UTF-8''${encodeURIComponent(
        asset.name,
      )}`,
      ETag: `"${release.tag}-${asset.name}-${size}"`,
    };

    const range = parseRange(request.headers.get('range'), size);

    if (range === 'invalid') {
      return new Response(null, {
        status: 416,
        headers: {
          ...baseHeaders,
          'Content-Range': `bytes */${size}`,
        },
      });
    }

    if (range) {
      const headers: Record<string, string> = {
        ...baseHeaders,
        'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
        'Content-Length': String(range.end - range.start + 1),
      };

      if (headOnly) {
        return new Response(null, { status: 206, headers });
      }

      const stream = createReadStream(cached.filePath, {
        start: range.start,
        end: range.end,
      });
      return new Response(
        Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>,
        { status: 206, headers },
      );
    }

    const headers: Record<string, string> = {
      ...baseHeaders,
      'Content-Length': String(size),
    };

    if (headOnly) {
      return new Response(null, { status: 200, headers });
    }

    const stream = createReadStream(cached.filePath);
    return new Response(
      Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>,
      { status: 200, headers },
    );
  } catch (error) {
    console.error('[OTA] download failed:', error);
    return otaErrorResponse(error);
  }
}

export async function GET(request: NextRequest) {
  return handleDownload(request, false);
}

export async function HEAD(request: NextRequest) {
  return handleDownload(request, true);
}

export async function OPTIONS() {
  return otaJson({ ok: true });
}
