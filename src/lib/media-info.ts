/**
 * 服务端节目信息聚合（与 Web 播放页信息区一致）
 *
 * 复用 /api/douban/proxy 的抓取能力（豆瓣完整条目 + 短评 + 推荐），
 * 并以 TMDB 作为兜底补全；全部结果写入 media-cache（默认 30 分钟）。
 */
import type { NextRequest } from 'next/server';

import { GET as doubanProxyGet } from '@/app/api/douban/proxy/route';

import { mediaCacheConfig, withMediaCache } from './media-cache';
import {
  isTmdbEnabled,
  tmdbGetCredits,
  tmdbGetMovieDetail,
  tmdbGetTvDetail,
  tmdbSearch,
  toTmdbPosterUrl,
} from './tmdb';

export interface MediaCast {
  name: string;
  avatar: string;
  role: string;
}

export interface MediaComment {
  id: string;
  author: string;
  avatar: string;
  stars: number;
  date: string;
  content: string;
  usefulCount: number;
}

export interface MediaRecommend {
  id: string;
  title: string;
  poster: string;
  year: string;
  rate: string;
}

export interface MediaInfo {
  source: 'douban' | 'tmdb' | 'none';
  doubanId: number;
  tmdbId: number;
  tmdbType: 'movie' | 'tv';
  title: string;
  originalTitle: string;
  year: string;
  poster: string;
  posterProxy: string;
  rating: number | null;
  ratingCount: number;
  genres: string[];
  countries: string[];
  durations: string[];
  directors: MediaCast[];
  casts: MediaCast[];
  tags: string[];
  summary: string;
  recommends: MediaRecommend[];
  comments: MediaComment[];
  commentsTotal: number;
}

interface DoubanSubjectRaw {
  id?: string;
  title?: string;
  original_title?: string;
  year?: string;
  rating?: { average?: number; value?: number } | null;
  ratings_count?: number;
  genres?: string[];
  countries?: string[];
  durations?: string[];
  summary?: string;
  images?: { small?: string; medium?: string; large?: string };
  directors?: Array<{
    name?: string;
    avatars?: { medium?: string; small?: string };
    roles?: string[];
  }>;
  casts?: Array<{
    name?: string;
    avatars?: { medium?: string; small?: string };
    roles?: string[];
  }>;
  recommendations?: Array<{
    id?: string;
    title?: string;
    images?: { small?: string; medium?: string; large?: string };
    alt?: string;
  }>;
  hotComments?: Array<{
    id?: string;
    created_at?: string;
    content?: string;
    useful_count?: number;
    rating?: { value?: number } | null;
    author?: { name?: string; avatar?: string };
  }>;
}

interface DoubanCommentsRaw {
  comments?: DoubanSubjectRaw['hotComments'];
  total?: number;
}

interface DoubanSearchRaw {
  subjects?: Array<{ id?: string; title?: string; year?: string }>;
}

export function normalizeMediaTitle(value: unknown): string {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·:：\-_—,.，。!！?？'"“”‘’()（）[\]【】]/g, '');
}

export function extractMediaYear(value: unknown): string {
  const match = String(value || '').match(/\d{4}/);
  return match ? match[0] : '';
}

export function isMediaTitleMatch(sourceTitle: string, targetTitle: string): boolean {
  if (!sourceTitle || !targetTitle) return false;
  if (sourceTitle === targetTitle) return true;
  if (sourceTitle.includes(targetTitle) || targetTitle.includes(sourceTitle)) {
    return Math.min(sourceTitle.length, targetTitle.length) >= 2;
  }
  return false;
}

function toProxyPoster(url: string): string {
  const poster = (url || '').replace(/^http:\/\//i, 'https://');
  if (!poster) return '';
  if (poster.startsWith('/')) return poster;
  if (poster.includes('doubanio.com') || poster.includes('douban.com')) {
    return `/api/image-proxy?url=${encodeURIComponent(poster)}`;
  }
  return poster;
}

function pickImage(images?: { small?: string; medium?: string; large?: string }): string {
  return images?.large || images?.medium || images?.small || '';
}

async function callDoubanProxy(
  path: string,
  extra?: Record<string, string>,
): Promise<unknown> {
  const params = new URLSearchParams({ path });
  if (extra) {
    Object.entries(extra).forEach(([key, value]) => params.set(key, value));
  }
  const url = new URL(
    `/api/douban/proxy?${params.toString()}`,
    'http://internal.local',
  );
  const request = new Request(url.toString()) as unknown as NextRequest;
  const response = await doubanProxyGet(request);
  if (!response.ok) {
    throw new Error(`豆瓣代理请求失败: ${response.status}`);
  }
  return await response.json();
}

function mapComment(raw: NonNullable<DoubanSubjectRaw['hotComments']>[number]): MediaComment {
  return {
    id: String(raw.id || ''),
    author: raw.author?.name || '豆瓣用户',
    avatar: raw.author?.avatar || '',
    stars: Math.max(0, Math.min(5, Number(raw.rating?.value || 0))),
    date: raw.created_at || '',
    content: raw.content || '',
    usefulCount: Math.max(0, Number(raw.useful_count || 0)),
  };
}

type DoubanSuggestItem = {
  title?: string;
  sub_title?: string;
  year?: string;
  id?: string;
  type?: string;
};

/** 豆瓣 subject_suggest（网页搜索建议接口，无需 apikey，可返回电影/剧集/综艺的 subject id）。 */
async function fetchDoubanSuggest(
  query: string,
): Promise<DoubanSuggestItem[]> {
  try {
    const res = await fetch(
      `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(query)}`,
      {
        headers: {
          Accept: 'application/json, text/plain, */*',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
          Referer: 'https://movie.douban.com/',
        },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) return [];
    const json = (await res.json()) as unknown;
    return Array.isArray(json) ? (json as DoubanSuggestItem[]) : [];
  } catch {
    return [];
  }
}

function pickSuggestId(
  items: DoubanSuggestItem[],
  normalizedTitle: string,
  normalizedYear: string,
): number {
  const scored = items
    .map((item) => {
      const itemTitle = normalizeMediaTitle(item.title || '');
      const itemYear = extractMediaYear(item.year || '');
      const id = parseInt(String(item.id || '0'), 10);
      if (!Number.isFinite(id) || id <= 0) return { id: 0, score: -1 };
      let score = 0;
      if (itemTitle === normalizedTitle) score += 100;
      else if (isMediaTitleMatch(itemTitle, normalizedTitle)) score += 60;
      else return { id: 0, score: -1 };
      if (normalizedYear && itemYear) {
        score += itemYear === normalizedYear ? 40 : -30;
      }
      if (item.type !== 'movie' && item.type !== 'tv') score -= 20;
      return { id, score };
    })
    .filter((x) => x.id > 0)
    .sort((a, b) => b.score - a.score);
  return scored.length > 0 ? scored[0].id : 0;
}

type RexxarSubjectItem = {
  target?: {
    id?: string;
    title?: string;
    year?: string;
  };
  target_type?: string;
};

/** 豆瓣移动端 rexxar 搜索（无需 apikey，容器/服务器环境可稳定访问），返回影视 subject 列表。 */
async function fetchRexxarSubjects(
  query: string,
  type: 'movie' | 'tv',
): Promise<RexxarSubjectItem[]> {
  try {
    const res = await fetch(
      `https://m.douban.com/rexxar/api/v2/search/subjects?q=${encodeURIComponent(query)}&type=${type}`,
      {
        headers: {
          Accept: 'application/json, text/plain, */*',
          'User-Agent':
            'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
          Referer: 'https://m.douban.com/',
        },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) return [];
    const json = (await res.json()) as {
      subjects?: { items?: RexxarSubjectItem[] };
    };
    const items = json?.subjects?.items;
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

function pickRexxarId(
  items: RexxarSubjectItem[],
  normalizedTitle: string,
  normalizedYear: string,
): number {
  const scored = items
    .map((item) => {
      const t = item.target || {};
      if (item.target_type && item.target_type !== 'movie' && item.target_type !== 'tv') {
        return { id: 0, score: -1 };
      }
      const itemTitle = normalizeMediaTitle(t.title || '');
      const itemYear = extractMediaYear(t.year || '');
      const id = parseInt(String(t.id || '0'), 10);
      if (!Number.isFinite(id) || id <= 0) return { id: 0, score: -1 };
      let score = 0;
      if (itemTitle === normalizedTitle) score += 100;
      else if (isMediaTitleMatch(itemTitle, normalizedTitle)) score += 60;
      else return { id: 0, score: -1 };
      if (normalizedYear && itemYear) {
        score += itemYear === normalizedYear ? 40 : -30;
      } else if (!normalizedYear && itemYear) {
        // 未提供年份时，优先已上映/已播出的条目，避免匹配到同名未上映项目
        const y = parseInt(itemYear, 10);
        score += Number.isFinite(y) && y <= new Date().getFullYear() + 1 ? 8 : 0;
      }
      return { id, score };
    })
    .filter((x) => x.id > 0)
    .sort((a, b) => b.score - a.score);
  return scored.length > 0 ? scored[0].id : 0;
}

async function resolveDoubanId(
  title: string,
  year: string,
): Promise<number> {
  const normalizedTitle = normalizeMediaTitle(title);
  if (!normalizedTitle) return 0;
  const normalizedYear = extractMediaYear(year);
  const cacheKey = `douban:search:v2:${normalizedTitle}:${normalizedYear}`;
  try {
    const { value } = await withMediaCache<number>(
      cacheKey,
      24 * 3600,
      async () => {
        // 1) 豆瓣移动端 rexxar 搜索（容器环境实测可用，电影+剧集一起评分）
        const [movieItems, tvItems] = await Promise.all([
          fetchRexxarSubjects(title.trim(), 'movie'),
          fetchRexxarSubjects(title.trim(), 'tv'),
        ]);
        const rexxarId = pickRexxarId(
          movieItems.concat(tvItems),
          normalizedTitle,
          normalizedYear,
        );
        if (rexxarId > 0) return rexxarId;
        // 2) 旧版 v2/search API（部分环境可用）
        try {
          const data = (await callDoubanProxy('movie/search', {
            q: title.trim(),
            count: '5',
          })) as DoubanSearchRaw;
          const subjects = Array.isArray(data?.subjects) ? data.subjects : [];
          const matched =
            subjects.find((subject) => {
              const subjectTitle = normalizeMediaTitle(subject.title);
              const subjectYear = extractMediaYear(subject.year);
              return (
                isMediaTitleMatch(subjectTitle, normalizedTitle) &&
                (!normalizedYear ||
                  !subjectYear ||
                  subjectYear === normalizedYear)
              );
            }) || subjects[0];
          const id = parseInt(String(matched?.id || '0'), 10);
          if (Number.isFinite(id) && id > 0) return id;
        } catch {
          // v2/search 返回 400/code 999 时降级到 subject_suggest
        }
        // 3) 网页搜索建议接口兜底
        const items = await fetchDoubanSuggest(title.trim());
        return pickSuggestId(items, normalizedTitle, normalizedYear);
      },
    );
    return value;
  } catch {
    return 0;
  }
}

async function loadDoubanSubject(
  doubanId: number,
  includeComments: boolean,
): Promise<{
  subject: DoubanSubjectRaw | null;
  comments: MediaComment[];
  commentsTotal: number;
  cached: boolean;
}> {
  const cfg = mediaCacheConfig();
  const subjectKey = `douban:subject:v2:${doubanId}`;
  let subject: DoubanSubjectRaw | null = null;
  let subjectCached = false;
  try {
    const { value, cached } = await withMediaCache<DoubanSubjectRaw>(
      subjectKey,
      cfg.mediaInfoTtlSeconds,
      async () =>
        (await callDoubanProxy(`movie/subject/${doubanId}`)) as DoubanSubjectRaw,
    );
    subject = value;
    subjectCached = cached;
  } catch {
    subject = null;
  }

  let comments: MediaComment[] = [];
  let commentsTotal = 0;
  let commentsCached = false;
  const fallbackComments = (subject?.hotComments || []).map(mapComment);

  if (includeComments && subject) {
    try {
      const { value, cached } = await withMediaCache<DoubanCommentsRaw>(
        `douban:comments:v2:${doubanId}`,
        cfg.mediaInfoTtlSeconds,
        async () =>
          (await callDoubanProxy(
            `movie/subject/${doubanId}/comments`,
          )) as DoubanCommentsRaw,
      );
      const list = Array.isArray(value?.comments) ? value.comments : [];
      comments = list.map(mapComment);
      commentsTotal = Math.max(comments.length, Number(value?.total || 0));
      commentsCached = cached;
    } catch {
      comments = [];
    }
  }

  if (comments.length === 0 && fallbackComments.length > 0) {
    comments = fallbackComments;
    commentsTotal = fallbackComments.length;
  }

  return {
    subject,
    comments,
    commentsTotal,
    cached: subjectCached && (commentsCached || comments.length === 0),
  };
}

function buildFromDouban(
  doubanId: number,
  subject: DoubanSubjectRaw,
  comments: MediaComment[],
  commentsTotal: number,
  includeRecommends: boolean,
): MediaInfo {
  const poster = pickImage(subject.images);
  const ratingRaw = subject.rating?.average ?? subject.rating?.value;
  const rating =
    typeof ratingRaw === 'number' && Number.isFinite(ratingRaw) && ratingRaw > 0
      ? Number(ratingRaw.toFixed(1))
      : null;

  const directors: MediaCast[] = (subject.directors || [])
    .filter((person) => person?.name)
    .map((person) => ({
      name: person.name || '',
      avatar: person.avatars?.medium || person.avatars?.small || '',
      role: '导演',
    }));
  const casts: MediaCast[] = (subject.casts || [])
    .filter((person) => person?.name)
    .map((person) => ({
      name: person.name || '',
      avatar: person.avatars?.medium || person.avatars?.small || '',
      role: (person.roles || []).join('/') || '演员',
    }));

  const recommends: MediaRecommend[] = includeRecommends
    ? (subject.recommendations || [])
        .filter((item) => item?.id && item?.title)
        .slice(0, 12)
        .map((item) => ({
          id: String(item.id),
          title: item.title || '',
          poster: toProxyPoster(pickImage(item.images)),
          year: extractMediaYear(item.alt),
          rate: '',
        }))
    : [];

  return {
    source: 'douban',
    doubanId,
    tmdbId: 0,
    tmdbType: 'movie',
    title: subject.title || '',
    originalTitle: subject.original_title || '',
    year: subject.year || extractMediaYear(subject.title),
    poster,
    posterProxy: toProxyPoster(poster),
    rating,
    ratingCount: Math.max(0, Number(subject.ratings_count || 0)),
    genres: subject.genres || [],
    countries: subject.countries || [],
    durations: subject.durations || [],
    directors,
    casts,
    tags: [
      subject.year || '',
      ...(subject.genres || []),
      ...(subject.countries || []),
      ...(subject.durations || []),
    ].filter(Boolean),
    summary: subject.summary || '',
    recommends,
    comments,
    commentsTotal,
  };
}

async function loadTmdbInfo(
  title: string,
  year: string,
  preferredTmdbId: number,
): Promise<MediaInfo | null> {
  if (!title && !preferredTmdbId) return null;
  if (!(await isTmdbEnabled())) return null;

  const cacheKey = `tmdb:info:v1:${preferredTmdbId}:${normalizeMediaTitle(title)}:${extractMediaYear(year)}`;
  const { value } = await withMediaCache<MediaInfo | null>(
    cacheKey,
    mediaCacheConfig().mediaInfoTtlSeconds,
    async () => {
      try {
        let tmdbId = preferredTmdbId;
        let mediaType: 'movie' | 'tv' = 'movie';
        if (!tmdbId) {
          const search = await tmdbSearch('multi', title.trim());
          const normalizedTitle = normalizeMediaTitle(title);
          const normalizedYear = extractMediaYear(year);
          const matched = (search.results || [])
            .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
            .find((r) => {
              const name = normalizeMediaTitle(r.title || r.name);
              const date = r.release_date || r.first_air_date || '';
              return (
                isMediaTitleMatch(name, normalizedTitle) &&
                (!normalizedYear || !date || date.startsWith(normalizedYear))
              );
            });
          if (!matched) return null;
          tmdbId = matched.id;
          mediaType = matched.media_type === 'tv' ? 'tv' : 'movie';
        }

        const credits = await tmdbGetCredits(mediaType, tmdbId).catch(() => null);
        let titleText = title;
        let originalTitle = '';
        let yearText = extractMediaYear(year);
        let rating: number | null = null;
        let poster = '';
        let summary = '';
        let genres: string[] = [];
        let countries: string[] = [];
        let durations: string[] = [];

        if (mediaType === 'tv') {
          const detail = await tmdbGetTvDetail(tmdbId);
          titleText = detail.name || titleText;
          originalTitle = detail.original_name || '';
          yearText = (detail.first_air_date || '').slice(0, 4) || yearText;
          rating = detail.vote_average ? Number(detail.vote_average.toFixed(1)) : null;
          poster = toTmdbPosterUrl(detail.poster_path);
          summary = detail.overview || '';
          genres = (detail.genres || []).map((g) => g.name);
          countries =
            (detail.production_countries || []).map((c) => c.name).length > 0
              ? (detail.production_countries || []).map((c) => c.name)
              : detail.origin_country || [];
          durations = (detail.episode_run_time || []).map((m) => `${m}分钟`);
        } else {
          const detail = await tmdbGetMovieDetail(tmdbId);
          titleText = detail.title || titleText;
          originalTitle = detail.original_title || '';
          yearText = (detail.release_date || '').slice(0, 4) || yearText;
          rating = detail.vote_average ? Number(detail.vote_average.toFixed(1)) : null;
          poster = toTmdbPosterUrl(detail.poster_path);
          summary = detail.overview || '';
          genres = (detail.genres || []).map((g) => g.name);
          countries = (detail.production_countries || []).map((c) => c.name);
          durations = detail.runtime ? [`${detail.runtime}分钟`] : [];
        }

        const directors: MediaCast[] = [];
        const casts: MediaCast[] = [];
        if (credits) {
          (credits.crew || [])
            .filter((person) => person.job === 'Director')
            .slice(0, 4)
            .forEach((person) =>
              directors.push({
                name: person.name,
                avatar: toTmdbPosterUrl(person.profile_path, 'w185'),
                role: '导演',
              }),
            );
          (credits.cast || []).slice(0, 12).forEach((person) =>
            casts.push({
              name: person.name,
              avatar: toTmdbPosterUrl(person.profile_path, 'w185'),
              role: person.character || '演员',
            }),
          );
        }

        return {
          source: 'tmdb',
          doubanId: 0,
          tmdbId,
          tmdbType: mediaType,
          title: titleText,
          originalTitle,
          year: yearText,
          poster,
          posterProxy: poster,
          rating,
          ratingCount: 0,
          genres,
          countries,
          durations,
          directors,
          casts,
          tags: [yearText, ...genres, ...countries, ...durations].filter(Boolean),
          summary,
          recommends: [],
          comments: [],
          commentsTotal: 0,
        } as MediaInfo;
      } catch {
        return null;
      }
    },
  );
  return value;
}

export async function loadMediaInfo(
  options: {
    title?: string;
    year?: string;
    doubanId?: number;
    tmdbId?: number;
    includeComments?: boolean;
    includeRecommends?: boolean;
  },
): Promise<{ info: MediaInfo; cached: boolean }> {
  const title = (options.title || '').trim();
  const year = (options.year || '').trim();
  const includeComments = options.includeComments !== false;
  const includeRecommends = options.includeRecommends !== false;

  let doubanId = Number(options.doubanId || 0);
  if (!Number.isFinite(doubanId) || doubanId < 0) doubanId = 0;
  if (!doubanId && title) {
    doubanId = await resolveDoubanId(title, year);
  }

  if (doubanId > 0) {
    const { subject, comments, commentsTotal, cached } =
      await loadDoubanSubject(doubanId, includeComments);
    if (subject && subject.title) {
      return {
        info: buildFromDouban(
          doubanId,
          subject,
          comments,
          commentsTotal,
          includeRecommends,
        ),
        cached,
      };
    }
  }

  const tmdb = await loadTmdbInfo(title, year, Number(options.tmdbId || 0)).catch(
    () => null,
  );
  if (tmdb) {
    return { info: tmdb, cached: false };
  }

  return {
    info: {
      source: 'none',
      doubanId,
      tmdbId: Number(options.tmdbId || 0),
      tmdbType: 'movie',
      title,
      originalTitle: '',
      year: extractMediaYear(year),
      poster: '',
      posterProxy: '',
      rating: null,
      ratingCount: 0,
      genres: [],
      countries: [],
      durations: [],
      directors: [],
      casts: [],
      tags: [],
      summary: '',
      recommends: [],
      comments: [],
      commentsTotal: 0,
    },
    cached: false,
  };
}
