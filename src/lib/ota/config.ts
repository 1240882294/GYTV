import os from 'os';
import path from 'path';

export type OtaPlatform = 'mobile' | 'tv';

export interface OtaPlatformConfig {
  platform: OtaPlatform;
  owner: string;
  repo: string;
  token: string;
  cacheDir: string;
  releaseCacheTtlMs: number;
  assetCacheMaxAgeMs: number;
  maxAssetBytes: number;
  allowPrerelease: boolean;
}

const DEFAULT_OWNER = '1240882294';

const DEFAULT_REPOS: Record<OtaPlatform, string> = {
  mobile: 'GYTV-Mobile',
  tv: 'GYTV-TV',
};

function readNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseOtaPlatform(
  raw: string | null | undefined,
): OtaPlatform | null {
  if (!raw) return null;

  switch (raw.trim().toLowerCase()) {
    case 'mobile':
    case 'phone':
    case 'android':
      return 'mobile';
    case 'tv':
    case 'androidtv':
    case 'android-tv':
      return 'tv';
    default:
      return null;
  }
}

export function getOtaPlatformConfig(platform: OtaPlatform): OtaPlatformConfig {
  const owner = (process.env.OTA_GITHUB_OWNER || DEFAULT_OWNER).trim();
  const repoEnv =
    platform === 'mobile'
      ? process.env.OTA_MOBILE_REPO
      : process.env.OTA_TV_REPO;

  return {
    platform,
    owner,
    repo: (repoEnv || DEFAULT_REPOS[platform]).trim(),
    token: (process.env.OTA_GITHUB_TOKEN || '').trim(),
    cacheDir: (
      process.env.OTA_CACHE_DIR || path.join(os.tmpdir(), 'gytv-ota-cache')
    ).trim(),
    releaseCacheTtlMs:
      readNumber(process.env.OTA_RELEASE_CACHE_TTL_SECONDS, 300) * 1000,
    assetCacheMaxAgeMs:
      readNumber(process.env.OTA_ASSET_CACHE_MAX_AGE_SECONDS, 86400) * 1000,
    maxAssetBytes: readNumber(process.env.OTA_MAX_ASSET_MB, 300) * 1024 * 1024,
    allowPrerelease:
      (process.env.OTA_ALLOW_PRERELEASE || 'false').trim().toLowerCase() ===
      'true',
  };
}
