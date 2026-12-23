# GYTV 服务端 API 参考（v2.3.7）

本文档面向 GYTV 手机端 / TV 端原生客户端开发，覆盖服务端当前全部 HTTP 接口。接口清单与源码一一对应（`src/app/api/**/route.ts`），每次服务端改动都需同步更新本文件。

- 基础地址：`http://<服务器>:3000`（示例 compose 映射 `3030:3000`，对外即 `http://<服务器>:3030`）
- 数据格式：除代理/下载/流媒体接口外，请求与响应均为 `application/json; charset=utf-8`
- 时间：UTC ISO 字符串（`2026-12-19T04:00:00.000Z`）
- 错误格式：`{ "error": "描述" }`（OTA 接口为 `{ ok:false, error:{ code, message } }`）

## 0. 官方客户端可直接使用的基础能力

| 能力 | 接口 |
| --- | --- |
| 服务器信息 / 健康检查 | `GET /api` |
| 登录、登出 | `POST /api/login`、`POST /api/logout` |
| 资源站列表（可用源） | `GET /api/search/resources` |
| 聚合搜索 | `GET /api/search?q=`、`GET /api/search/one?q=&resourceId=`、`GET /api/search/ws?q=` |
| 详情（含播放列表） | `GET /api/detail?source=&id=` |
| 播放地址解析 / 探测 | `GET /api/playback/resolve?source=&url=`、`GET /api/playback/probe?url=` |
| 片源代理（广告过滤） | `GET /api/proxy/m3u8-filter?url=`、`GET /api/proxy/m3u8-asset?...` |
| 观看记录 / 收藏 / 搜索历史 | `/api/playrecords`、`/api/favorites`、`/api/searchhistory` |
| 跳过片头片尾 | `/api/skipconfigs`、`/api/skip-presets` |
| 弹幕 | `/api/danmu-external`、`/api/danmu-external/search` |
| 豆瓣 / TMDB 榜单与元数据 | `/api/douban*`、`/api/tmdb` |
| 首页聚合（热门电影/剧集/综艺/今日新番） | `GET /api/home`（v2.3.2） |
| 节目信息 + 演职员 + 精彩短评 + 推荐 | `GET /api/media/info`（v2.3.2） |
| 用户列表（用户管理） | `GET /api/users` + `POST /api/admin/user`（v2.3.2） |
| 联想搜索建议 | `GET /api/search/suggestions?q=`（v2.3.2 起并发 3 源 + 服务端缓存） |
| 服务端缓存统计 / 清空（管理员） | `GET / DELETE /api/cache/stats`（v2.3.2） |
| 私有影库（Jellyfin/Emby 等） | `/api/private-library/*` |
| 网盘搜索 | `/api/pansou*` |
| 远程更新（OTA） | `/api/ota/check`、`/api/ota/download`、`/api/ota/manifest`，详见 `docs/OTA.md` |

## 1. 认证与会话

- 服务端通过 Cookie `auth` 传递会话：值为 URL 编码的 JSON `{ role, username?, signature?, timestamp?, password? }`。
- 两种部署模式：
  - 数据库模式（Redis/Upstash）：`POST /api/login` 传 `{ username, password }`，成功返回 `{ ok:true }` 并种 `auth` Cookie。
  - 本地模式（`NEXT_PUBLIC_STORAGE_TYPE=localstorage` 且无 Redis）：`POST /api/login` 只传 `{ password }`。
  - 公共模式（`NEXT_PUBLIC_AUTH_MODE=public`）：`/api/login` 直接返回 `{ ok:true, mode:'public' }`；前台接口免登录，按固定 `guest` 命名空间读写用户数据。
- 原生客户端建议：持久化保存 `auth` Cookie，后续请求带 `Cookie: auth=<value>`。绝大多数业务接口需要该 Cookie；缺失时返回 `401 { "error": "Unauthorized" }`。
- 免鉴权路径（中间件白名单）：`/api/login`、`/api/register`、`/api/logout`、`/api/ota/*`、`/api/danmu-external`、`/api/douban`、`/api/tmdb`、`/api/image-proxy`、`/api/proxy/cms`、`/api/proxy/m3u8-filter`、`/api/proxy/m3u8-asset`、`/api/server-config` 等（完整列表见 `src/proxy.ts`）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/login` | 登录；成功后种 `auth` Cookie。失败 `{ ok:false, error:'密码错误' }` |
| POST | `/api/logout` | 清除 `auth` Cookie |
| POST | `/api/change-password` | `{ newPassword }`，仅数据库模式；需登录 |
| GET | `/api/register?action=captcha` | 获取注册验证码 `{ sessionId, image? }`（需开启注册） |
| POST | `/api/register` | `{ username, password, confirmPassword, sessionId, captcha }` 注册 |
| GET | `/api/server-config` | 公开的运行时配置（站点名、是否开启注册等） |

## 2. 服务与目录

| 方法 | 路径 | 参数 | 返回/说明 |
| --- | --- | --- | --- |
| GET | `/api` | `adult`/`filter` | `{ server, version, siteName, status, user, authenticated, adultFilterEnabled, contentMode, minResolution, storageType }`，OrionTV 兼容 |
| GET | `/api/version/check` | — | 服务端版本与更新检查信息（数据来自 `VERSION.txt`/`package.json`/`version.json`） |
| GET | `/api/categories` | `type=movie|tv` | 分类树（配置的自定义分类 + 内置分类） |
| GET | `/api/search/resources` | `adult`, `filter` | 当前用户可用的视频源数组：`[{ key, name, api, detail?, is_adult?, disable_ad_filter? }]` |
| GET | `/api/skip-presets` | — | 跳过片头片尾预设 |
| POST | `/api/skip-presets` | `{ presets }` | 保存预设 |
| GET | `/api/users` | — | v2.3.2 用户列表（需登录）：`{ ok, current, canManage, users:[{ username, role:'owner'|'admin'|'user', banned, isCurrent }] }`；不返回密码；localstorage 模式仅返回当前固定账号且 `canManage=false`。添加/删除用户仍调用 `POST /api/admin/user`（`action:'add'` 需 `targetUsername`,`targetPassword`；`action:'deleteUser'` 需 `targetUsername`，仅 owner/admin 可执行） |

内容模式与画质筛选参数（贯穿搜索/详情/首页接口）：

- `adult=1|0`、`filter=on|off`，或请求头 `X-Content-Mode: adult|family` —— 控制成人内容过滤
- `minResolution`（别名 `min_resolution`/`resolution`/`quality`/`minQuality`）：如 `1080p`/`720p`/`4k`
- `resolutionStrict`（别名 `strictResolution`/`qualityStrict`）：`true` 时严格只保留达到该清晰度的结果

## 3. 搜索、详情与播放

| 方法 | 路径 | 参数 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/search` | `q`（必填）、`adult`、`filter`、画质参数、`budgetMs?`（v2.3.7） | 聚合搜索全部可用源，返回 `{ results: [...], normalizedQuery, partial, sourcesCompleted, sourcesTotal }`；`results` 内每个分组含 `source` 信息与 `list` 条目（标题、年份、海报、`episodes` 等）。v2.3.7 起设聚合总预算（默认 3000ms，`budgetMs` 或 `SEARCH_BUDGET_MS` 可调 500~15000ms）：预算内先返回已完成源的结果，`partial=true` 表示仍有慢源在后台继续并写入单源缓存；完整结果缓存 60 秒、partial 缓存 8 秒（LRU 200）；响应头 `X-GYTV-Search-Budget` / `X-GYTV-Search-Partial` / `X-GYTV-Search-Cache: hit|miss` / `X-GYTV-Search-Sources: 完成/总数` |
| GET | `/api/search/one` | `q`、`resourceId`（均为必填） | 只搜索单个源，OrionTV 兼容；返回 `{ result, error? }` |
| GET | `/api/search/resources` | 同上 | 源列表 |
| GET | `/api/search/suggestions` | `q` | 搜索建议词 `{ suggestions:[{ text, type, score }], cached }`；v2.3.2 起并发查询最多 3 个片源并写服务端缓存（默认 120 秒） |
| GET | `/api/search/ws` | `q` | WebSocket 风格的流式搜索（SSE/流响应），用于边搜边展示 |
| GET | `/api/detail` | `source`、`id` | 资源详情与剧集列表；`source` 为源 key 或 `private_library`。返回对象含 `title/episodes/...`，`Cache-Control: private, max-age=30` |
| GET | `/api/playback/resolve` | `source`、`url` | 解析真实播放地址（处理跳转、签名、m3u8）；已是本服务签名代理地址时原样返回不二次包裹 |
| GET | `/api/playback/probe` | `url`、`source?`、`timeoutMs?` | 探测播放地址可用性与清晰度；传入签名 `/api/proxy/m3u8-filter` 地址时直接探测上游并原样返回该代理 `playbackUrl`（v2.2.1）；v2.3.7 起整体预算为 `timeoutMs - 100ms`（最低 800ms），到点返回 `status=partial` 的降级结果（`budgetTimeout=true`、保留原地址、`playable` 不判死），响应头 `X-GYTV-Probe-Budget` |
| GET | `/api/proxy/m3u8-filter` | `url`、`sig`、`referer?`、`adfilter?` | m3u8 广告过滤与重写代理；内部调用需带签名（服务端下发播放地址时生成） |
| GET/HEAD | `/api/proxy/m3u8-asset` | `url`、`sig`、`kind=segment|key`、`referer?` | 过滤后 m3u8 的切片/密钥代理，带签名校验 |
| GET | `/api/proxy/cms` | `url`、`adult?`、`filter?` | 通用 CMS/JSON 接口代理（带域名白名单） |
| GET | `/api/image-proxy` | `url` | 图片代理，解决海报/封面跨域与防盗链；v2.3.2 起带服务端图片缓存（LRU + 容量上限，响应头 `X-GYTV-Cache: hit|miss`）；v2.3.6 起公共海报额外磁盘持久化（所有用户/终端共用，默认 `.cache/shared-posters`、`SHARED_POSTER_STORE_DIR` / `SHARED_POSTER_STORE_MAX_MB` 可调，512MB LRU），内存未命中先读磁盘、命中直接返回，回源成功后同步落盘，响应头 `X-GYTV-Poster-Cache: memory|disk` |
| GET | `/api/home` | `limit?`（默认 24，最大 50）、`refresh=1?`、`region?`（`cn` 仅中国大陆，默认 `all`） | v2.3.2 首页聚合：`{ ok, cached, cacheAgeSeconds, region, hotMovies[], hotTvShows[], hotVarietyShows[], bangumiToday[], bangumiWeekday, updatedAt }`；`region=cn`（本地 v2.3.8 待发布，手机端 V1.5.28 使用）：热门电影/热门剧集按豆瓣卡片地区只保留含「中国大陆」的条目并翻页补齐 limit（排除美剧/韩剧等，综艺/新番不过滤），不传 region 行为不变；每项 `{ id, title, poster, posterProxy, rate, year }`，`posterProxy` 为服务端 `/api/image-proxy` 地址；服务端缓存默认 300 秒；v2.3.6 起聚合结果同时写入磁盘快照（默认 `.cache/home-data`、`HOME_DATA_STORE_DIR` 可调），内存未命中先读磁盘快照秒级返回（跨天/过期后台刷新），计算完成后后台预热四个分类全部公共海报到共享海报磁盘缓存 |
| GET | `/api/media/info` | `title?`、`year?`、`doubanId?`、`tmdbId?`、`comments=0?`、`recommends=0?`（`title`/`doubanId` 至少一个） | v2.3.2 节目信息：`{ ok, cached, source:'douban'|'tmdb'|'none', doubanId, tmdbId, tmdbType, title, originalTitle, year, poster, posterProxy, rating, ratingCount, genres[], countries[], durations[], directors[{name,avatar,role}], casts[{name,avatar,role}], tags[], summary, recommends[{id,title,poster,year,rate}], comments[{id,author,avatar,stars,date,content,usefulCount}], commentsTotal }`；豆瓣优先、TMDB 兜底；服务端缓存默认 1800 秒 |
| GET | `/api/download/ffmpeg` | `id` | FFmpeg 下载任务查询/创建（GET/POST） |
| GET | `/api/download/ffmpeg/file` | `id` | 下载已转码文件 |
| GET | `/api/download/proxy` | `url`、`ua?`、`referer?`、`origin?`、`playlist?` | 下载代理 |
| GET | `/api/danmu-external` | `title`（或 `anime_title`）、`episode?`、`year?`、`tmdb_id?`、`anime_id?`、`episode_id?`、`episode_title?`、`force?` | 聚合弹幕（弹弹play 等），返回弹幕列表与匹配信息 |
| GET | `/api/danmu-external/search` | `keyword` | 弹幕库条目搜索 |

## 4. 用户数据（均需登录）

| 方法 | 路径 | 参数 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/playrecords` | — | 全部观看记录，按 `content_key` 去重（同内容只返回最新一条，并附带归一化 `content_key` 与 `cover_server` 服务端海报地址）；同时后台回填历史记录海报 |
| POST | `/api/playrecords` | `{ key, record }` | 新增/更新一条记录；`key` 为 `source+id`。服务端按 `content_key`（标题+年份归一化）删除同一内容在其它源下的旧记录，只保留新写入的这一条；异步保存海报并响应 `{ success, key, content_key, cover_server, replaced[] }` |
| DELETE | `/api/playrecords?key=` | `key` | 删除记录并清理服务端保存的海报 |
| GET | `/api/playrecords/poster?key=<source+id>&v=` | `key` | v2.3.5 新增：返回该观看记录保存在服务端的海报图片；已保存直接命中磁盘/内存，未保存即时抓取并持久化（按用户鉴权） |
| GET | `/api/favorites` | `key?` | 传 `key` 返回单条，否则返回全部收藏 |
| POST | `/api/favorites` | `{ key, favorite }`（同现有实现） | 新增/更新收藏 |
| DELETE | `/api/favorites?key=` | `key` | 取消收藏 |
| GET | `/api/searchhistory` | — | 搜索历史 |
| POST | `/api/searchhistory` | `{ keyword }` | 写入搜索历史 |
| DELETE | `/api/searchhistory?keyword=` | `keyword` | 删除一条搜索历史 |
| GET | `/api/skipconfigs` | `key?`、`source?`、`id?` | 跳过片头片尾配置 |
| POST | `/api/skipconfigs` | `{ key, config }` | 保存配置 |
| DELETE | `/api/skipconfigs?key=` | `key` | 删除配置 |

## 5. 豆瓣 / TMDB

| 方法 | 路径 | 参数 |
| --- | --- | --- |
| GET | `/api/douban` | `type`（movie/tv/show/anime…）、`tag`、`pageStart`、`pageSize` |
| GET | `/api/douban/recommends` | `category`/`kind`/`label`/`platform`/`region`/`sort`/`year`/`start`/`limit`/`format` |
| GET | `/api/douban/categories` | `type`、`kind`、`category`、`start`、`limit`、`refresh=1?` | v2.3.2 起服务端缓存 600 秒，响应头 `X-GYTV-Cache: hit|miss` |
| GET | `/api/douban/proxy` | `type`、`path` —— 豆瓣接口/图片代理 |
| GET | `/api/douban/health` | `target`、`proxyType`、`proxyUrl` —— 代理健康检查 |
| GET | `/api/tmdb` | `action`、`type`、`id`、`query`、`page`、`season`、`episode` |

## 6. 网盘与私有影库

| 方法 | 路径 | 参数 | 说明 |
| --- | --- | --- | --- |
| GET/POST | `/api/pansou` | 视实现（配置/搜索） | 网盘搜索聚合入口 |
| GET/POST | `/api/pansou/search` | 搜索关键词 | 网盘资源搜索 |
| GET | `/api/private-library/status` | — | 各连接器状态 |
| GET | `/api/private-library/items` | `connectorId`、`category?`、`q?`、`offset?`、`limit?`、`refresh?` | 媒体库条目列表 |
| GET | `/api/private-library/poster` | `connectorId`、`sourceItemId` | 海报图 |
| GET | `/api/private-library/stream` | `connectorId`、`sourceItemId`、`audioStreamIndex?` | 转码/直连播放流 |
| POST | `/api/private-library/progress` | `{ connectorId, sourceItemId, event, positionTicks?, runtimeTicks?, paused? }` | 上报播放进度 |

## 7. 远程更新 OTA（无需登录）

| 方法 | 路径 | 参数 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/ota/check` | `platform=mobile|tv`、`current`、`channel=stable|beta` | 检查更新；只返回当前平台前缀（手机 V* / TV T*）的 Release 与对应 APK，拒绝另一端前缀的 current（详见 `docs/OTA.md`） |
| GET/HEAD | `/api/ota/download` | `platform`、`asset`、`tag?` | 服务器从 GitHub 拉取安装包并缓存后分发；校验 asset 必须精确为 `<assetPrefix><tag>.apk`，支持 Range 断点续传 |
| GET | `/api/ota/manifest` | `platform` | 该平台（仅对应前缀 tag 与资产）的全部 Release 列表 |

## 8. 管理端接口（需 owner/admin 权限）

除 `/api/admin/config`、`/api/admin/reset`、`/api/admin/source/validate`、`/api/admin/tmdb/test`、`/api/admin/private-library`（GET）为 GET 外，其余均为 POST + JSON body。

| 路径 | 方法 | 作用 / 主要 body 字段 |
| --- | --- | --- |
| `/api/admin/config` | GET | 读取完整 AdminConfig（owner/admin） |
| `/api/admin/config/sync` | POST | 本地模式同步配置 `{ config }` |
| `/api/admin/reset` | GET | 重置配置为默认值 |
| `/api/admin/site` | POST | 站点配置：`SiteName`、`Announcement`、`DoubanProxyType`、`DoubanProxy`、`DoubanImageProxyType`、`DoubanImageProxy`、`DisableYellowFilter`、`FluidSearch`、`SearchResultLoadMode`、`SearchDownstreamMaxPage`、`SiteInterfaceCacheTime`、`LoginBackground`、`Announcement` |
| `/api/admin/source` | POST | 视频源增删改排序：`action`、`key/keys`、`name`、`api`、`detail`、`is_adult`、`disable_ad_filter`、`order` |
| `/api/admin/source/validate` | GET | `q` 搜索并校验源可用性 |
| `/api/admin/category` | POST | 自定义分类：`action`、`name`、`type`、`query`、`order` |
| `/api/admin/user` | POST | 用户管理：`action`、`targetUsername`、`targetPassword`、`userGroup`、`userGroups`、`groupName`、`groupAction`、`enabledApis`、`registrationEnabled`、`registrationDefaultUserGroup` |
| `/api/admin/config_file` | POST | 保存配置文件与订阅：`configFile`、`subscriptionUrl`、`autoUpdate`、`lastCheckTime` |
| `/api/admin/config_subscription/fetch` | POST | `{ url }` 拉取远端订阅配置 |
| `/api/admin/adfilter` | POST | `{ enabled }` 广告过滤总开关 |
| `/api/admin/danmu` | POST | 弹幕配置保存（`DanmuConfig`） |
| `/api/admin/danmu/test` | POST | `{ serverUrl }` 弹幕节点连通性测试 |
| `/api/admin/pansou` | POST | PanSou 配置保存 |
| `/api/admin/pansou/test` | POST | `{ keyword }` 测试网盘搜索节点 |
| `/api/admin/tmdb/test` | GET | TMDB 配置连通性测试 |
| `/api/admin/private-library` | GET/POST | 私有影库配置读取/保存（连接器列表） |
| `/api/admin/private-library/test` | POST | `{ connector }` 测试连接器 |
| `/api/admin/private-library/scan` | POST | `{ connectorId }` 触发扫描 |
| `/api/admin/data_migration/export` | POST | 导出迁移数据 |
| `/api/admin/data_migration/import` | POST | 导入迁移数据 |

## 9. 运维接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/cron` | 定时任务：刷新订阅配置、刷新播放记录/收藏（`vercel.json` 或外部 crontab 调用）。v2.0.0 起不再包含直播源刷新 |
| GET | `/api/cache/stats` | v2.3.2 查看服务端缓存统计（`media`/`image` 的 entries、bytes、maxBytes、hits、misses、evictions、hitRate 与生效配置），需 owner/admin |
| DELETE | `/api/cache/stats` | v2.3.2 清空服务端 JSON 与图片缓存，需 owner/admin |

## 10. v2.0.0 已移除的接口（客户端不要依赖）

以下接口在 v2.0.0 已整体删除，调用将返回 404：

- TVBox：`/api/tvbox/config`、`/api/tvbox/search`、`/api/tvbox/douban`、`/api/tvbox/health`、`/api/tvbox/diagnose`、`/api/tvbox/diagnosis`、`/api/tvbox/jar-test`、`/api/tvbox/jar-diagnostic`、`/api/tvbox/spider-status`、`/api/proxy/spider.jar`、`/api/spider`
- 直播：`/api/live/sources`、`/api/live/channels`、`/api/live/epg`、`/api/live/precheck`、`/api/admin/live`、`/api/admin/live/refresh`、`/api/proxy/m3u8`、`/api/proxy/stream`、`/api/proxy/logo`、`/api/proxy/segment`、`/api/proxy/key`
- 页面：`/live` 已下线（导航入口同步移除）；`AdminConfig.LiveConfig` 字段已从配置模型删除

## 11. 客户端接入建议

1. 启动时 `GET /api` 探活 + 读取 `version`，再 `POST /api/login` 拿 `auth` Cookie。
2. 用 `GET /api/search/resources` 拉取可用源并做本地缓存；搜索优先用 `/api/search/one` 按源并发，或直接 `/api/search` 聚合。
3. 播放链路：`/api/detail` → `/api/playback/resolve` → `/api/proxy/m3u8-filter`（签名地址由服务端在 detail/resolve 结果中给出，客户端原样请求即可）。
4. 观看进度用 `/api/playrecords` 上报：服务端按 `content_key` 跨源覆盖（同一内容只留一条记录）。原生客户端防呆约定：画面渲染后累计观看满 15 秒才首次写入，之后每 15 秒及暂停/退出（已满 15 秒）写入；切换源重置计时，未满 15 秒秒退不写入，保留原记录。`record.content_key` 可显式传入，算法见 `docs/PLAYBACK.md` 与 `src/lib/play-record-dedupe.ts`。
5. 拉流、去广告、片源聚合与择优排序的完整实现说明见 `docs/PLAYBACK.md`。
5. 更新检查固定走 `/api/ota/check?platform=tv|mobile&current=<version>`，下载使用返回的 `assets[].downloadUrl`（已指向本机服务器，无需直连 GitHub）。
6. v2.3.2 原生端首页/详情/用户管理：`GET /api/home` 拉取首页热门区；`GET /api/media/info?title=&year=&doubanId=` 拉取节目信息、演职员与短评；`GET /api/users` 拉取用户列表，切换用户 = 用目标用户名 `POST /api/login`，删除/添加用户 = `POST /api/admin/user`。Web 端各功能摸查见 `docs/WEB-FEATURES.md`。
7. 海报/头像等图片统一通过 `posterProxy`（`/api/image-proxy?url=...`）拉取，服务端会缓存；原生客户端可再把图片落入本地 LRU 缓存（容量上限自动淘汰）。 v2.3.5 起，观看记录海报还会按用户持久化到服务端（默认 `.cache/playrecord-posters`，`POSTER_STORE_DIR` / `POSTER_STORE_MAX_MB` 可调，默认 512MB LRU）：`/api/playrecords` 返回每条记录的 `cover_server`，原生客户端优先请求该地址，新设备登录可直接复用已保存海报。 v2.3.6 起，公共部分（首页热门电影/剧集/综艺/新番，以及详情/搜索等所有终端共用的海报与首页数据）也在服务端磁盘持久化：`/api/image-proxy` 内存/磁盘命中或回源成功后写 `.cache/shared-posters`，`/api/home` 写 `.cache/home-data/home-v1-<limit>.json` 快照并预热公共海报；原生客户端建议把公共海报与首页快照固化到本机公共目录、用户观看记录海报固化到按用户隔离目录，切换账号或栏目时优先读本地内存/磁盘，本地没有的再向服务端获取。
