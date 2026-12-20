import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getAvailableApiSites, getConfig } from '@/lib/config';
import {
  buildFilterProxyUrl,
  isSourceAdFilterDisabled,
  shouldUseServerSideEpisodeProxy,
} from '@/lib/episode-rewriter';
import {
  resolveInternalPlaybackUrl,
  unwrapInternalProxyPlaybackUrl,
} from '@/lib/internal-playback';
import {
  probePlaybackUrl,
  selectEffectivePlaybackTarget,
} from '@/lib/playback-probe';
import { resolveExternalPlaybackUrl } from '@/lib/playback-url-resolver';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';

export const runtime = 'nodejs';

const DEFAULT_PROBE_TIMEOUT_MS = 8000;
const MIN_PROBE_TIMEOUT_MS = 2500;
const MAX_PROBE_TIMEOUT_MS = 15000;
const PROBE_BUDGET_MARGIN_MS = 100;

function clampProbeTimeout(rawValue: string | null): number {
  const value = Number(rawValue);
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_PROBE_TIMEOUT_MS;
  }
  return Math.max(
    MIN_PROBE_TIMEOUT_MS,
    Math.min(MAX_PROBE_TIMEOUT_MS, Math.round(value)),
  );
}

function buildProbeFailure(input: {
  message: string;
  failureKind:
    | 'empty'
    | 'timeout'
    | 'resolver'
    | 'manifest'
    | 'fragment'
    | 'media'
    | 'network'
    | 'unsupported'
    | 'unknown';
  mediaType?: 'hls' | 'file' | 'page' | 'unknown';
  resolvedUrl?: string;
}) {
  return {
    quality: '未知',
    loadSpeed: '未知',
    pingTime: 0,
    hasError: true,
    status: 'failed',
    message: input.message,
    failureKind: input.failureKind,
    testedAt: Date.now(),
    resolvedUrl: input.resolvedUrl,
    mediaType: input.mediaType || 'unknown',
  };
}

function buildProbePartial(input: {
  message: string;
  failureKind:
    | 'empty'
    | 'timeout'
    | 'resolver'
    | 'manifest'
    | 'fragment'
    | 'media'
    | 'network'
    | 'unsupported'
    | 'unknown';
  mediaType?: 'hls' | 'file' | 'page' | 'unknown';
  resolvedUrl?: string;
}) {
  return {
    quality: '未知',
    loadSpeed: '未知',
    pingTime: 0,
    hasError: false,
    status: 'partial',
    message: input.message,
    playable: false,
    failureKind: input.failureKind,
    testedAt: Date.now(),
    resolvedUrl: input.resolvedUrl,
    mediaType: input.mediaType || 'unknown',
  };
}

/**
 * v2.3.7：探测整体预算到点时的降级返回（partial 而非 failed）。
 * 客户端把 partial 当作「连通但未完全确认」，仍可优先尝试该线路，不会直接判死。
 */
function buildProbeBudgetTimeoutPayload(rawUrl: string) {
  return {
    ...buildProbePartial({
      message: '预检超出时间预算，播放时继续尝试',
      failureKind: 'timeout',
      mediaType: 'unknown',
      resolvedUrl: rawUrl,
    }),
    originalUrl: rawUrl,
    playbackUrl: rawUrl,
    resolvedUrl: rawUrl,
    mediaType: 'unknown',
    resolved: false,
    proxied: false,
    budgetTimeout: true,
  };
}

export async function GET(request: NextRequest) {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authInfo?.username || (authResult.isLocalMode ? '__local__' : '');
  const { searchParams } = new URL(request.url);
  const rawUrl = (searchParams.get('url') || '').trim();
  const source = (searchParams.get('source') || '').trim();
  const timeoutMs = clampProbeTimeout(searchParams.get('timeoutMs'));

  if (!rawUrl) {
    return NextResponse.json(
      buildProbeFailure({
        message: '播放地址为空',
        failureKind: 'empty',
      }),
      { status: 400 },
    );
  }

  if (source && source !== 'private_library') {
    const apiSites = await getAvailableApiSites(username);
    if (!apiSites.some((site) => site.key === source)) {
      return NextResponse.json(
        { error: 'Source is not available for current user' },
        { status: 403 },
      );
    }
  }

  // v2.3.7：解析 + 多阶段探测纳入同一个时间预算，避免解析页面/多级清单/分片测速串行叠加到 4~5 秒
  const budgetMs = Math.max(
    800,
    timeoutMs - PROBE_BUDGET_MARGIN_MS,
  );
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<Record<string, any>>((resolve) => {
    timer = setTimeout(() => {
      resolve(buildProbeBudgetTimeoutPayload(rawUrl));
    }, budgetMs);
  });

  const runProbe = async (): Promise<Record<string, any>> => {
    const internalPlaybackUrl = resolveInternalPlaybackUrl(request, rawUrl);
    const internalProxy = internalPlaybackUrl
      ? unwrapInternalProxyPlaybackUrl(internalPlaybackUrl)
      : null;
    const resolution = internalPlaybackUrl
      ? {
          originalUrl: rawUrl,
          resolvedUrl: internalPlaybackUrl,
          mediaType: isLikelyHlsUrl(internalPlaybackUrl)
            ? ('hls' as const)
            : ('file' as const),
          resolved: false,
          referer: internalProxy?.referer,
          contentType: undefined,
        }
      : await resolveExternalPlaybackUrl(rawUrl);
    let playbackUrl = resolution.resolvedUrl || rawUrl;
    let proxied = false;

    if (!playbackUrl || resolution.mediaType === 'page') {
      return {
        ...buildProbePartial({
          message:
            resolution.error || '播放页已连通，等待播放时进一步解析媒体地址',
          failureKind: 'resolver',
          mediaType: resolution.mediaType,
          resolvedUrl: playbackUrl || resolution.resolvedUrl,
        }),
        originalUrl: resolution.originalUrl || rawUrl,
        playbackUrl,
        resolved: resolution.resolved,
        proxied,
      };
    }

    try {
      const config = await getConfig();
      if (
        !internalPlaybackUrl &&
        source !== 'private_library' &&
        isLikelyHlsUrl(playbackUrl) &&
        shouldUseServerSideEpisodeProxy(config, request) &&
        !isSourceAdFilterDisabled(config, source)
      ) {
        const proxiedUrl = buildFilterProxyUrl(
          request,
          playbackUrl,
          resolution.referer,
        );
        proxied = proxiedUrl !== playbackUrl;
        playbackUrl = proxiedUrl;
      }
    } catch {
      // Keep the resolved direct URL when config lookup fails.
    }

    if (internalProxy) {
      // 已签名的同源代理地址：直接探测其上游地址，避免在 Docker/反代下
      // 自请求外部端口失败；返回给客户端的仍是原始签名代理地址（不再二次包裹）。
      const probeResult = await probePlaybackUrl(internalProxy.upstreamUrl, {
        request,
        timeoutMs,
        referer: internalProxy.referer,
        mediaType: resolution.mediaType,
      });

      return {
        ...probeResult,
        originalUrl: resolution.originalUrl || rawUrl,
        playbackUrl: internalProxy.clientUrl,
        resolvedUrl: internalProxy.clientUrl,
        mediaType: probeResult.mediaType || resolution.mediaType,
        resolved: false,
        proxied: true,
        contentType: resolution.contentType,
        referer: internalProxy.referer,
      };
    }

    const probeResult = await probePlaybackUrl(playbackUrl, {
      request,
      timeoutMs,
      referer: resolution.referer,
      mediaType: resolution.mediaType,
    });
    const effectiveTarget = selectEffectivePlaybackTarget({
      playbackUrl,
      resolvedUrl: probeResult.resolvedUrl,
      proxied,
    });

    return {
      ...probeResult,
      originalUrl: resolution.originalUrl || rawUrl,
      playbackUrl: effectiveTarget.playbackUrl,
      resolvedUrl: effectiveTarget.resolvedUrl,
      mediaType: probeResult.mediaType || resolution.mediaType,
      resolved: resolution.resolved,
      proxied: effectiveTarget.proxied,
      contentType: resolution.contentType,
      referer: resolution.referer,
    };
  };

  try {
    const payload = await Promise.race([runProbe(), timeoutPromise]);
    return NextResponse.json(payload, {
      headers: {
        'Cache-Control': 'no-store',
        'X-GYTV-Probe-Budget': `${budgetMs}ms`,
      },
    });
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
