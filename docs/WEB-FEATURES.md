# GYTV Web 端功能摸查与原生端支持说明（v2.3.1）

本文档对应需求：**摸查 Web 端「最近观看 / 热门电影 / 热门剧集 / 新番 / 综艺、播放界面集数拉取、切换源、节目信息介绍（含评论）、播放缓冲」的实现方式，并由手机端与 TV 端原生支持**，同时说明服务端新增的聚合接口与缓存。

> 行号基于服务端仓库 `1240882294/GYTV` v2.3.1（提交记录见 `CHANGELOG` 与 `src/lib/changelog.ts`）。

---

## 1. 首页：继续观看、热门电影、热门剧集、新番放送、热门综艺

### Web 实现

| 模块 | 实现位置 | 说明 |
| --- | --- | --- |
| 继续观看（最近观看） | `src/components/ContinueWatching.tsx` | `getAllPlayRecords()` 读取观看记录（本地缓存 / `/api/playrecords`），过滤 `private:progress:` 等非播放键，按 `save_time` 倒序取前 24 条；卡片封面 `record.cover`、当前集 `record.index`，点击进入 `/play?source=&id=&title=&year=&episode=&time=` 续播 |
| 首页数据加载 | `src/contexts/GlobalCacheContext.tsx` `fetchHomeDataFromAPI()` | `Promise.allSettled` 并行：`getDoubanCategories({kind:'movie',category:'热门',type:'全部'})`、`getDoubanCategories({kind:'tv',category:'tv',type:'tv'})`、`getDoubanCategories({kind:'tv',category:'show',type:'show'})`、`GetBangumiCalendarData()`；内存 + localStorage 缓存 30 分钟，5 分钟内不重复请求（stale-while-revalidate） |
| 豆瓣热门接口 | `src/lib/douban.client.ts` → `GET /api/douban/categories` → `src/app/api/douban/categories/route.ts` | 服务端 `fetchDoubanJson` 抓 `https://m.douban.com/rexxar/api/v2/subject/recent_hot/{movie|tv}?start=&limit=&category=&type=`；映射 `{ id, title, poster: pic.normal || pic.large, rate: rating.value.toFixed(1), year: card_subtitle 中四位年份 }`；v2.3.1 起服务端 600 秒缓存 |
| 新番放送 | `src/lib/bangumi.client.ts` `GetBangumiCalendarData()` | `GET https://api.bgm.tv/calendar`，`src/app/page.tsx` 按当天星期（`weekday.en`）挑选当日番剧，`name_cn || name`、`images.large/common/medium`、`rating.score`、`air_date` 年份 |
| 页面渲染 | `src/app/page.tsx` | 每个分区取前 24 条，`VideoCard` 展示海报/评分，点击跳 `/play?...`；开场 `globalCache` 有缓存时立即渲染并后台刷新 |

### 原生端支持（v1.2.0）

- 服务端新增 **`GET /api/home?limit=24`**（见 `docs/API.md`）：与 Web 完全同源（豆瓣 `recent_hot` + Bangumi 日历），返回 `hotMovies / hotTvShows / hotVarietyShows / bangumiToday`，每项带 `posterProxy`（服务端 `/api/image-proxy` 地址，命中服务端图片缓存）。默认 300 秒内存缓存（`media-cache.ts`）。
- 继续观看：原生端继续使用 **`GET /api/playrecords`**（与首页 `/api/playrecords` 同一数据），展示云端最近观看并支持 15 秒防呆续播（`docs/PLAYBACK.md`）。
- 手机端 / TV 端首页结构：顶部为继续观看列表，下方为「热门电影」「热门剧集」「热门综艺」「新番放送」横向滚动海报卡片；海报经 `PosterCache`（TV）/ `PosterStore`（手机）落盘缓存，超过容量上限自动淘汰最久未使用的海报。

---

## 2. 进入播放界面：集数（剧集列表）如何拉取

### Web 实现

1. **入口**：`src/components/VideoCard.tsx` / 搜索结果点击进入 `/play?source=&id=&title=&year=&stitle=&stype=&prefer=`。
2. **初始化**（`src/app/play/page.tsx` `initAll()`，约 3038 行）：
   - 有 `source + id` 且不需要优选：直接使用搜索结果中匹配的条目，或 `GET /api/detail?source=&id=`；
   - 未指定源 / `prefer=true` 且开启优选：`GET /api/search?q=<searchTitle || title>` 聚合所有片源，按「标题归一化相等 + 年份匹配 + 类型（tv 多集 / movie 单集）」过滤后，调用 `preferBestSource()` 并发探测（最多 3 并发、4s 超时、4.5s 总截止）挑选首片可播且启动快的源。
3. **详情与剧集**：`GET /api/detail?source=&id=` → `src/lib/downstream.ts` `getDetailFromApi()`：
   - 请求 CMS `ac=videolist&ids=<id>`，解析 `vod_play_url`：`$$$` 分隔多个播放组，取集数最多的组；`#` 分隔分集；`$` 分隔「集名|播放地址」；
   - 返回 `{ title, year, poster, episodes[], episodes_titles[], source, source_name, desc, type_name, douban_id, tmdb_id, ... }`；
   - `rewriteEpisodesForAdFilter()`（`src/lib/episode-rewriter.ts`）会按去广告开关把每个 `episode` 地址改写为带签名的 `/api/proxy/m3u8-filter?url=...&sig=...`（或 `?adfilter=server` 强制代理）。
4. **切集**：`currentEpisodeIndex` 变化 → `useEffect` 调 `updateVideoUrl(detail, index)`（约 2194 行）→ `resolvePlaybackUrl(rawUrl)` → 命中缓存或用 `GET /api/playback/resolve?url=&source=` 取真实可播地址 → 更新 `videoUrl` 交给 ArtPlayer / hls.js。
5. **选集界面**：`src/components/EpisodeSelector.tsx` 以 `episodes + episodes_titles` 渲染剧集网格，并显示每个源的探测结果。

### 原生端支持（v1.2.0）

- 详情页（`DetailActivity`）调用 `GET /api/detail?source=&id=&adfilter=server` 获取 `episodes[]` / `episodes_titles[]`，展示「共 N 集」并支持选集播放（点击第 N 集携带 `episode_index=N` 进入播放页）。
- 播放页（`PlayerActivity`）内的 `RouteFinder` / `SourceRouter` 会再次调用 `/api/detail` 与 `/api/search` 聚合同名同年的全部源，逐个调用 `/api/playback/probe` 并发探测，按服务端同一套排序规则（证据等级 → 启动耗时 → 速率 → 延迟）选出最佳线路。

---

## 3. 切换源如何调用

### Web 实现

| 步骤 | 位置 | 说明 |
| --- | --- | --- |
| 换源面板 | `EpisodeSelector.tsx`（「选集 / 换源」Tab） | 展示 `availableSources`（首页 `initAll` 得到的同名同年全部源），显示「源检测：第 N 集 · M 个源」「最佳播放源 延迟 xxx ms · 速度 x.xx MB/s」，每个源显示清晰度、集数、延迟、速度；按证据等级 + `comparePlaybackMetrics` 排序（`src/lib/player/source-ranking.ts`） |
| 后台测速 | `play/page.tsx` `runSourceProbeQueue()` / `probePlaybackSource()` | 对每个源的当前集地址调用 **`GET /api/playback/probe?url=&source=&timeoutMs=`**（自动并发 3、手动 2），拿到 `quality / speedKBps / startupTimeMs / pingTime / playable / failureKind`；`status: ok + playable` 为最强证据，失败等级最低 |
| 点击换源 | `play/page.tsx` `handleSourceChange(newSource, newId, newTitle)`（约 3200 行） | 1）记录当前播放进度；2）从 `availableSources` 找到目标源 detail；3）尽量保持当前集索引（超出则回第 1 集）；4）`resumeTimeRef` 记录进度用于续播；5）更新 URL query `source/id/year`；6）替换 `detail/currentSource/currentId/cover`；`useEffect([detail, currentEpisodeIndex])` 再次 `updateVideoUrl` → `/api/playback/resolve` |
| 自动容错 | `autoSwitchToNextVerifiedSourceRef` / 起播超时 12s / 画面看门狗 6.5s | 播放失败（分片、解码、无画面）时自动切到下一个已验证源；`retryCurrentSourceDirectly` 解包代理地址尝试直连 |
| 换源后的记录 | v2.2.0 起服务端按 `content_key` 跨源覆盖 | Web 换源先删旧键再写新键；原生端用 15 秒防呆覆盖（见 `docs/PLAYBACK.md`） |

### 原生端支持（v1.2.0）

- 播放页「换源 / 选线路」弹窗列出 `RouteFinder` / `SourceRouter` 探测排序后的全部线路：`● 当前线路 / ○ 其它线路`，每项显示「源名 · 清晰度 · 速度 MB/s · 首片耗时 ms / 不可用」。
- 选择线路 → `startPlayback(chosen, lastPosSec, false)`：释放当前 `MediaPlayer`、**重置 15 秒防呆计时**、从当前进度续播；旧观看记录保留在服务端，新源画面出现并累计观看满 15 秒后才写入并覆盖旧记录。播放失败自动顺延下一个未尝试线路。

---

## 4. 节目信息介绍与评论

### Web 实现

| 模块 | 位置 | 说明 |
| --- | --- | --- |
| 豆瓣 ID 解析 | `play/page.tsx` `DoubanInfoSection`（约 6024 行） | 优先用详情返回的 `douban_id`；没有则由标题 + 年份调用 `GET /api/douban/proxy?path=movie/search&q=<title>&count=5`，按归一化标题匹配 + 年份匹配挑选，结果缓存 7 天 |
| 节目详情 | `GET /api/douban/proxy?path=movie/subject/{id}`（`src/app/api/douban/proxy/route.ts`，爬虫模式 `scrapeDoubanData`） | 返回 `title / original_title / year / rating{average} / ratings_count / genres / countries / durations / summary / images / directors / casts / recommendations / hotComments`；运行时缓存 30 分钟；图片统一改写为 `/api/image-proxy` 或加速域名 |
| 演职员与标签 | `src/components/MovieMetaInfo.tsx` | 标签 = 年份 + 类型 + 地区 + 时长；演职员横向滚动卡片：导演 + 演员（头像、姓名、角色）；简介主文案（豆瓣）+ 副文案（TMDB） |
| 相关推荐 | `src/components/MovieRecommends.tsx` | 使用详情的 `recommendations` |
| 精彩短评 | `GET /api/douban/proxy?path=movie/subject/{id}/comments` → `src/components/MovieReviews.tsx` | `{ comments[], total }`；每条含作者昵称、头像、星级（`rating.value` 1–5）、日期、正文（最多 6 条）、`useful_count` 有用数、总数标题「精彩短评 (20)」 |
| TMDB 兜底 | `src/lib/tmdb.ts` / `GET /api/tmdb` | 豆瓣不可用时用 TMDB 补全标题、年份、评分、类型、地区、时长、简介、演职员 |

### 原生端支持（v1.2.0）

- 服务端新增 **`GET /api/media/info?title=&year=&doubanId=&tmdbId=`**：复用豆瓣代理的抓取能力（`src/lib/media-info.ts` → 内部调用 `/api/douban/proxy` 的 `movie/subject/{id}` 与 `/movie/subject/{id}/comments`），再用 TMDB 兜底；结果写入 `media-cache`（默认 1800 秒）。返回字段见 `docs/API.md`：
  - 基本信息：`title / originalTitle / year / poster / posterProxy / rating / ratingCount / genres[] / countries[] / durations[] / tags[] / summary`
  - 演职员：`directors[] / casts[]`（`name, avatar, role`）
  - 短评：`comments[]`（`author, avatar, stars, date, content, usefulCount`）+ `commentsTotal`
  - 推荐：`recommends[]`
- 详情页（手机端与 TV 端）在原有剧集列表上方展示：海报、标题/年份/来源/集数、评分、标签、剧情简介、演职员列表、精彩短评卡片列表；播放页不重复请求（可复用详情页缓存）。

---

## 5. 播放缓冲（缓冲模式）

### Web 实现

- 设置页将缓冲模式写入 `localStorage.playerBufferMode`：`standard`（默认）/ `enhanced`（1.5 倍）/ `max`（3 倍）。
- `play/page.tsx` `getHlsBufferConfig()`（约 734 行）读取并传给 hls.js 配置（约 3980 行）：

| 模式 | `maxBufferLength` | `backBufferLength` | `maxBufferSize` |
| --- | --- | --- | --- |
| standard 默认 | 30s | 30s | 60 MB |
| enhanced 增强（1.5×） | 45s | 45s | 90 MB |
| max 强力（3×） | 90s | 60s | 180 MB |

- 另有播放体验保护：起播 12s 未出分片自动换源、6.5s 有进度无画面看门狗、`retryCurrentSourceDirectly` 直连重试、`preparePlaybackVideoElement()` 预处理。

### 原生端支持（v1.2.0）

- Android 系统 `MediaPlayer` 不暴露 hls.js 式缓冲窗口参数，原生端在「设置」中提供同样的三档缓冲模式（保存在 `gytv_tv_prefs` / `gytv_mobile_prefs`），并映射为等效策略：
  - **默认**：探测超时 6s，失败后 400ms 切换下一线路；
  - **增强**：放宽探测超时并延长失败等待（约 1.5 倍），换源/重连前多给当前源恢复时间，优先选择高吞吐线路；
  - **强力**：最大容忍等待（约 3 倍）与更宽松的缓冲恢复，适合不稳定网络。
- 服务端 `/api/proxy/m3u8-filter` 先做去广告与分片重写（`docs/PLAYBACK.md`），避免广告分片和无效分片拖慢起播；`/api/playback/probe` 在选源阶段给出首片速率/耗时，用于优先选用高吞吐线路。

---

## 6. 服务端与客户端缓存（v2.3.1）

| 层级 | 位置 | 策略 |
| --- | --- | --- |
| 服务端 JSON 缓存 | `src/lib/media-cache.ts`（`media` 实例） | TTL + LRU + 容量上限；默认 32 MB / 500 条（`MEDIA_CACHE_MAX_MB`、`MEDIA_CACHE_MAX_ENTRIES`）；用于 `/api/home`(300s)、`/api/media/info`(1800s)、`/api/douban/categories`(600s)、`/api/search/suggestions`(120s) |
| 服务端图片缓存 | `src/lib/media-cache.ts`（`image` 实例）+ `src/app/api/image-proxy/route.ts` | 真实字节计数，默认 64 MB / 600 条 / 7 天（`IMAGE_CACHE_MAX_MB` 等）；海报、剧照、演职员头像命中后直接返回，响应头 `X-GYTV-Cache: hit|miss` |
| 服务端缓存观测 | `GET / DELETE /api/cache/stats`（owner/admin） | 查看命中率、占用字节、淘汰数，或一键清空 |
| 客户端海报缓存 | TV `PosterCache.java`；手机 `PosterStore.java` | 磁盘目录 `files/posters/`，容量上限可设置（默认 30 MB，可选 10/20/30/50 MB），读取命中刷新最近使用时间，写入超出上限时按最久未使用（LRU）自动删除旧海报；最近观看记录、首页热门、详情页海报都会写入 |
| 客户端内存 | 各客户端 Activity 内 Map / LruCache | 播放页线路列表、节目信息本次会话内复用 |
