import { NextResponse } from 'next/server';

import { getImageCache, setImageCache } from '@/lib/media-cache';
import {
  IMAGE_FETCH_TIMEOUT_MS,
  ImageFetchError,
  assertPublicHttpUrl,
  fetchRemoteImage,
} from '@/lib/image-fetch';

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

// OrionTV 兼容接口（v2.3.0 起增加服务端内存缓存：海报/剧照按 LRU + 容量上限缓存）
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

  try {
    const image = await fetchRemoteImage(parsedUrl, IMAGE_FETCH_TIMEOUT_MS);

    if (image.recognizable) {
      setImageCache(cacheKey, image.data, image.contentType);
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
