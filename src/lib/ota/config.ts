import os from 'os';
import path from 'path';

export type OtaPlatform = 'mobile' | 'tv';

export interface OtaPlatformRule {
  /** 该平台 Release tag 与 versionName 的唯一前缀（手机端 V / TV 端 T） */
  tagPrefix: 'V' | 'T';
  /** 该平台安装包资产名前缀 */
  assetPrefix: string;
  /** 该平台 APK 的包名（用于文档与跨端校验） */
  packageName: string;
  /** 版本线说明（与另一端的数字段不重叠） */
  versionLine: string;
}

export interface OtaPlatformConfig extends OtaPlatformRule {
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

/**
 * 两端彻底隔离规则（服务端 OTA 强制校验）：
 *  - 手机端：版本 V1.x（主版本固定 1），资产 gytv-mobile-V<tag>.apk，包名 com.gytv.mobile
 *  - TV 端：版本 T2.x（主版本固定 2，自 T2.0.0 起），资产 gytv-tv-T<tag>.apk，包名 com.gytv.tv
 * 数字段不重叠、tag/资产/包名三重前缀互斥，避免远端拉取时把手机端包发给电视端或反之。
 */
export const PLATFORM_RULES: Record<OtaPlatform, OtaPlatformRule> = {
  mobile: {
    tagPrefix: 'V',
    assetPrefix: 'gytv-mobile-',
    packageName: 'com.gytv.mobile',
    versionLine: 'V1.x.y',
  },
  tv: {
    tagPrefix: 'T',
    assetPrefix: 'gytv-tv-',
    packageName: 'com.gytv.tv',
    versionLine: 'T2.x.y',
  },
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
  const rule = PLATFORM_RULES[platform];

  return {
    platform,
    owner,
    repo: (repoEnv || DEFAULT_REPOS[platform]).trim(),
    tagPrefix: rule.tagPrefix,
    assetPrefix: rule.assetPrefix,
    packageName: rule.packageName,
    versionLine: rule.versionLine,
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
