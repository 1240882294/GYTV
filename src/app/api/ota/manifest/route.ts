/* eslint-disable no-console */

import { NextRequest } from 'next/server';

import { getOtaPlatformConfig, parseOtaPlatform } from '@/lib/ota/config';
import { getReleases, OtaError } from '@/lib/ota/github';
import { otaErrorResponse, otaJson } from '@/lib/ota/http';
import { getEffectiveRequestOrigin } from '@/lib/request-protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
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

  const cfg = getOtaPlatformConfig(platform);
  const origin = getEffectiveRequestOrigin(request);

  try {
    const { releases, cached } = await getReleases(cfg);

    return otaJson({
      ok: true,
      platform,
      repository: `${cfg.owner}/${cfg.repo}`,
      cached,
      releases: releases.map((release) => ({
        tag: release.tag,
        version: release.version,
        name: release.name,
        notes: release.notes,
        publishedAt: release.publishedAt,
        prerelease: release.prerelease,
        htmlUrl: release.htmlUrl,
        assets: release.assets.map((asset) => {
          const query = new URLSearchParams({
            platform,
            asset: asset.name,
            tag: release.tag,
          });
          const downloadPath = `/api/ota/download?${query.toString()}`;
          return {
            name: asset.name,
            size: asset.size,
            contentType: asset.contentType,
            downloadPath,
            downloadUrl: `${origin}${downloadPath}`,
          };
        }),
      })),
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[OTA] manifest failed:', error);
    return otaErrorResponse(error);
  }
}

export async function OPTIONS() {
  return otaJson({ ok: true });
}
