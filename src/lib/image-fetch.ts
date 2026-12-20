import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * 安全抓取公网图片（供 /api/image-proxy 与观看记录海报持久化复用）。
 *  - 仅允许 http/https 公网地址，禁止内网/回环/凭证/重定向到私网
 *  - 默认超时 8 秒、最大 8MB
 *  - 自动跟随最多 3 次重定向
 */

export const IMAGE_FETCH_TIMEOUT_MS = 8000;
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

export class ImageFetchError extends Error {
  readonly status: number;
  readonly details?: string;

  constructor(message: string, status: number, details?: string) {
    super(message);
    this.name = 'ImageFetchError';
    this.status = status;
    this.details = details;
  }
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    return true;
  }

  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase();
  return (
    normalized === '::' ||
    normalized === '::1' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb') ||
    normalized.startsWith('::ffff:127.') ||
    normalized.startsWith('::ffff:10.') ||
    normalized.startsWith('::ffff:192.168.') ||
    normalized.startsWith('::ffff:169.254.')
  );
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized === 'metadata.google.internal'
  );
}

function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateIpv4(address);
  if (version === 6) return isPrivateIpv6(address);
  return true;
}

export async function assertPublicHttpUrl(url: URL): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http/https URLs are allowed');
  }

  if (url.username || url.password) {
    throw new Error('URLs with credentials are not allowed');
  }

  if (isBlockedHostname(url.hostname)) {
    throw new Error('Localhost and metadata hosts are blocked');
  }

  if (isIP(url.hostname)) {
    if (isPrivateAddress(url.hostname)) {
      throw new Error('Private network addresses are blocked');
    }
    return;
  }

  const resolved = await lookup(url.hostname, { all: true, verbatim: true });
  if (
    resolved.length === 0 ||
    resolved.some((item) => isPrivateAddress(item.address))
  ) {
    throw new Error('Resolved address is not public');
  }
}

async function fetchImageWithRedirects(
  url: URL,
  signal: AbortSignal,
  redirectCount = 0,
): Promise<Response> {
  if (redirectCount > 3) {
    throw new Error('Too many redirects');
  }

  const response = await fetch(url.toString(), {
    signal,
    redirect: 'manual',
    headers: {
      Referer: 'https://movie.douban.com/',
      'User-Agent': USER_AGENT,
      Accept:
        'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    },
  });

  if (
    response.status >= 300 &&
    response.status < 400 &&
    response.headers.has('location')
  ) {
    const nextUrl = new URL(response.headers.get('location') || '', url);
    await assertPublicHttpUrl(nextUrl);
    return fetchImageWithRedirects(nextUrl, signal, redirectCount + 1);
  }

  return response;
}

export function looksLikeImage(buffer: Uint8Array): boolean {
  if (buffer.length < 4) return false;

  return (
    (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) ||
    (buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47) ||
    (buffer[0] === 0x47 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x38) ||
    (buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46) ||
    (buffer[0] === 0x3c &&
      buffer[1] === 0x73 &&
      buffer[2] === 0x76 &&
      buffer[3] === 0x67)
  );
}

export interface FetchedImage {
  data: Uint8Array;
  contentType: string;
  recognizable: boolean;
}

/** 抓取公网图片；调用方需先用 assertPublicHttpUrl 校验初始 URL（错误映射为 400）。 */
export async function fetchRemoteImage(
  parsedUrl: URL,
  timeoutMs = IMAGE_FETCH_TIMEOUT_MS,
): Promise<FetchedImage> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const imageResponse = await fetchImageWithRedirects(
      parsedUrl,
      controller.signal,
    );

    if (!imageResponse.ok) {
      throw new ImageFetchError(
        'Upstream image request failed',
        imageResponse.status,
        imageResponse.statusText,
      );
    }

    const contentType = imageResponse.headers.get('content-type') || '';
    if (contentType && !contentType.toLowerCase().startsWith('image/')) {
      throw new ImageFetchError(
        'Upstream response is not an image',
        415,
        contentType,
      );
    }

    if (!imageResponse.body) {
      throw new ImageFetchError('Image response has no body', 502);
    }

    const declaredSize = Number(imageResponse.headers.get('content-length') || 0);
    if (declaredSize > IMAGE_MAX_BYTES) {
      throw new ImageFetchError('Upstream image is too large', 413);
    }

    const buffer = new Uint8Array(await imageResponse.arrayBuffer());
    if (buffer.byteLength === 0) {
      throw new ImageFetchError('Image response has no body', 502);
    }
    if (buffer.byteLength > IMAGE_MAX_BYTES) {
      throw new ImageFetchError('Upstream image is too large', 413);
    }

    const recognizable = looksLikeImage(buffer);
    if (!contentType && !recognizable) {
      throw new ImageFetchError(
        'Upstream response is not a recognizable image',
        415,
      );
    }

    return {
      data: buffer,
      contentType: contentType || 'image/jpeg',
      recognizable,
    };
  } catch (error) {
    if (error instanceof ImageFetchError) {
      throw error;
    }
    const aborted =
      error instanceof DOMException && error.name === 'AbortError';
    throw new ImageFetchError(
      aborted ? 'Image proxy timeout' : 'Error fetching image',
      aborted ? 504 : 502,
      error instanceof Error ? error.message : undefined,
    );
  } finally {
    clearTimeout(timeout);
  }
}
