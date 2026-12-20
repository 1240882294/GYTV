import { NextResponse } from 'next/server';

import { getImageCache, setImageCache } from '@/lib/media-cache';
import {
  IMAGE_FETCH_TIMEOUT_MS,
  ImageFetchError,
  assertPublicHttpUrl,
  fetchRemoteImage,
} from '@/lib/image-fetch';
import {
  getStoredSharedPoster,
  saveSharedPoster,
} from '@/lib/shared-poster';

export const runtime = 'nodejs';

const IMAGE_CACHE_SECONDS = 15720000;

function jsonError(error: string, status: number, details?: string) {
  return NextResponse.json({ error, details }, { status });
}

function buildImageHeaders(contentType: string, cacheState: 'hit' | 'miss'): Headers {
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set(
    'Cache-Control',
    `public, max-age=${IMAGE_CACHE_SECONDS}, s-maxage=${IMAGE_CACHE_SECONDS}, immutable`,
  );
  headers.set('CDN-Cache-Control', `public, s-maxage=${IMAGE_CACHE_SECONDS}`);
  headers.set(
    'Vercel-CDN-Cache-Control',
    `public, s-maxage=${IMAGE_CACHE_SECONDS}`,
  );
  headers.set('Netlify-Vary', 'query');
  headers.set('X-GYTV-Cache', cacheState);
  return headers;
}

// OrionTV 兼容接口（v2.3.0 起内存缓存；v2.3.6 起公共图片同时落盘到服务端 shared-posters）
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const imageUrl = searchParams.get('url');

  if (!imageUrl) {
    return jsonError('Missing image URL', 400);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(imageUrl);
    await assertPublicHttpUrl(parsedUrl);
  } catch (error) {
    return jsonError(
      'Invalid image URL',
      400,
      error instanceof Error ? error.message : undefined,
    );
  }

  const cacheKey = parsedUrl.toString();
  const cached = getImageCache(cacheKey);
  if (cached) {
    return new Response(Buffer.from(cached.data), {
      status: 200,
      headers: buildImageHeaders(cached.contentType, 'hit'),
    });
  }

  // 内存未命中：尝试服务端磁盘持久化缓存（服务重启后仍可直接命中）
  const stored = await getStoredSharedPoster(cacheKey).catch(() => null);
  if (stored) {
    setImageCache(cacheKey, stored.data, stored.contentType);
    const headers = buildImageHeaders(stored.contentType, 'hit');
    headers.set('X-GYTV-Poster-Cache', stored.source);
    return new Response(Buffer.from(stored.data), {
      status: 200,
      headers,
    });
  }

  try {
    const image = await fetchRemoteImage(parsedUrl, IMAGE_FETCH_TIMEOUT_MS);

    if (image.recognizable) {
      setImageCache(cacheKey, image.data, image.contentType);
      // 落盘为公共持久缓存（失败不影响本次响应）
      await saveSharedPoster(cacheKey, image.data, image.contentType).catch(
        () => false,
      );
    }

    return new Response(Buffer.from(image.data), {
      status: 200,
      headers: buildImageHeaders(image.contentType, 'miss'),
    });
  } catch (error) {
    if (error instanceof ImageFetchError) {
      return jsonError(error.message, error.status, error.details);
    }
    return jsonError(
      'Error fetching image',
      502,
      error instanceof Error ? error.message : undefined,
    );
  }
}
