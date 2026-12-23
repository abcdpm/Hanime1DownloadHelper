# Hanime1DownloadHelper

Hanime1 视频直链解析 / 最高画质下载助手（油猴用户脚本）

在**播放页**、**下载页**、**搜索/列表页**都能下载视频的**最高画质**（自动识别 2160p / 1080p / 720p），
列表页支持**勾选批量下载**，全程**后台静默**、右上角实时通知。

## 功能

| 页面 | 能力 |
|---|---|
| 播放页 `hanime1.me/watch?v=ID` | 原生「下载」按钮右侧新增蓝色「直链下载」：**0 次网络请求**直接后台下载最高画质；Ctrl/⌘ 点击保留原下载页 |
| 下载页 `hanime1.me/download?v=ID` | 每个版本（主版本 / 变体）表格上方「最高画质：2160p」+「一键下载最高画质」，每行保留「直链下载」自选画质 |
| 搜索页 / 首页（所有卡片列表） | 卡片右上角**勾选框（22px）**、左上角**快速下载**；已下载卡片变灰并标「已下载」；底部工具条批量下载 |
| NAS 下载服务（`server/`） | 油猴把直链推送到 NAS，服务端下载 + ffmpeg 去广告元数据 + 文件时间重置，Docker Compose 一键部署 |

### 批量下载（列表页）

- **文件名与详情页一致**：列表页解析直链时会同时解析该视频详情页的标题（`<title>` / `og:title` / `#shareBtn-title` / 作者），
  因此搜索页/首页下载的文件名与进入详情页下载完全相同，不会使用卡片上的短标题
- **封面图上的控件**：右上角 **22px 勾选框**（比早期 18px 大一号）、左上角 `⬇` 快速下载、左下角「已下载」徽章（点击都不会触发页面跳转）
- **左下角**：`全选未下载`（已下载的不会自动勾选，但可手动勾选）、`取消全选`
- **右下角**：`本地下载 (N)`、绿色 `推送到下载服务 (N)`、`设置` —— 三个文字按钮并排
  （播放页 / 下载页只有 `设置`；配置好下载服务后 `推送到下载服务` 才出现）
- 调度：默认**同时 6 个**、任务之间**间隔 1.5 秒**（均可在设置里改）
- **右上角通知栏**：标题 / 状态 / 进度条 / `取消`；失败条目带 `重试` 按钮
- 已下载记录写入 `localStorage`（`hanime1-dl:history:v1`），下次打开列表页自动变灰
- 配好下载服务后，右下角多出绿色 **`推送到下载服务 (N)`**：勾选后逐个解析直链、串行推送，由 NAS 下载
- **双向同步**：服务端下载完成后自动把视频标记为「已下载」（列表页变灰），本机下载记录也会回传服务端对账

### 多标签页

打开多个标签页时不会互相打架：

- 同一视频同时点击下载时，只有**先开始的那个标签页**真正下载，其余显示「其他标签页正在下载」并跳过
  （基于 `localStorage` 里的短锁 `hanime1-dl:lock:<ID>`，45 秒 TTL + 下载期间续期，标签页崩溃后自动失效）
- **已下载记录会合并写入**，不会互相覆盖；其他标签页写入后本页卡片会自动变灰（`storage` 事件同步）
- 设置修改同样跨标签页同步
- **勾选状态跨标签页同步**：勾选/取消写入 `hanime1-dl:checked:v1` 后，其它标签页经 `storage` 事件即时同步
- 并发数与启动间隔是**每个标签页各自**计算的

### 勾选记忆（刷新 / 跨页 / 多标签页）

勾选状态写入 `localStorage` 的 `hanime1-dl:checked:v1`，**按视频 ID 全局**保存，刷新或换到另一个列表页仍然保持：

```jsonc
// { "<videoId>": { "on": true|false, "at": <毫秒时间戳> } }
{ "100101": { "on": true,  "at": 1764830000123 },   // 勾选
  "100102": { "on": false, "at": 1764830000456 } }  // 取消 = 墓碑，避免旧数据把取消"复活"
```

| 规则 | 说明 |
|---|---|
| 合并方式 | 每个 ID **后写胜出（LWW）**，比 `at`；`at` 相同则**取消优先** |
| 多标签页 | 写前先读最新再合并（不会整块覆盖别的标签页）；本页勾 A、别页勾 B 互不影响 |
| 不设限 | **没有过期时间、没有条数上限**，旧条目一律保留（`at` 很老也不会被清） |
| 已下载不恢复 | 恢复时若该视频已在「已下载」记录里 → 跳过并补写 `on:false` 墓碑 |
| 自动取消 | 本地下载完成 / 服务端同步为已下载 / 开始批量下载或推送 / `取消全选` 都会写墓碑 |
| 同毫秒连续操作 | 单个标签页内时间戳单调递增（`nextCheckedAt`），连续勾选-取消不会分不出先后 |

> 手动勾选**已下载**的卡片仍被允许（沿用旧行为）；该勾选只在本次会话有效，刷新后不会恢复。

### 设置面板（右下角 ⚙，所有页面可用）

| 项 | 说明 |
|---|---|
| 同时下载数 | 1~16，默认 6 |
| 启动间隔（秒） | 0~30，默认 1.5 |
| 下载方式 | **后台静默下载（默认，不弹窗）** / 每次询问保存位置 |
| 保存子目录 | 如 `Hanime1` → `<下载目录>/Hanime1/文件名`（需 Tampermonkey「浏览器 API」下载模式） |
| 画质上限 | 不限制 / 2160p / 1080p / 720p / 480p |
| 标题来源 | `#shareBtn-title`（**默认**）/ `<title>` / `og:title`，决定文件名取哪一处标题 |
| 失败自动重试 | 0~5，默认 1（重试会强制重新解析直链） |
| 直链缓存（分钟） | 1~1440，默认 10；缓存期内同一视频不重复解析 |
| 解析请求间隔（毫秒） | 默认 400~900 随机；列表页批量解析时每个请求前的等待，越小越快但更容易被限流 |
| 已下载记录上限 | 100~20000，默认 2000；超出后淘汰最旧记录 |
| 自动同步记录 | 开启（默认）/ 关闭：服务端下载完成后自动标记「已下载」，本机记录回传服务端 |
| 已下载记录 | 一键清空 |
| 推送到 NAS | 开关 / NAS 地址 / API Key |

底部另有 `恢复默认`（只重置表单，点「保存」才写入）、`关闭`、`保存`。

设置与记录都保存在 `localStorage`：`hanime1-dl:settings:v1`、`hanime1-dl:history:v1`。

### 文件名

文件名取**页面标题**，标题来源可在「设置 → 标题来源」里选择：

| 选项 | 取值 | 说明 |
|---|---|---|
| `h3`（**默认**） | `#shareBtn-title`（下载页为 `.mobile-padding h3`） | 页面上显示的大标题，通常最完整（含 `[lmsk]`、`[HAL EN]` 这类作者/品牌前缀） |
| `title` | `<title>` | 浏览器标签标题，可能缺少前缀 |
| `og` | `og:title` | 站点社交卡片标题 |

```
[lmsk] Claret&Promeia01 1440p.mp4     # 标题里已写 1440p → 不再追加画质
[HAL EN] [触手][Tentacle]ゆかりさんの受難31 [1080p].mp4
标题 [v1-2160p].mp4                    # 站点“版本变体”带前缀
```

> 选中的来源为空时会按 `h3 → title → og` 顺序回退，避免出现空文件名。
> 从 v4.2 起默认来源由 `<title>` 改为 `#shareBtn-title`；旧版本保存的设置会自动迁移一次（`__v` 字段标记）。

两条自动规则：

- **自动补作者**：标题里没有作者/品牌时，用页面上的 `#video-artist-name` 补 `[作者] ` 前缀。
  例如标题 `Claret&Promeia01 1440p`、作者 `lmsk` → `[lmsk] Claret&Promeia01 1440p.mp4`；
  标题已包含作者（如 `[TDonTran] …`）则不会重复添加。
- **分辨率去重**：标题本身已带分辨率（`1080p` / `1440p` / `4K`…）时不再追加 `[2160p]`，
  避免出现 `1440p [2160p]`；若是站点变体仍保留 `[v1]` 标记。

## 安装

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/)（或 Violentmonkey）
2. 新建脚本 → 粘贴 `hanime1-download-helper.user.js` 全文 → 保存
3. 建议把管理器的下载模式设为 **「浏览器 API」**（大文件流式写盘；`保存子目录` 也依赖该模式）

也可以直接打开下面的地址安装/更新（脚本带 `@updateURL` / `@downloadURL`，之后会按 `@version` 自动检查更新）：

<https://github.com/abcdpm/Hanime1DownloadHelper/raw/refs/heads/main/hanime1-download-helper.user.js>

> 也可以在部署好的管理页（`http://<NAS_IP>:10093/`）点右上角 **「安装油猴脚本」**：弹窗给出 Tampermonkey 商店入口、
> GitHub / jsDelivr 两条安装链接、当前服务地址与 API Key 的一键复制（链接可用 `HF_USERSCRIPT_URL` / `HF_USERSCRIPT_MIRROR_URL` 覆盖）。

> **维护须知**：`@name` 必须保持 `Hanime1 专用视频直链提取` 不变（**不要加括号后缀**）。
> 油猴用 `@name` + `@namespace` 识别脚本，名字一变就会被当成另一个脚本、无法覆盖更新；
> 发版只需递增 `@version`。回归测试「`@name` 保持稳定」会拦住这类改动。

## 实现要点

- **播放页零请求**：`#player` 里的 `<source size="2160">` 已包含全部画质，直接读 DOM 取最大。
  注意站点的 `<source>` 顺序是 `720p → 480p → 1080p`，**不能取第一个**。
- **列表页解析策略**：搜索结果卡片里没有直链，按视频 ID 解析。
  优先请求体积小的 `/download?v=ID`（约 30KB，是播放页的 1/20~1/30），
  未登录 / 被挡时再回退 `/watch?v=ID`（约 600~900KB）；
  请求串行 + 400~900ms 随机间隔 + 10 分钟缓存，避免批量下载触发限流。
- **版本变体**：`ID-vN-2160p.mp4` 是站点的「通常版 / 扶他版」等内容变体，不是画质。
  默认只在主版本（无 `-vN-`）里挑最高画质。
- **失败重试**：直链带 `secure` 签名（约 24 小时过期），失败时清缓存、重新解析再重试。

## NAS 下载服务（`server/`）

油猴脚本把「最高画质直链 + 标题」推送到 NAS，服务端下载、处理并归档，适合 7×24 挂机。

```
油猴(浏览器) ──POST /api/tasks──▶ NAS 服务(Node) ──下载──▶ vdownload.hembed.com
                                      │
                                      ├─ ffmpeg 重封装 + 清元数据（去广告字段）
                                      ├─ 可选裁剪片头/片尾广告
                                      └─ 文件时间重置为当前时间 → downloads/
```

### 仓库结构（构建相关文件都在根目录）

```
Hanime1DownloadHelper/
├─ Dockerfile  docker-compose.yml  entrypoint.sh     # 镜像 / 编排 / 容器入口（构建上下文 = 仓库根）
├─ .dockerignore  .env.example  .env(gitignore)      # 构建上下文过滤 / 发布配置
├─ build-and-push.sh  build-and-push.bat             # 构建并推送（标准脚本，双标签）
├─ .vscode/{tasks.json, settings.json}               # VS Code Task Buttons
├─ hanime1-download-helper.user.js                   # 油猴脚本
├─ tests/  scripts/                                  # 测试与测试总控
└─ server/                                           # NAS 服务源码（server.js / src / public / package.json）
```

### 部署

```bash
# 在仓库根目录执行
cp .env.example .env           # 首次：填写 DOCKER_USER / IMAGE_NAME / VERSION（VERSION 严格 X.Y.Z）
./build-and-push.sh            # 默认 patch +1（1.2.0 → 1.2.1）：构建并推送 :<新版本> 与 :latest，成功后才回写 .env
# Windows: build-and-push.bat（参数/行为与 .sh 一致）
# 其它常用参数：--no-push（只构建）/ --no-bump（用当前 VERSION）/ --dry-run（只打印命令）/ --allow-overwrite
#               --platform linux/amd64,linux/arm64（多架构自动走 docker buildx --push）
scp .env docker-compose.yml nas:/path/to/deploy/
ssh nas 'cd /path/to/deploy && docker compose pull && docker compose up -d'
docker logs hanime1-download-server    # 首次启动打印 API Key（也写入 data/api-key.txt）
```

- `docker-compose.yml` 默认映射 `10093:8787`，挂载 `./data`（配置/任务/Key）与 `./downloads`（成品视频）；
  镜像为 `${DOCKER_USER:-llllalex}/${IMAGE_NAME:-hanime1-download-server}:${VERSION:-latest}`——复制 `.env` 后版本即锁定，未设 `VERSION` 时才回退 `:latest`。
- `.vscode/tasks.json` + `settings.json` 提供 **Build & Push / Build Only / Dry Run** 三个任务按钮（Task Buttons 扩展）。
- 旧键名 `DOCKERHUB_USER` / `IMAGE_TAG` 与位置参数 `./build-and-push.sh 1.1.0 myuser` 已弃用，统一改用 `.env` 标准键（`DOCKER_USER` / `IMAGE_NAME` / `VERSION`）。

### 构建加速（中国大陆）

`Dockerfile` **默认就走清华源**，无需额外参数：

| 环节 | 默认 | 覆盖方式 |
|---|---|---|
| apt（ffmpeg） | `mirrors.tuna.tsinghua.edu.cn` | `--build-arg APT_MIRROR=mirrors.aliyun.com` |
| npm | `https://registry.npmmirror.com` | `--build-arg NPM_REGISTRY=https://registry.npmjs.org` |
| 基础镜像 | `node:20.20.2-bookworm-slim` | `--build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:20.20.2-bookworm-slim` |

`build-and-push.sh` / `.bat` 已把这三项作为**同名环境变量**（或 `.env` 同名键）透传，例如：

```bash
APT_MIRROR=mirrors.aliyun.com ./build-and-push.sh
BASE_IMAGE=docker.m.daocloud.io/library/node:20.20.2-bookworm-slim ./build-and-push.sh
```

> 实测（本仓库 CI 环境）：换成清华源后 `apt-get install ffmpeg` 由**卡住数分钟**降到 **约 50 秒**，
> 整镜像构建 61 秒完成；`apt` 换源只替换主机名，`deb.debian.org/debian-security` 同样映射到
> `<镜像站>/debian-security`，bookworm 的 `debian.sources`（deb822）与旧版 `sources.list` 都兼容。

### 配置（`HF_` 前缀环境变量，优先级高于 `data/config.json`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `HF_CONCURRENCY` | `2` | 同时下载数 |
| `HF_MIN_TIMEOUT_MS` | `600000` | 单任务超时**下限 10 分钟** |
| `HF_TIMEOUT_PER_MB_MS` | `1500` | 每 MB 追加超时（大文件自动放宽） |
| `HF_MAX_TIMEOUT_MS` | `21600000` | 超时上限 6 小时 |
| `HF_STALL_TIMEOUT_MS` | `90000` | 90 秒无数据判定卡死 |
| `HF_PROCESS` | `true` | ffmpeg 处理开关 |
| `HF_TRIM_START_SEC` / `HF_TRIM_END_SEC` | `0` | 片头/片尾广告裁剪秒数 |
| `HF_RETRY` | `2` | 失败重试次数 |
| `HF_RESOLVER` | `true` | 重试时自动重新解析过期直链（抓取站点页面） |
| `HF_RESOLVE_BASE` | `https://hanime1.me` | 重新解析所用站点地址（测试/镜像可改） |
| `HF_RESOLVE_COOKIE` | 空 | 可选浏览器 Cookie（命中 Cloudflare 人机验证/登录墙时用；不会出现在 Web 配置里；`cf_clearance` 常与浏览器 IP 绑定，NAS 侧多半无效） |
| `HF_USERSCRIPT_URL` | GitHub raw 安装地址 | 管理页「安装油猴脚本」弹窗主安装链接 |
| `HF_USERSCRIPT_MIRROR_URL` | jsDelivr 地址 | 管理页安装弹窗备用链接（国内加速） |
| `HF_API_KEY` | 空 | 留空则首次启动自动生成 |

**十分钟以上的视频不会被误杀**：总超时 = `max(10 分钟, 体积MB × 1.5s)`，封顶 6 小时；
另有 90 秒卡死检测 —— 只要数据还在流动就一直等，真卡住则 90 秒内失败并自动重试。

### 视频处理（参考 `Sample/更新视频修改时间为当前系统时间 v2.bat`）

| `.bat` 的做法 | 服务端等价实现 |
|---|---|
| 随机临时名 → 处理 → 改回原名 | 先落 `.tmp/<id>.part`，处理完再以最终文件名移入 `downloads/` |
| `exiftool -AllDates=now -FileCreateDate -FileModifyDate` | `fs.utimes()` 把访问/修改时间设为当前时间（Linux 无法修改创建时间） |
| `-Title= -Description= -Comment=` 清广告元数据 | `ffmpeg -map_metadata -1 -map_chapters -1`（`-c copy` 不重编码） |
| 可选裁掉片头/片尾广告 | `HF_TRIM_START_SEC` / `HF_TRIM_END_SEC` |

### API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查（无需 Key） |
| POST | `/api/tasks` | 新建任务（单条或数组，最多 100） |
| GET | `/api/tasks` | 列表 + 统计；支持 `?status=`、`?exclude=done`（隐藏已完成）、`?limit=`（默认 200，最大 2000），返回 `hidden`（被排除条数） |
| DELETE | `/api/tasks/:id` | 取消（`?remove=1` 同时删除记录） |
| POST | `/api/tasks/:id/retry` | 重试；带 `videoId` 时先自动重新解析过期直链再入队，返回 `{ok, queued, refreshed, blocked, task}`；被站点 403 拦且旧链已过期时返回 `{ok:false, blocked:true, needsBrowserResolve:true, error}` 且不入队 |
| POST | `/api/tasks/retry-failed` | 批量重试失败任务（每次最多 50 个，逐个自动重新解析；被 403 拦且过期的跳过入队等浏览器刷新；返回 `{total, processed, queued, refreshed, blocked, skipped}`） |
| POST | `/api/tasks/:id/renew` | 浏览器回填新直链（`{url, quality, fileName, referer}`）并重新入队，同时清除 `needsBrowserResolve` 等标记 |
| GET | `/api/sync` | 同步：已完成任务 + 浏览器本地记录 + 下载中 + 失败任务 `failed`（含 `needsBrowserResolve` / `resolveError`，油猴据此自动修复） |
| PUT | `/api/state` | 合并浏览器上传的本地下载记录（双向同步） |
| GET / PUT | `/api/config` | 读写运行配置 |

鉴权：请求头 `X-API-Key: <key>`（也支持 `Authorization: Bearer` 与 `?key=`）。

推送体：

```json
{
  "videoId": "409499",
  "title": "[lmsk] Claret&Promeia01 1440p",
  "quality": 2160,
  "url": "https://vdownload.hembed.com/...",
  "fileName": "[lmsk] Claret&Promeia01 1440p.mp4",
  "referer": "https://hanime1.me/"
}
```

管理页：浏览器打开 `http://nas:10093/`，填入 API Key 后可查看任务进度、取消/重试、修改配置、查看日志。

- 任务列表右上角有 **「隐藏已完成」** 按钮：一键隐藏所有 `完成` 状态的任务（走服务端 `?exclude=done`，
  不受默认 200 条截断影响），按钮会显示 `已隐藏 N 个`；开关状态记在 `localStorage`（`hanime1-nas:hideDone`），刷新保持。
- 顶部统计行始终是全量数据（`任务共 266 · 完成 257 · 失败 9 · 并发 2`）。
- 任务列表右上角另有 **「重试失败任务」** 按钮：点击后立即执行（**无二次确认**），结果以右上角 **toast 通知栏**反馈（自动消失）；
  若 NAS 被站点 403 拦截，会提示需由浏览器刷新并统计被拦个数。
- 存在「被 403 拦住的过期直链」失败任务时，任务列表上方显示提示条（数量 + 油猴 ≥5.4.0 / 自动同步记录 / 打开 hanime1 页面 的操作指引）。
- 页头有 **「安装油猴脚本」** 按钮：弹窗三步引导（装 Tampermonkey 扩展 → GitHub / jsDelivr 安装脚本 + 复制地址 → 自动带出当前服务地址与 API Key 一键复制 + 配置步骤），Esc / 点遮罩 / 关闭按钮均可关闭。
- 浏览器标签页图标（favicon）：`public/favicon.svg`（矢量，优先）+ `favicon.ico` / `favicon-32.png` / `apple-touch-icon.png`（兼容回退），蓝底白色下载箭头 + NAS 托盘 + 在线绿点。

### 油猴脚本设置

「设置 → 推送到 NAS」：开启 + NAS 地址（如 `http://192.168.1.10:10093`）+ API Key + `自动同步记录`。

- 播放页：「直链下载」右侧多出绿色「推送到下载服务」，点击即推送（不占本地带宽）
- 列表页：右下角绿色「推送到下载服务 (N)」，勾选后批量推送（逐个解析直链、串行，避免触发站点限流）
- 推送走 `GM_xmlhttpRequest`，可绕过「HTTPS 页面访问 http NAS」的混合内容限制
- 推送文件名与详情页下载完全一致（含作者前缀；标题已含分辨率时不再追加画质）

### 与下载服务双向同步

```
┌──────────────┐   POST /api/tasks（推送）      ┌──────────────┐
│  油猴脚本    │ ─────────────────────────────▶ │   NAS 服务   │
│ (浏览器)     │   PUT /api/state（本机记录）    │              │
│              │ ◀───────────────────────────── │              │
└──────────────┘   GET /api/sync（已完成/下载中） └──────────────┘
```

- **服务端 → 前端**：每 20 秒（以及推送后 4s / 12s）拉一次 `/api/sync`，
  把 NAS 上已完成的视频补进本地「已下载」记录 → 列表页卡片变灰、显示徽章、自动取消勾选
- **前端 → 服务端**：本地下载（`本地下载` 按钮）写入记录后，1.2 秒防抖把本机记录
  `PUT /api/state` 上传，服务端与任务记录合并（只增不删），换设备/换浏览器也能对账
- **多标签页**：用 `hanime1-dl:sync:v1` 短锁选主 —— 同一时刻只有一个标签页真正轮询服务端；
  任一标签页写入记录后，其余标签页靠 `storage` 事件即时刷新（不会互相覆盖）
- 合并策略：`mergeSyncedHistory` **只补缺失条目**，已存在的本地记录（文件名/时间更可信）保持不动；
  条目带 `source`（`nas` / `local` / `browser`）便于区分来源
- **过期直链自动修复**：同步拿到的 `failed` 里如果是 `HTTP 403/404/410` 且带 `videoId`，油猴会在**浏览器内**
  重新解析该视频的直链（带站点 Cookie，最可靠）→ `POST /api/tasks/:id/renew` 回填并重新入队（每个任务最多 2 次/会话，每轮最多 3 个）
- 关闭设置里的「自动同步记录」即可停止所有同步请求

### 过期直链（HTTP 410）与历史失败任务重试

**为什么失败**：推送时解析出的直链带 `secure` 签名（约 24 小时过期）。旧任务里存的就是当时的 URL，
再点「重试」拿同一个 URL 下载只会得到 `HTTP 410 Gone`（403/404 同理）。

**三种处理方式（升级后）**：

| 方式 | 操作 | 说明 |
|---|---|---|
| 单条重试 | 管理页任务行「重试」/ `POST /api/tasks/:id/retry` | 服务端按 `videoId` 重新抓取 `/download?v=`（回退 `/watch?v=`）解析新直链 → 原任务重跑（toast 反馈） |
| 批量重试 | 管理页「重试失败任务」/ `POST /api/tasks/retry-failed` | 所有 `error` 任务逐个尝试重新解析并入队；被站点 403 拦截的会跳过并计数 |
| 浏览器自动修复（**NAS 被 403 时的主要通道**） | 打开任意 hanime1 页面（油猴 ≥5.4.0 + 开启「自动同步记录」） | `/api/sync.failed` 中 `needsBrowserResolve` 或 `HTTP 403/404/410` 的任务被油猴在浏览器内重新解析 → `POST /api/tasks/:id/renew` 回填新直链并重新下载 |

- **NAS 直连常被 Cloudflare 403 拦截**（日志 `重新解析直链失败：… → HTTP 403`）：此时服务端会标记任务 `needsBrowserResolve` 并进入 **10 分钟冷却**，`retry/retry-failed` 不再用注定 410 的旧直链白试，管理页 toast/提示条会引导走浏览器自动修复；
- `HF_RESOLVE_COOKIE` 虽可传 Cookie，但 `cf_clearance` 通常绑定浏览器 IP/UA，NAS 侧往往仍 403，因此浏览器自动修复优先；
- 服务端解析逻辑与油猴一致（`data-url` / `<source>`、主版本优先、mp4 优先、`secure` 过期过滤、优先同画质）；
- 队列内部重试也判断：链接已过期或上次失败为 `HTTP 403/404/410` → 下一次 attempt 前尝试重新解析；被拦则立即结束等待浏览器；
- 旧任务没有 `videoId` 时无法自动解析（仍 410）——在播放页/列表页重新推送一次即可；
- 任务上会记录 `resolvedFrom` / `resolvedAt` / `needsBrowserResolve` / `resolveError` 便于排查。

## 测试

```bash
# 项目内初始化（只有 jsdom 为测试开发依赖；NAS 服务端零依赖）
npm i

# 全量测试：parser → dom → admin → server
npm test

# 五层总控（静态 → 单元 → 接口 → 回归 → 环境联动），产出 tests/test-report.md
npm run test:report        # 等价 bash scripts/run-tests.sh
# 也支持单独跑：
npm run test:userscript    # parser + dom + admin
npm run test:server        # tests/server.test.js
bash scripts/test-userscript.sh --unit | --functional | --regression | --static | --gen-points
bash scripts/test-server.sh --static | --all

# 测试点矩阵：tests/test-points.md（新增需求 / 修 Bug 先补表再写用例）
```

| 测试文件 | 用例 | 覆盖范围 |
|---|---|---|
| `tests/parser.test.js` | 72 | 直链解析、最高画质选择、版本变体、过期判断、样本时效性守护、标题清洗与「按配置取标题/回退」、**从详情页 HTML 解析标题（含实体解码/作者）**、**作者前缀补全**、**分辨率去重**、**推送 payload/地址规范化**、设置范围校正（含标题来源白名单/推送配置/**缓存时长·请求间隔·记录上限**）、下载记录去重/淘汰、**勾选状态 LWW 合并（同刻取消优先/脏数据丢弃/不设过期与上限）**、进度百分比、元数据、边界用例 |
| `tests/dom.test.js` | 77 | 三个页面的按钮注入与位置、静默下载（`saveAs=false`）、文件名与**三种标题来源切换/补作者/分辨率去重/旧设置迁移/列表页用详情页标题与回退**、进度回写、失败与取消、过期重解析、队列/并发/出队、**封面控件布局与勾选/不跳转（含 22px 尺寸断言）**、勾选批量下载、已下载变灰、**勾选记忆（写入/墓碑/刷新恢复/多标签页合并与 storage 同步/已下载不恢复/下载完成自动取消/全选持久化）**、通知栏与重试、**右下角「本地下载 / 推送到下载服务 / 设置」（播放页/下载页只有设置）+ 全量设置项保存/回显/恢复默认**、**多标签页锁与跨页同步**、**推送下载服务（隐藏/单条/批量/失败/设置）+ 双向同步（服务端记录回填变灰/多标签页选主/本地记录回传）+ 过期直链 410 自动修复（自动解析→renew 回填 / 非 410 不触发 / needsBrowserResolve 无 410 也触发）**、懒加载、幂等、无 `GM_download` 兜底 |
| `tests/admin.test.js` | 4 | 管理页 UI（jsdom）：重试失败任务 → **toast 通知栏（无 alert/confirm）** + blocked 统计；`needsBrowserResolve` 提示条显隐；**「安装油猴脚本」弹窗**（链接来自配置、服务地址=origin、API Key 显示、Esc/遮罩关闭、未填 Key 提示、复制按钮回退 prompt） |
| `tests/server.test.js` | 33 | 配置与**超时策略**（含默认 userscript 安装 URL）、工具函数、API Key、任务存储/恢复/淘汰/**exclude 排除状态（先过滤再截断）**、ffmpeg 参数（清元数据/裁剪）、`touchNow`、**直链重新解析（候选/画质/过期/m3u8 偏好/下载页回退播放页/人机验证报错/可关闭/403 标记 blocked）**、队列（成功/重试/失败/取消/并发）、**HTTP API 端到端**（推送→下载→落盘→文件时间重置、鉴权、去重、**exclude 隐藏已完成 + hidden 计数 + 管理页按钮**、**过期直链 410 端到端（retry 自动换链 / retry-failed 批量 / renew 回填 / sync.failed / 鉴权）**、**403 拦截端到端（blocked/冷却/needsBrowserResolve/不入队/renew 清理）**、**管理页安装引导 + toast + 提示条 + HF_USERSCRIPT_URL 覆盖**、**favicon.svg + favicon.ico + index 图标声明**、配置读写、删除） |

测试基于 `tests/fixtures/` 下**脱敏后的固定样本**（**不依赖** `Sample/` 目录）：
`watch-100001/100002`、`download-100001/100002`、`search-latest-release/upload`、`home`。
样本的来源与脱敏规则（视频 ID、标题、直链域名、签名、广告外链均已替换）见
[`tests/fixtures/README.md`](tests/fixtures/README.md)。

## 许可

见 [LICENSE](LICENSE)。

