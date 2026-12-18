/* eslint-disable no-console */

import { NextRequest } from 'next/server';

import { getOtaPlatformConfig, parseOtaPlatform } from '@/lib/ota/config';
import {
  getReleases,
  OtaError,
  OtaRelease,
  pickLatestRelease,
} from '@/lib/ota/github';
import { otaErrorResponse, otaJson } from '@/lib/ota/http';
import { isNewerVersion } from '@/lib/ota/semver';
import { getEffectiveRequestOrigin } from '@/lib/request-protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function serializeRelease(
  release: OtaRelease,
  origin: string,
  platform: string,
) {
  return {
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
  };
}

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

  const currentVersion =
    searchParams.get('current') ||
    searchParams.get('currentVersion') ||
    searchParams.get('version') ||
    '';
  const channel = (searchParams.get('channel') || 'stable').trim().toLowerCase();
  const cfg = getOtaPlatformConfig(platform);
  const allowPrerelease =
    cfg.allowPrerelease || channel === 'beta' || channel === 'prerelease';

  try {
    const { releases, cached } = await getReleases(cfg);
    const latest = pickLatestRelease(releases, allowPrerelease);
    const origin = getEffectiveRequestOrigin(request);

    if (!latest) {
      return otaJson({
        ok: true,
        platform,
        repository: `${cfg.owner}/${cfg.repo}`,
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        release: null,
        cached,
        checkedAt: new Date().toISOString(),
      });
    }

    return otaJson({
      ok: true,
      platform,
      repository: `${cfg.owner}/${cfg.repo}`,
      currentVersion,
      latestVersion: latest.version,
      updateAvailable: isNewerVersion(latest.version, currentVersion),
      release: serializeRelease(latest, origin, platform),
      cached,
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[OTA] check failed:', error);
    return otaErrorResponse(error);
  }
}

export async function OPTIONS() {
  return otaJson({ ok: true });
}
