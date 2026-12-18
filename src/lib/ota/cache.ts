import { createWriteStream, promises as fs } from 'fs';
import path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';

import { OtaPlatformConfig } from './config';
import {
  buildGithubHeaders,
  isSafeAssetName,
  OtaAsset,
  OtaError,
  OtaRelease,
} from './github';

const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

export interface CachedAsset {
  filePath: string;
  fileName: string;
  size: number;
  contentType: string;
  cacheHit: boolean;
}

function sanitizeTag(tag: string): string {
  return tag.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'latest';
}

export function getAssetFilePath(
  cfg: OtaPlatformConfig,
  release: OtaRelease,
  assetName: string,
): string {
  return path.join(
    cfg.cacheDir,
    cfg.platform,
    `${sanitizeTag(release.tag)}__${assetName}`,
  );
}

export async function ensureAssetCached(
  cfg: OtaPlatformConfig,
  release: OtaRelease,
  asset: OtaAsset,
): Promise<CachedAsset> {
  if (!isSafeAssetName(asset.name)) {
    throw new OtaError(
      'OTA_INVALID_ASSET_NAME',
      400,
      `非法的安装包文件名: ${asset.name}`,
    );
  }

  if (asset.size > cfg.maxAssetBytes) {
    throw new OtaError(
      'OTA_ASSET_TOO_LARGE',
      413,
      `安装包超过大小限制（${Math.round(
        cfg.maxAssetBytes / 1024 / 1024,
      )}MB）`,
    );
  }

  const filePath = getAssetFilePath(cfg, release, asset.name);
  await fs.mkdir(path.dirname(filePath), { recursive: true });

  try {
    const stat = await fs.stat(filePath);
    const fresh = Date.now() - stat.mtimeMs <= cfg.assetCacheMaxAgeMs;
    const sizeOk = asset.size > 0 ? stat.size === asset.size : stat.size > 0;
    if (fresh && sizeOk) {
      return {
        filePath,
        fileName: asset.name,
        size: stat.size,
        contentType: asset.contentType,
        cacheHit: true,
      };
    }
  } catch {
    // 缓存文件不存在，继续下载
  }

  const headers: Record<string, string> = {
    ...buildGithubHeaders(cfg.token),
    Accept: 'application/octet-stream',
  };

  let response: Response;
  try {
    response = await fetch(asset.downloadUrl, {
      headers,
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    throw new OtaError(
      'OTA_ASSET_DOWNLOAD_FAILED',
      502,
      `从 GitHub 拉取安装包失败: ${
        error instanceof Error ? error.message : '未知错误'
      }`,
    );
  }

  if (!response.ok || !response.body) {
    throw new OtaError(
      'OTA_ASSET_DOWNLOAD_FAILED',
      502,
      `从 GitHub 拉取安装包失败: HTTP ${response.status}`,
    );
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > cfg.maxAssetBytes) {
    throw new OtaError('OTA_ASSET_TOO_LARGE', 413, '安装包超过大小限制');
  }

  const tempPath = `${filePath}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2)}.part`;

  let written = 0;
  try {
    const source = Readable.fromWeb(
      response.body as unknown as import('stream/web').ReadableStream<Uint8Array>,
    );

    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        written += chunk.length;
        if (written > cfg.maxAssetBytes) {
          callback(
            new OtaError('OTA_ASSET_TOO_LARGE', 413, '安装包超过大小限制'),
          );
          return;
        }
        callback(null, chunk);
      },
    });

    await pipeline(source, counter, createWriteStream(tempPath));
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);

    if (error instanceof OtaError) throw error;

    throw new OtaError(
      'OTA_ASSET_DOWNLOAD_FAILED',
      502,
      `安装包写入缓存失败: ${
        error instanceof Error ? error.message : '未知错误'
      }`,
    );
  }

  return {
    filePath,
    fileName: asset.name,
    size: written,
    contentType: asset.contentType,
    cacheHit: false,
  };
}
