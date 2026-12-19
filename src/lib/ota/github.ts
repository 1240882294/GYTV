import { OtaPlatformConfig } from './config';
import { parseSemver } from './semver';

export type OtaErrorCode =
  | 'OTA_INVALID_PLATFORM'
  | 'OTA_REPOSITORY_NOT_FOUND'
  | 'OTA_NO_RELEASE'
  | 'OTA_ASSET_NOT_FOUND'
  | 'OTA_INVALID_ASSET_NAME'
  | 'OTA_PLATFORM_MISMATCH'
  | 'OTA_UPSTREAM_RATE_LIMITED'
  | 'OTA_UPSTREAM_ERROR'
  | 'OTA_ASSET_TOO_LARGE'
  | 'OTA_ASSET_DOWNLOAD_FAILED'
  | 'OTA_RANGE_NOT_SATISFIABLE';

export class OtaError extends Error {
  code: OtaErrorCode;
  status: number;

  constructor(code: OtaErrorCode, status: number, message: string) {
    super(message);
    this.name = 'OtaError';
    this.code = code;
    this.status = status;
  }
}

export interface OtaAsset {
  name: string;
  size: number;
  contentType: string;
  downloadUrl: string;
}

export interface OtaRelease {
  tag: string;
  version: string;
  name: string;
  notes: string;
  publishedAt: string;
  prerelease: boolean;
  draft: boolean;
  htmlUrl: string;
  assets: OtaAsset[];
}

interface ReleaseCacheEntry {
  expiresAt: number;
  etag: string;
  releases: OtaRelease[];
}

type GithubReleaseResponse = {
  tag_name?: string;
  name?: string | null;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
  html_url?: string;
  assets?: {
    name?: string;
    size?: number;
    content_type?: string | null;
    browser_download_url?: string;
  }[];
};

const RELEASE_FETCH_TIMEOUT_MS = 12000;

const globalForOta = globalThis as typeof globalThis & {
  __gytvOtaReleaseCache?: Map<string, ReleaseCacheEntry>;
};

function getReleaseCache(): Map<string, ReleaseCacheEntry> {
  if (!globalForOta.__gytvOtaReleaseCache) {
    globalForOta.__gytvOtaReleaseCache = new Map();
  }
  return globalForOta.__gytvOtaReleaseCache;
}

function mapGithubRelease(raw: GithubReleaseResponse): OtaRelease {
  const tag = (raw.tag_name || '').trim();
  const assets: OtaAsset[] = (raw.assets || [])
    .filter((asset) => asset && asset.name && asset.browser_download_url)
    .map((asset) => ({
      name: asset.name as string,
      size: Number(asset.size) || 0,
      contentType: asset.content_type || 'application/octet-stream',
      downloadUrl: asset.browser_download_url as string,
    }));

  return {
    tag,
    // 保留 V/T 平台前缀（如 V1.3.2 / T1.3.1），比较时由 parseSemver 解析前缀
    version: tag,
    name: raw.name || tag,
    notes: raw.body || '',
    publishedAt: raw.published_at || '',
    prerelease: Boolean(raw.prerelease),
    draft: Boolean(raw.draft),
    htmlUrl: raw.html_url || '',
    assets,
  };
}

export function buildGithubHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'GYTV-OTA-Proxy/1.0',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export async function getReleases(
  cfg: OtaPlatformConfig,
): Promise<{ releases: OtaRelease[]; cached: boolean }> {
  const cacheKey = `${cfg.owner}/${cfg.repo}`.toLowerCase();
  const cache = getReleaseCache();
  const cached = cache.get(cacheKey);

  if (cached && cached.expiresAt > Date.now()) {
    return { releases: cached.releases, cached: true };
  }

  const url = `https://api.github.com/repos/${encodeURIComponent(
    cfg.owner,
  )}/${encodeURIComponent(cfg.repo)}/releases?per_page=30`;

  let response: Response;
  try {
    response = await fetch(url, {
      headers: buildGithubHeaders(cfg.token),
      cache: 'no-store',
      signal: AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new OtaError(
      'OTA_UPSTREAM_ERROR',
      502,
      `请求 GitHub 发布信息失败: ${
        error instanceof Error ? error.message : '未知错误'
      }`,
    );
  }

  if (response.status === 404) {
    throw new OtaError(
      'OTA_REPOSITORY_NOT_FOUND',
      404,
      `未找到仓库 ${cfg.owner}/${cfg.repo}，或仓库中还没有 Release`,
    );
  }

  if (response.status === 403 || response.status === 429) {
    throw new OtaError(
      'OTA_UPSTREAM_RATE_LIMITED',
      503,
      'GitHub API 访问受限（可能触发了速率限制），请稍后重试',
    );
  }

  if (!response.ok) {
    throw new OtaError(
      'OTA_UPSTREAM_ERROR',
      502,
      `GitHub API 返回异常状态: ${response.status}`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new OtaError('OTA_UPSTREAM_ERROR', 502, 'GitHub 返回内容无法解析');
  }

  if (!Array.isArray(payload)) {
    throw new OtaError('OTA_UPSTREAM_ERROR', 502, 'GitHub 返回格式不符合预期');
  }

  const releases = (payload as GithubReleaseResponse[])
    .map(mapGithubRelease)
    .filter((release) => release.tag && !release.draft);

  cache.set(cacheKey, {
    expiresAt: Date.now() + cfg.releaseCacheTtlMs,
    etag: response.headers.get('etag') || '',
    releases,
  });

  return { releases, cached: false };
}

/** 平台版本前缀严格匹配：手机端只认 V 开头，TV 端只认 T 开头（历史 v 前缀不再参与 OTA） */
export function matchesPlatformTag(tag: string, tagPrefix: string): boolean {
  return Boolean(tagPrefix) && tag.startsWith(tagPrefix);
}

/** 该平台某一 tag 对应的唯一安装包资产名：gytv-mobile-V1.4.0.apk / gytv-tv-T2.0.0.apk */
export function getPlatformAssetName(
  tagPrefix: string,
  assetPrefix: string,
  tag: string,
): string {
  return `${assetPrefix}${tag}.apk`;
}

/**
 * 校验资产是否属于指定平台与指定 tag：
 *  - tag 必须以平台前缀开头（V/T）
 *  - 资产名必须精确等于 <assetPrefix><tag>.apk
 * 这样即使 Release 里误挂另一端的包，也不会被列出或下载。
 */
export function isPlatformAsset(
  assetName: string,
  tagPrefix: string,
  assetPrefix: string,
  tag: string,
): boolean {
  if (!matchesPlatformTag(tag, tagPrefix)) return false;
  return assetName === getPlatformAssetName(tagPrefix, assetPrefix, tag);
}

export function filterReleasesForPlatform(
  releases: OtaRelease[],
  tagPrefix: string,
): OtaRelease[] {
  return releases.filter((release) => matchesPlatformTag(release.tag, tagPrefix));
}

export function filterAssetsForPlatform(
  release: OtaRelease,
  tagPrefix: string,
  assetPrefix: string,
): OtaAsset[] {
  return release.assets.filter((asset) =>
    isPlatformAsset(asset.name, tagPrefix, assetPrefix, release.tag),
  );
}

export function pickLatestRelease(
  releases: OtaRelease[],
  allowPrerelease: boolean,
  tagPrefix = '',
): OtaRelease | null {
  const candidates = releases.filter((release) => {
    if (release.draft) return false;
    if (!release.tag) return false;
    if (tagPrefix && !matchesPlatformTag(release.tag, tagPrefix)) return false;
    if (release.prerelease && !allowPrerelease) return false;
    return true;
  });

  if (candidates.length === 0) return null;

  return candidates.slice().sort((a, b) => {
    const aParsed = parseSemver(a.version);
    const bParsed = parseSemver(b.version);

    if (aParsed && bParsed) {
      if (aParsed.major !== bParsed.major) return bParsed.major - aParsed.major;
      if (aParsed.minor !== bParsed.minor) return bParsed.minor - aParsed.minor;
      if (aParsed.patch !== bParsed.patch) return bParsed.patch - aParsed.patch;
      // 有预发布标识的版本低于正式版本
      if (aParsed.prerelease.length !== bParsed.prerelease.length) {
        return aParsed.prerelease.length === 0 ? -1 : 1;
      }
    }

    return (b.publishedAt || '').localeCompare(a.publishedAt || '');
  })[0];
}

export function findAsset(
  release: OtaRelease,
  assetName: string,
): OtaAsset | null {
  return release.assets.find((asset) => asset.name === assetName) || null;
}

export function isSafeAssetName(name: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(name) &&
    !name.includes('..')
  );
}
