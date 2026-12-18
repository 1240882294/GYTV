/**
 * 服务端首页聚合数据（与 Web 端首页一致的数据来源）
 *
 * - 热门电影：豆瓣 rexxar `subject/recent_hot/movie?category=热门&type=全部`
 * - 热门剧集：豆瓣 rexxar `subject/recent_hot/tv?category=tv&type=tv`
 * - 热门综艺：豆瓣 rexxar `subject/recent_hot/tv?category=show&type=show`
 * - 新番放送：Bangumi 每日放送日历 `https://api.bgm.tv/calendar`（取当天）
 *
 * 供原生手机端 / TV 端 `/api/home` 使用，结果会写入 media-cache。
 */
import {
  fetchDoubanJson,
  resolveServerDoubanProxyConfig,
} from './douban-proxy';
import { getMediaCache, mediaCacheConfig,setMediaCache } from './media-cache';

export interface HomeItem {
  id: string;
  title: string;
  poster: string;
  posterProxy: string;
  rate: string;
  year: string;
}

export interface HomePayload {
  hotMovies: HomeItem[];
  hotTvShows: HomeItem[];
  hotVarietyShows: HomeItem[];
  bangumiToday: HomeItem[];
  bangumiWeekday: string;
  updatedAt: number;
}

interface DoubanCategoryApiResponse {
  total: number;
  items: Array<{
    id: string;
    title: string;
    card_subtitle: string;
    pic: {
      large: string;
      normal: string;
    };
    rating: {
      value: number;
    };
  }>;
}

interface BangumiCalendarItem {
  id: number;
  name: string;
  name_cn: string;
  rating?: { score?: number };
  air_date?: string;
  images?: {
    large?: string;
    common?: string;
    medium?: string;
    small?: string;
    grid?: string;
  };
}

interface BangumiCalendarDay {
  weekday: { en: string };
  items: BangumiCalendarItem[];
}

function buildPosterProxy(poster: string): string {
  if (!poster) {
    return '';
  }
  if (poster.startsWith('/')) {
    return poster;
  }
  return `/api/image-proxy?url=${encodeURIComponent(poster)}`;
}

export function toHomeItem(input: {
  id: string | number;
  title: string;
  poster: string;
  rate?: string | number;
  year?: string;
}): HomeItem {
  const poster = (input.poster || '').replace(/^http:\/\//i, 'https://');
  const rateRaw = input.rate;
  let rate = '';
  if (typeof rateRaw === 'number' && Number.isFinite(rateRaw) && rateRaw > 0) {
    rate = rateRaw.toFixed(1);
  } else if (typeof rateRaw === 'string') {
    rate = rateRaw;
  }
  return {
    id: String(input.id),
    title: input.title || '',
    poster,
    posterProxy: buildPosterProxy(poster),
    rate,
    year: input.year || '',
  };
}

function normalizeYearFromSubtitle(subtitle: string): string {
  return subtitle?.match(/(\d{4})/)?.[1] || '';
}

async function fetchHotCategory(
  request: Request,
  kind: 'movie' | 'tv',
  category: string,
  type: string,
  limit: number,
): Promise<HomeItem[]> {
  const params = new URLSearchParams({
    start: '0',
    limit: String(limit),
    category,
    type,
  });
  const target = `https://m.douban.com/rexxar/api/v2/subject/recent_hot/${kind}?${params.toString()}`;
  const proxyConfig = await resolveServerDoubanProxyConfig(request);
  const result = await fetchDoubanJson<DoubanCategoryApiResponse>(
    target,
    proxyConfig,
  );
  const items = Array.isArray(result.data?.items) ? result.data.items : [];
  return items
    .map((item) =>
      toHomeItem({
        id: item.id,
        title: item.title,
        poster: item.pic?.normal || item.pic?.large || '',
        rate: item.rating?.value,
        year: normalizeYearFromSubtitle(item.card_subtitle || ''),
      }),
    )
    .filter((item) => item.id && item.title);
}

function currentWeekdayEn(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      timeZone: 'Asia/Shanghai',
    }).format(new Date());
    return parts;
  } catch {
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return days[new Date().getDay()];
  }
}

export function pickTodayBangumi(
  calendar: BangumiCalendarDay[],
  weekdayEn: string,
  limit: number,
): HomeItem[] {
  const day = (calendar || []).find(
    (entry) => entry?.weekday?.en === weekdayEn,
  );
  const items = Array.isArray(day?.items) ? day?.items || [] : [];
  return items
    .filter((anime) => anime && anime.id)
    .slice(0, limit)
    .map((anime) =>
      toHomeItem({
        id: anime.id,
        title: anime.name_cn || anime.name || '',
        poster:
          anime.images?.large ||
          anime.images?.common ||
          anime.images?.medium ||
          anime.images?.small ||
          anime.images?.grid ||
          '',
        rate: anime.rating?.score,
        year: anime.air_date?.split('-')?.[0] || '',
      }),
    )
    .filter((item) => item.title);
}

async function fetchBangumiCalendar(): Promise<BangumiCalendarDay[]> {
  try {
    const response = await fetch('https://api.bgm.tv/calendar', {
      headers: {
        'User-Agent': 'GYTV/2.3 (https://github.com/1240882294/GYTV)',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      return [];
    }
    const data = await response.json().catch(() => null);
    return Array.isArray(data) ? (data as BangumiCalendarDay[]) : [];
  } catch {
    return [];
  }
}

/**
 * 加载首页聚合数据（带缓存）。
 * 任一分类失败时保留缓存中的旧值或空数组，不影响其它分类。
 */
export async function loadHomePayload(
  request: Request,
  options: { limit?: number; forceRefresh?: boolean } = {},
): Promise<{ payload: HomePayload; cached: boolean; cacheAgeSeconds: number }> {
  const limit = Math.min(50, Math.max(1, options.limit || 24));
  const cfg = mediaCacheConfig();
  const weekday = currentWeekdayEn();
  const cacheKey = `home:v1:${limit}:${weekday}`;

  if (!options.forceRefresh) {
    const hit = getMediaCache<HomePayload>(cacheKey);
    if (hit) {
      return {
        payload: hit,
        cached: true,
        cacheAgeSeconds: Math.max(0, Math.floor((Date.now() - hit.updatedAt) / 1000)),
      };
    }
  }

  const [moviesResult, tvResult, varietyResult, calendarResult] =
    await Promise.allSettled([
      fetchHotCategory(request, 'movie', '热门', '全部', limit),
      fetchHotCategory(request, 'tv', 'tv', 'tv', limit),
      fetchHotCategory(request, 'tv', 'show', 'show', limit),
      fetchBangumiCalendar(),
    ]);

  const previous = getMediaCache<HomePayload>(cacheKey);
  const pick = (
    result: PromiseSettledResult<HomeItem[]>,
    fallback: HomeItem[] | undefined,
  ): HomeItem[] => {
    if (result.status === 'fulfilled' && result.value.length > 0) {
      return result.value;
    }
    return fallback || [];
  };

  const todayBangumi =
    calendarResult.status === 'fulfilled'
      ? pickTodayBangumi(calendarResult.value, weekday, limit)
      : [];

  const payload: HomePayload = {
    hotMovies: pick(moviesResult, previous?.hotMovies),
    hotTvShows: pick(tvResult, previous?.hotTvShows),
    hotVarietyShows: pick(varietyResult, previous?.hotVarietyShows),
    bangumiToday:
      todayBangumi.length > 0
        ? todayBangumi
        : previous?.bangumiToday || [],
    bangumiWeekday: weekday,
    updatedAt: Date.now(),
  };

  // 三类热门全都为空时不写缓存，避免把上游故障结果缓存 5 分钟
  const hasAnyData =
    payload.hotMovies.length +
      payload.hotTvShows.length +
      payload.hotVarietyShows.length +
      payload.bangumiToday.length >
    0;
  if (hasAnyData) {
    setMediaCache(cacheKey, payload, cfg.homeTtlSeconds);
  }

  return { payload, cached: false, cacheAgeSeconds: 0 };
}
