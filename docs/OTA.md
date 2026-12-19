# GYTV 远程更新代理（OTA）接入说明

服务端内置 OTA 代理：**由服务器访问 GitHub Releases 拉取手机端/TV 端安装包并落盘缓存，客户端只与本机服务器通信**，无需客户端能直连 GitHub。

- 手机端与 TV 端仓库完全分离：`GYTV-Mobile` / `GYTV-TV`（默认归属 `1240882294`）
- 两端版本号、仓库、安装包、包名全部独立，服务端按 `platform=mobile|tv` 强制隔离，**数字版本段不重叠**：

| 端 | 仓库 | 版本线（tag / versionName） | 安装包资产名 | APK 包名 | 签名 |
| --- | --- | --- | --- | --- | --- |
| 手机端 | `GYTV-Mobile` | `V1.x.y`（主版本固定 `1`） | `gytv-mobile-V<tag>.apk` | `com.gytv.mobile` | `CN=GYTV Mobile` |
| TV 端 | `GYTV-TV` | `T2.x.y`（主版本固定 `2`，自 `T2.0.0` 起） | `gytv-tv-T<tag>.apk` | `com.gytv.tv` | `CN=GYTV TV` |

> 服务端 OTA 只会选中 tag 前缀与平台一致（手机 `V*` / TV `T*`）的 Release；后端的资产必须精确等于 `<assetPrefix><tag>.apk`；历史 `v1.x` 旧调试签名 Release 不参与 OTA。

## 1. 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OTA_GITHUB_OWNER` | `1240882294` | Release 所属账号/组织 |
| `OTA_MOBILE_REPO` | `GYTV-Mobile` | 手机端仓库名 |
| `OTA_TV_REPO` | `GYTV-TV` | TV 端仓库名 |
| `OTA_GITHUB_TOKEN` | 空 | 可选。私有仓库或遇到 GitHub API 限流时配置（只读即可，仅服务端读取） |
| `OTA_CACHE_DIR` | 系统临时目录下 `gytv-ota-cache` | 安装包缓存目录，建议挂载持久卷 |
| `OTA_RELEASE_CACHE_TTL_SECONDS` | `300` | Release 列表内存缓存时间 |
| `OTA_ASSET_CACHE_MAX_AGE_SECONDS` | `86400` | 安装包本地缓存有效期，过期后重新拉取 |
| `OTA_MAX_ASSET_MB` | `300` | 单个安装包大小上限 |
| `OTA_ALLOW_PRERELEASE` | `false` | 是否默认允许预发布版本（客户端仍可用 `channel=beta` 单独开启） |

> `docker-compose` 里增加一个持久卷（例如 `./ota-cache:/tmp/gytv-ota-cache`）并设置 `OTA_CACHE_DIR=/tmp/gytv-ota-cache` 即可让安装包跨容器重建保留。

## 2. 接口

OTA 接口无需登录 Cookie（已加入中间件白名单），支持跨域 `GET/HEAD/OPTIONS`。

### 2.1 检查更新 `GET /api/ota/check`

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `platform` | 是 | `mobile` 或 `tv`（兼容 `phone`/`android`、`androidtv`/`android-tv`） |
| `current` | 否 | 当前客户端版本号（如 `V1.3.5` / `T1.3.1`；别名 `currentVersion`、`version`）。若带显式的另一端前缀（如 `platform=tv` 却传 `V1.4.0`）直接返回 `400 OTA_PLATFORM_MISMATCH`；历史 `v1.x` 前缀放行用于升级 |
| `channel` | 否 | `stable`（默认）或 `beta`（允许预发布版本） |

响应示例：

```json
{
  "ok": true,
  "platform": "tv",
  "repository": "1240882294/GYTV-TV",
  "currentVersion": "T1.3.1",
  "latestVersion": "T2.0.0",
  "updateAvailable": true,
  "release": {
    "tag": "T2.0.0",
    "version": "T2.0.0",
    "name": "GYTV TV T2.0.0",
    "notes": "更新说明…",
    "publishedAt": "2026-12-19T00:00:00Z",
    "prerelease": false,
    "htmlUrl": "https://github.com/1240882294/GYTV-TV/releases/tag/T2.0.0",
    "assets": [
      {
        "name": "gytv-tv-T2.0.0.apk",
        "size": 18234567,
        "contentType": "application/vnd.android.package-archive",
        "downloadPath": "/api/ota/download?platform=tv&asset=gytv-tv-T2.0.0.apk&tag=T2.0.0",
        "downloadUrl": "http://<你的服务器>/api/ota/download?platform=tv&asset=gytv-tv-T2.0.0.apk&tag=T2.0.0"
      }
    ]
  },
  "cached": false,
  "checkedAt": "2026-12-19T04:00:00.000Z"
}
```

- 仓库无 Release 时返回 `ok: true, latestVersion: null, release: null, updateAvailable: false`
- `current` 缺失或不是合法语义化版本时 `updateAvailable` 固定为 `false`

错误统一格式：`{ "ok": false, "error": { "code": "...", "message": "..." } }`

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `OTA_INVALID_PLATFORM` / `OTA_ASSET_NOT_FOUND` / `OTA_INVALID_ASSET_NAME` | 参数缺失或非法 |
| 400/403 | `OTA_PLATFORM_MISMATCH` | 跨端调用：上报了另一端的版本前缀、下载了另一端资产或资产与 tag 不匹配 |
| 404 | `OTA_REPOSITORY_NOT_FOUND` / `OTA_NO_RELEASE` / `OTA_ASSET_NOT_FOUND` | 仓库、Release 或安装包不存在 |
| 413 | `OTA_ASSET_TOO_LARGE` | 安装包超过 `OTA_MAX_ASSET_MB` |
| 502 | `OTA_UPSTREAM_ERROR` / `OTA_ASSET_DOWNLOAD_FAILED` | GitHub 拉取失败 |
| 503 | `OTA_UPSTREAM_RATE_LIMITED` | GitHub API 限流 |

### 2.2 下载安装包 `GET|HEAD /api/ota/download`

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `platform` | 是 | `mobile` / `tv` |
| `asset` | 是 | Release 中的资产文件名，必须精确为该平台资产（如 `gytv-tv-T2.0.0.apk` / `gytv-mobile-V1.4.0.apk`），否则 403 `OTA_PLATFORM_MISMATCH` |
| `tag` | 否 | 指定版本标签，缺省取该平台最新版本 |

- 首次请求时服务器从 GitHub 下载到本地缓存，之后直接走本地磁盘
- 支持 `Range` 断点续传（返回 `206` 与 `Content-Range`），带 `ETag`、`Content-Disposition`
- 客户端升级流程建议：`check` → 若 `updateAvailable` 为真 → 用 `assets[].downloadUrl` 下载 → 校验大小后安装

### 2.3 版本清单 `GET /api/ota/manifest`

只返回 tag 前缀匹配当前平台（`V*` / `T*`）的 Release（含预发布）及与 tag 精确匹配的资产，字段同 `release`，用于客户端展示历史版本或选择指定版本下载。

## 3. 发布新版本的约定（两端各自仓库）

1. **平台前缀 + 数字段双隔离（防安装包混淆）**：手机端只用 `V1.x.y`（如 `V1.4.0`、`gytv-mobile-V1.4.0.apk`）；TV 端自 `T2.0.0` 起只用 `T2.x.y`（如 `T2.0.0`、`gytv-tv-T2.0.0.apk`），两端数字段不重叠。**严禁两端使用相同的数字版本号**，也严禁再使用历史 `v` 前缀发布新版；服务端 OTA 只接受 `V*`（mobile）与 `T*`（tv）前缀
2. 版本号写入仓库 `versionName` 与 `versionCode`，提交并打对应前缀 tag（手机端 `V*`，TV 端 `T*`）
3. 在 GitHub Releases 发布该 tag，上传 APK 资产（`gytv-mobile-V<version>.apk` / `gytv-tv-T<version>.apk`），资产名必须与 tag 完全对应，且一个 Release 中只放本端 APK
4. 服务器最多 `OTA_RELEASE_CACHE_TTL_SECONDS` 秒后自动感知；客户端下次 `check` 即可拿到新版本
5. 同一端每个版本必须使用固定发布密钥签名，否则覆盖安装会报签名不一致（手机端自 v1.3.1 / V1.3.2 起、TV 端自 T1.3.1 起已固定签名）

> 预发布版本请在仓库里勾选 "Set as a pre-release"，只有 `channel=beta` 或 `OTA_ALLOW_PRERELEASE=true` 时才会被选中。
