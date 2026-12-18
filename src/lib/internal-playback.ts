import { NextRequest } from 'next/server';

import { getEffectiveRequestOrigin } from '@/lib/request-protocol';

const INTERNAL_PATH_PREFIXES = [
  '/api/private-library/',
  '/api/proxy/m3u8-filter',
  '/api/proxy/m3u8-asset',
  '/api/proxy/m3u8',
];

export interface InternalProxyPlaybackTarget {
  /** 客户端拿到的签名代理地址（播放时直接使用，不能再被二次包裹） */
  clientUrl: string;
  /** 代理背后的上游媒体地址（探测可用性/测速时直接访问） */
  upstreamUrl: string;
  referer?: string;
}

function normalizeHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '0.0.0.0'
  );
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

function isInternalPlaylistProxyPath(pathname: string): boolean {
  return (
    pathname === '/api/proxy/m3u8' ||
    pathname.startsWith('/api/proxy/m3u8-filter')
  );
}

function isMatchingRequestOrigin(request: NextRequest, parsed: URL): boolean {
  try {
    const origin = new URL(getEffectiveRequestOrigin(request));
    if (parsed.origin === origin.origin) return true;
    if (parsed.protocol !== origin.protocol) return false;

    const sameHost =
      normalizeHostname(parsed.hostname) ===
        normalizeHostname(origin.hostname) ||
      (isLoopbackHostname(parsed.hostname) &&
        isLoopbackHostname(origin.hostname));
    if (!sameHost) return false;

    return effectivePort(parsed) === effectivePort(origin);
  } catch {
    return false;
  }
}

function hasSignedPlaylistProxyQuery(parsed: URL): boolean {
  if (!isInternalPlaylistProxyPath(parsed.pathname)) return false;
  if (!parsed.searchParams.get('sig')) return false;
  const upstreamUrl = parsed.searchParams.get('url');
  return !!upstreamUrl && /^https?:\/\//i.test(upstreamUrl);
}

/**
 * 判断客户端传入的播放地址是否属于本服务内部地址（含同源/回环别名，以及
 * 本服务签发的 /api/proxy/m3u8-filter 代理地址）。返回内部地址的绝对 URL。
 */
export function resolveInternalPlaybackUrl(
  request: NextRequest,
  rawUrl: string,
): string | null {
  try {
    const origin = getEffectiveRequestOrigin(request);
    const parsed = new URL(rawUrl, origin);
    const sameOrigin = isMatchingRequestOrigin(request, parsed);
    if (!sameOrigin && !hasSignedPlaylistProxyQuery(parsed)) return null;

    if (
      INTERNAL_PATH_PREFIXES.some((prefix) =>
        parsed.pathname.startsWith(prefix),
      )
    ) {
      return parsed.toString();
    }
  } catch {
    if (!/^https?:\/\//i.test(rawUrl)) {
      try {
        return new URL(
          rawUrl,
          getEffectiveRequestOrigin(request),
        ).toString();
      } catch {
        return null;
      }
    }
  }

  return null;
}

/**
 * 解包本服务的签名 m3u8 代理地址：得到需要探测的上游地址，同时保留客户端
 * 应使用的代理地址。非 m3u8 播放清单代理返回 null。
 */
export function unwrapInternalProxyPlaybackUrl(
  rawUrl: string,
): InternalProxyPlaybackTarget | null {
  try {
    const parsed = new URL(rawUrl);
    if (!isInternalPlaylistProxyPath(parsed.pathname)) return null;

    const upstreamUrl = parsed.searchParams.get('url');
    if (!upstreamUrl || !/^https?:\/\//i.test(upstreamUrl)) return null;

    return {
      clientUrl: parsed.toString(),
      upstreamUrl,
      referer: parsed.searchParams.get('referer') || undefined,
    };
  } catch {
    return null;
  }
}
