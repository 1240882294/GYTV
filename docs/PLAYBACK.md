# GYTV 服务端播放链路摸查（拉流 / 去广告 / 片源聚合 / 择优播放）

本文档记录服务端 v2.2.0 起（v2.2.1 修正代理探测）的播放相关实现，供 GYTV-Mobile 与 GYTV-TV 原生客户端独立接入。两端只依赖 HTTP 接口，不共享代码。

## 1. 拉流链路（客户端如何拿到可播放地址）

```
/api/search 或 /api/detail          拿到剧集列表 episodes[]（可能是已签名的 m3u8-filter 代理地址）
        │
        ▼
/api/playback/probe?url=&source=    解析真实地址 + 探测首片（HLS 变体/首个分片，最多 384KB）
        │ 或 /api/playback/resolve    只解析，不探测
        ▼
playbackUrl（可为 /api/proxy/m3u8-filter 签名代理地址，或直连 mp4/m3u8）
        │
        ▼
播放器直接请求 playbackUrl；m3u8 内的分片/密钥再被改写为 /api/proxy/m3u8-asset 签名地址
```

关键实现：

- `src/lib/playback-url-resolver.ts`：解析重定向（最多 3 跳）、播放页/脚本中的真实媒体地址，识别 `hls | file | page | unknown`，结果缓存 5 分钟。
- `src/lib/playback-probe.ts`：`probePlaybackUrl` 拉取清单并检查 `#EXT-X-STREAM-INF`、首变体、首分片（`MEDIA_PROBE_BYTES = 384KB`），计算 `startupTimeMs`、`speedKBps`、`quality`、`pingTime`、`status(ok|partial|failed)`、`playable`、`failureKind`。代理地址探测失败会回退直连探测（`probeDirectHlsFallback`）。 v2.3.7 起 `probePlaybackUrl` 增加整体超时保护：超过 `timeoutMs`（最低 300ms）未完成时返回 `status=partial`（`failureKind=timeout`，保留原播放地址）。
- `src/app/api/playback/probe/route.ts`（v2.3.7 起整体预算 `timeoutMs - 100ms`、最低 800ms，到点返回 `status=partial` + `budgetTimeout=true` 的降级结果，响应头 `X-GYTV-Probe-Budget`）：需登录 Cookie，返回 `{ playbackUrl, resolvedUrl, proxied, quality, loadSpeed, speedKBps, startupTimeMs, pingTime, status, playable, hasError, failureKind, mediaType, ... }`。当传入的是本服务已签名的 `/api/proxy/m3u8-filter` 地址时，`src/lib/internal-playback.ts` 会解包出上游地址直接探测（兼容 `localhost`/`127.0.0.1` 回环别名与反代 Host），`playbackUrl` 原样返回该签名代理地址，不二次包裹、不回退丢失代理；普通外部地址仍由 `selectEffectivePlaybackTarget` 选择探测后可用的地址。`/api/playback/resolve` 对已签名代理地址同样原样返回。
- 客户端播放时直接使用 `playbackUrl`，无需自己拼接签名或处理 302。

## 2. 去广告实现（服务端 m3u8 广告分段过滤）

核心在 `src/lib/ad-filter.ts` 的 `filterM3U8()` 与 `src/app/api/proxy/m3u8-filter/route.ts`：

1. 代理拿到变体播放列表后，先做相对路径绝对化，并把所有分片、`#EXT-X-MAP`、`#EXT-X-KEY`、`#EXT-X-PART` 改写为带 HMAC 签名的 `/api/proxy/m3u8-asset` 地址（签名见 `src/lib/m3u8-proxy.ts`），同时透传 `Referer/Origin`，解决上游盗链校验。
   - 环境变量 `M3U8_DIRECT_MEDIA=true`（或 `1`）开启**分片直连**（v2.3.7 已支持，默认关闭）：主清单与变体清单仍经 `/api/proxy/m3u8-filter` 去广告，但清单内的分片、`#EXT-X-KEY`、`#EXT-X-MAP`、`#EXT-X-PART` 直接返回源站绝对地址，由客户端直连 CDN，不再经 `/api/proxy/m3u8-asset` 转发，可显著降低服务器出站流量；个别源站校验 Referer/UA 导致直连 403 时，可按源后台配置 `disable_ad_filter` 或回滚该开关。
2. 广告识别（启发式）：
   - 按 `#EXT-X-DISCONTINUITY` 分组，把时长最长的一组视为主内容组；
   - 其余分组若总时长在 `minAdDuration(3s) ~ maxAdDuration(120s)` 且连续分片数 `<= maxConsecutiveAdSegments(15)`，整组判定为广告；
   - 命中 `adDomainPatterns`（如 `ffzyad`、`doubleclick`、`pangle` 等）的分片直接判定广告；`safeDomains`（如 `ffzy`、`heimuer`、`aliyuncs` 等）优先豁免；
   - 删除广告分片的 `#EXTINF` 与 URL 行，并清理无意义的 `#EXT-X-DISCONTINUITY`（同时规避部分播放器在 discontinuity 处音频重置问题）。
3. 安全回退：
   - 如果删除比例超过 35%，或长视频（>=10 分钟）剩余不足 50%，自动退化为只按广告域名过滤；
   - 若过滤后分片数 < 原始 50% 或总时长 < 原始 60%，`shouldBypassFilteredPlaylist` 会放弃过滤、返回原始时间轴（响应头 `X-Ad-Filter-Bypassed: unsafe-filter-result`）。
4. 开关优先级：`AdFilterConfig.enabled`（后台）> `ENABLE_AD_FILTER` 环境变量 > 默认开启；单个源可在后台配置 `disable_ad_filter` 豁免；`?adfilter=false` 可临时关闭；`?adfilter=server` 强制走服务端代理（原生客户端使用该参数最稳定）。
5. 广告分片字节不会被下载（播放器拿到的是删去广告段的 m3u8），服务端只改写清单，不转码视频。
6. 过滤结果响应头：`X-Ads-Removed`、`X-Ads-Duration`（调试用）。

原生客户端接入方式：请求 `/api/search`、`/api/detail` 时追加 `adfilter=server`，服务端返回的 `episodes[]` 即已带签名的过滤代理地址；再传给 `/api/playback/probe` 拿最终 `playbackUrl` 播放即可。

## 3. 片源聚合

- 可用源来自 `getAvailableApiSites(username)`（后台配置的 `SourceConfig`，按用户权限过滤，按 `adult`/`filter` 参数以及全局 `DisableYellowFilter` 过滤成人源）。
- `GET /api/search?q=`（`src/app/api/search/route.ts`）：
  1. `toSimplified(q)` 将繁体转简体，原文与简体同时作为查询词；
  2. 对每个可用站点并发调用 `searchFromApi(site, q)`，每个请求 20 秒超时（失败只跳过该源，不拖垮整体）；v2.3.7 起聚合总预算默认 3000ms（`budgetMs` 或 `SEARCH_BUDGET_MS` 可调），预算到点先返回已完成源（`partial=true`），其余源后台继续并写入单源缓存；完整结果缓存 60 秒、partial 结果缓存 8 秒；
  3. `searchFromApi`（`src/lib/downstream.ts`）解析 CMS `vod_play_url`：按 `$$$` 分播放组、`#` 分集、`$` 分割标题和地址，取集数最多的组作为 `episodes`，并识别清晰度 `resolution_level`；
  4. 按 `source|id` 去重；
  5. 成人过滤：`site.is_adult` 或 `type_name` 命中敏感词则剔除；
  6. 相关性排序 `rankSearchResults`：完全匹配 100 分、开头匹配 80 分、包含关键词 60 分、模糊 20–40 分，再叠加年份加分（最多 +10）与有豆瓣 ID +5；
  7. 画质过滤 `minResolution` / `resolutionStrict`（如 `1080p`）；
  8. 把 `episodes[]` 改写为 m3u8 过滤代理地址后返回 `{ results, normalizedQuery }`。
- `GET /api/search/one?q=&resourceId=` 只搜单个源；`GET /api/search/ws?q=` 为流式版本；`GET /api/detail?source=&id=` 获取单条详情（同样改写 `episodes`）。

## 4. 择优播放（线路优选）

服务端只提供检测能力，排序由调用方（Web 端 `src/app/play/page.tsx` 的 `preferBestSource`）完成，原生客户端按同一规则实现：

- Web 端并发探测（`INITIAL_PREFER_PROBE_CONCURRENCY <= 3`），最多等待限定时间；拿到「已验证可播」且启动时间可接受的源即提前结束，避免首播卡在全量测速。
- 排序规则（`src/lib/player/source-ranking.ts`）：
  1. 证据等级 `getPlaybackEvidenceTier`：有实测媒体吞吐（`speedKBps > 0` 且无错）= 0；`status=ok && playable` = 1；`partial` 或 `pingTime > 0` = 2；无数据 = 3；失败 = 5；
  2. 同等级先比 `startupTimeMs` 小者优先（差值 > 750ms 才打破平手）；
  3. 再比 `speedKBps` 大者优先；
  4. 最后比 `pingTime` 小者优先。
- 无任何可确认连通的源时回退默认源（第一个/当前记录源）。
- 后台/手动测速通过 `/api/playback/probe` 逐个刷新结果并按同一规则重排。

原生客户端（GYTV-Mobile / GYTV-TV 各自独立实现）的「从最近观看起步 + 择优」流程：

1. `GET /api/playrecords` 取云端记录，按 `save_time` 倒序展示；
2. 选中记录后，用记录 key 拆出 `source` 与 `id`，请求 `GET /api/detail?source=&id=&adfilter=server` 拿标题/年份/总集数/当前集地址；
3. 请求 `GET /api/search?q=<title>&adfilter=server`，筛选归一化标题与年份一致的其它源作为候选（加上当前记录源，最多 6 个）；
4. 对候选源同一集地址并发请求 `GET /api/playback/probe?url=&source=&timeoutMs=6000`，按上述证据等级/启动时间/速度/延迟排序；
5. 用最佳候选的 `playbackUrl` 起播，从记录的 `play_time` 续播；界面上提供「换源」列表（含各源探测速度/画质）。

## 5. 观看记录防呆（客户端约定，服务端兜底）

- **一条内容只保留一条记录**：`POST /api/playrecords` 会按 `content_key`（标题+年份归一化，客户端可显式传 `content_key`，算法见 `src/lib/play-record-dedupe.ts`）删除同一内容在其它播放源下的旧记录，只保存最新一条，并在响应里返回 `replaced` 旧 key 列表；`GET /api/playrecords` 也会兜底合并历史重复记录。
- **15 秒写入门槛**：客户端在画面真正渲染（`MEDIA_INFO_VIDEO_RENDERING_START` 或 `onPrepared` 开始播放）后累计观看满 15 秒才首次写入；之后每 15 秒以及暂停/退出（仅当已满 15 秒）时写入。
- **切换播放源**：切换时重置累计计时并保留服务端旧记录；新源画面渲染并观看满 15 秒后才写入，新记录覆盖旧源记录（由服务端按 `content_key` 删除旧记录）。
- **秒开秒退保护**：未满 15 秒直接退出不写入、不删除，原有云端记录保持不变，避免旧进度被 0 进度覆盖或记录丢失。
- 记录 `key` 固定为 `${source}+${id}`；`record` 字段：`title, source_name, cover, year, index(1基), total_episodes, play_time(秒), total_time(秒), save_time(毫秒时间戳), search_title, content_key`。
