/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-var-requires */

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

jest.mock('@/lib/douban-proxy', () => ({
  fetchDoubanJson: jest.fn(async (url) => {
    const kind = String(url).includes('recent_hot/movie') ? 'movie' : 'tv';
    return {
      data: {
        items: [
          {
            id: kind === 'movie' ? 'm1' : 't1',
            title: kind === 'movie' ? '热门电影A' : '热门剧集A',
            card_subtitle: '2025 / 演员',
            pic: { large: 'https://img.example.com/large.jpg', normal: 'https://img.example.com/normal.jpg' },
            rating: { value: 8.5 },
          },
        ],
      },
    };
  }),
  resolveServerDoubanProxyConfig: jest.fn(async () => ({ mode: 'direct' })),
}));

jest.mock('@/lib/shared-poster', () => ({
  prewarmSharedPosters: jest.fn(),
}));

const douban = require('@/lib/douban-proxy');
const sharedPoster = require('@/lib/shared-poster');
const { deleteMediaCache } = require('@/lib/media-cache');
const homeData = require('@/lib/home-data');

function currentWeekdayEn() {
  const parts = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    timeZone: 'Asia/Shanghai',
  }).format(new Date());
  return parts;
}

describe('home-data disk snapshot', () => {
  let tmpDir;
  const originalFetch = global.fetch;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gytv-home-data-'));
    process.env.HOME_DATA_STORE_DIR = tmpDir;
    process.env.HOME_CACHE_SECONDS = '300';
    douban.fetchDoubanJson.mockClear();
    sharedPoster.prewarmSharedPosters.mockClear();
    global.fetch = jest.fn(async () =>
      new Response(
        JSON.stringify([
          {
            weekday: { en: currentWeekdayEn() },
            items: [
              {
                id: 77,
                name_cn: '新番A',
                name: 'AnimeA',
                air_date: '2025-01-01',
                images: { large: 'https://img.example.com/bangumi.jpg' },
                rating: { score: 7.9 },
              },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    deleteMediaCache(`home:v2:all:20:${currentWeekdayEn()}`);
  });

  afterEach(async () => {
    global.fetch = originalFetch;
    delete process.env.HOME_DATA_STORE_DIR;
    delete process.env.HOME_CACHE_SECONDS;
    deleteMediaCache(`home:v2:all:20:${currentWeekdayEn()}`);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test('persists payload snapshot and serves it after memory loss without refetch', async () => {
    const request = new Request('http://localhost/api/home?limit=20');
    const first = await homeData.loadHomePayload(request, { limit: 20 });
    expect(first.cached).toBe(false);
    expect(first.payload.hotMovies.length).toBe(1);
    expect(first.payload.hotTvShows.length).toBe(1);
    expect(first.payload.bangumiToday.length).toBe(1);
    expect(douban.fetchDoubanJson).toHaveBeenCalledTimes(3);
    expect(sharedPoster.prewarmSharedPosters).toHaveBeenCalled();

    const files = await fs.readdir(tmpDir);
    expect(files.some((n) => n === 'home-v2-all-20.json')).toBe(true);

    // 模拟服务重启：清空内存缓存后从磁盘快照读取
    deleteMediaCache(`home:v2:all:20:${currentWeekdayEn()}`);
    const callsBefore = douban.fetchDoubanJson.mock.calls.length;
    const second = await homeData.loadHomePayload(request, { limit: 20 });
    expect(second.cached).toBe(true);
    expect(second.payload.hotMovies[0].title).toBe('热门电影A');
    expect(second.payload.bangumiToday[0].title).toBe('新番A');
    expect(douban.fetchDoubanJson.mock.calls.length).toBe(callsBefore);
  });

  test('region=cn keeps only mainland China movies/tv shows and pages to fill limit', async () => {
    const pages = {
      movie: {
        0: [
          { id: 'm1', title: '中国大陆电影A', card_subtitle: '2026 / 中国大陆 / 剧情', pic: {}, rating: { value: 8.1 } },
          { id: 'm2', title: '美国电影', card_subtitle: '2026 / 美国 / 动作', pic: {}, rating: { value: 8.2 } },
          { id: 'm3', title: '韩国电影', card_subtitle: '2026 / 韩国 / 剧情', pic: {}, rating: { value: 8.3 } },
        ],
        50: [
          { id: 'm4', title: '中国大陆电影B', card_subtitle: '2026 / 中国大陆 / 喜剧', pic: {}, rating: { value: 8.4 } },
          { id: 'm5', title: '美国 英国电影', card_subtitle: '2026 / 美国 英国 / 科幻', pic: {}, rating: { value: 8.5 } },
        ],
        100: [],
      },
      tv: {
        0: [
          { id: 't1', title: '中国大陆剧A', card_subtitle: '2026 / 中国大陆 / 剧情', pic: {}, rating: { value: 7.1 } },
          { id: 't2', title: '韩剧', card_subtitle: '2026 / 韩国 / 爱情', pic: {}, rating: { value: 7.2 } },
          { id: 't3', title: '美剧', card_subtitle: '2026 / 美国 / 悬疑', pic: {}, rating: { value: 7.3 } },
        ],
        50: [],
        100: [],
      },
    };
    douban.fetchDoubanJson.mockImplementation(async (url) => {
      const parsed = new URL(String(url));
      const kind = parsed.pathname.includes('recent_hot/movie') ? 'movie' : 'tv';
      const start = parsed.searchParams.get('start') || '0';
      const items = pages[kind][start] || [];
      return {
        data: { total: kind === 'movie' ? 120 : 80, items },
      };
    });

    const request = new Request('http://localhost/api/home?limit=3&region=cn');
    deleteMediaCache(`home:v2:cn:3:${currentWeekdayEn()}`);
    const result = await homeData.loadHomePayload(request, { limit: 3, region: 'cn' });
    deleteMediaCache(`home:v2:cn:3:${currentWeekdayEn()}`);

    expect(result.payload.hotMovies.map((m) => m.title)).toEqual([
      '中国大陆电影A',
      '中国大陆电影B',
    ]);
    expect(result.payload.hotTvShows.map((t) => t.title)).toEqual(['中国大陆剧A']);
    // 热门综艺不参与地区过滤（mock 中 tv 接口按 3 条返回）
    expect(result.payload.hotVarietyShows.length).toBe(3);
    // 不传 region 时仍返回完整榜单
    const all = await homeData.loadHomePayload(new Request('http://localhost/api/home?limit=5'), { limit: 5 });
    expect(all.payload.hotMovies.map((m) => m.title)).toContain('韩国电影');
    deleteMediaCache(`home:v2:all:5:${currentWeekdayEn()}`);
  });

  test('collectHomePosterUrls returns unique category poster urls', () => {
    const urls = homeData.collectHomePosterUrls({
      hotMovies: [{ poster: 'https://img.example.com/m.jpg' }],
      hotTvShows: [{ poster: 'https://img.example.com/t.jpg' }],
      hotVarietyShows: [{ poster: 'https://img.example.com/v.jpg' }],
      bangumiToday: [{ poster: 'https://img.example.com/b.jpg' }],
      bangumiWeekday: 'Sun',
      updatedAt: Date.now(),
    });
    expect(urls).toEqual([
      'https://img.example.com/m.jpg',
      'https://img.example.com/t.jpg',
      'https://img.example.com/v.jpg',
      'https://img.example.com/b.jpg',
    ]);
  });
});
