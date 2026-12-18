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
import { resolveExternalPlaybackUrl } from '@/lib/playback-url-resolver';
import { isLikelyHlsUrl } from '@/lib/player/hls-url';

export const runtime = 'nodejs';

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

  if (!rawUrl) {
    return NextResponse.json({ error: 'Missing url' }, { status: 400 });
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

  // 已经带有签名的代理地址：原样返回，绝不能再次解析/二次包裹。
  const internalPlaybackUrl = resolveInternalPlaybackUrl(request, rawUrl);
  const internalProxy = internalPlaybackUrl
    ? unwrapInternalProxyPlaybackUrl(internalPlaybackUrl)
    : null;
  if (internalProxy) {
    return NextResponse.json(
      {
        originalUrl: rawUrl,
        resolvedUrl: internalProxy.clientUrl,
        mediaType: isLikelyHlsUrl(internalProxy.clientUrl)
          ? 'hls'
          : 'file',
        resolved: false,
        ...(internalProxy.referer ? { referer: internalProxy.referer } : {}),
        playbackUrl: internalProxy.clientUrl,
        proxied: true,
      },
      {
        headers: {
          'Cache-Control': 'private, max-age=60',
        },
      },
    );
  }

  const resolution = await resolveExternalPlaybackUrl(rawUrl);
  let playbackUrl = resolution.resolvedUrl || rawUrl;
  let proxied = false;

  try {
    const config = await getConfig();
    if (
      source !== 'private_library' &&
      isLikelyHlsUrl(playbackUrl) &&
      shouldUseServerSideEpisodeProxy(config, request) &&
      !isSourceAdFilterDisabled(config, source)
    ) {
      playbackUrl = buildFilterProxyUrl(
        request,
        playbackUrl,
        resolution.referer,
      );
      proxied = playbackUrl !== resolution.resolvedUrl;
    }
  } catch {
    // Keep the resolved direct URL when config lookup fails.
  }

  return NextResponse.json(
    {
      ...resolution,
      playbackUrl,
      proxied,
    },
    {
      headers: {
        'Cache-Control': 'private, max-age=60',
      },
    },
  );
}
