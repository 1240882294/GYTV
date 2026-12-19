/* eslint-disable no-console */

import { NextRequest } from 'next/server';

import { getOtaPlatformConfig, parseOtaPlatform } from '@/lib/ota/config';
import {
  filterAssetsForPlatform,
  getReleases,
  matchesPlatformTag,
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
  tagPrefix: string,
  assetPrefix: string,
) {
  return {
    tag: release.tag,
    version: release.version,
    name: release.name,
    notes: release.notes,
    publishedAt: release.publishedAt,
    prerelease: release.prerelease,
    htmlUrl: release.htmlUrl,
    // 只暴露当前平台、且与 tag 精确对应的安装包，另一端资产/旧调试包不会出现在列表里
    assets: filterAssetsForPlatform(release, tagPrefix, assetPrefix).map(
      (asset) => {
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
      },
    ),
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

  // 跨端调用防护：如果客户端上报的版本号带的是另一端的平台前缀
  // （如平台 tv 却上报 V1.4.0，或平台 mobile 却上报 T2.0.0），直接拒绝，避免串端升级。
  // 历史小写 v 前缀（v1.3.x）与空值不拦截，保证旧版客户端仍能升级到新平台版本线。
  const currentTrimmed = currentVersion.trim();
  const currentHasExplicitPrefix =
    currentTrimmed.startsWith('V') || currentTrimmed.startsWith('T');
  if (
    currentHasExplicitPrefix &&
    !matchesPlatformTag(currentTrimmed, cfg.tagPrefix)
  ) {
    return otaErrorResponse(
      new OtaError(
        'OTA_PLATFORM_MISMATCH',
        400,
        `当前版本 ${currentTrimmed} 不属于 ${platform} 平台（${platform} 端版本必须以 ${cfg.tagPrefix} 开头，版本线 ${cfg.versionLine}）`,
      ),
    );
  }

  try {
    const { releases, cached } = await getReleases(cfg);
    // 只从当前平台仓库里挑选 tag 前缀匹配（V* / T*）的正式 Release；
    // 历史 v1.x 调试签名包与另一端前缀的 tag 一律忽略。
    const latest = pickLatestRelease(releases, allowPrerelease, cfg.tagPrefix);
    const origin = getEffectiveRequestOrigin(request);

    if (!latest) {
      return otaJson({
        ok: true,
        platform,
        repository: `${cfg.owner}/${cfg.repo}`,
        packageName: cfg.packageName,
        tagPrefix: cfg.tagPrefix,
        assetPrefix: cfg.assetPrefix,
        versionLine: cfg.versionLine,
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
      packageName: cfg.packageName,
      tagPrefix: cfg.tagPrefix,
      assetPrefix: cfg.assetPrefix,
      versionLine: cfg.versionLine,
      currentVersion,
      latestVersion: latest.version,
      updateAvailable: isNewerVersion(latest.version, currentVersion),
      release: serializeRelease(
        latest,
        origin,
        platform,
        cfg.tagPrefix,
        cfg.assetPrefix,
      ),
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
