# 测试固定样本（脱敏）

回归测试使用的 HTML 快照，**不再依赖仓库里的 `Sample/` 目录**。

## 来源与脱敏规则

这些文件按 Hanime1 真实页面的 DOM 结构整理/裁剪而来，仅保留脚本与测试用到的结构，
并做了完整脱敏：

| 项目 | 真实值 | 样本中的值 |
|---|---|---|
| 视频 ID | 4xxxxx | `100001` / `100002`（详情页）、`100101+` / `100111+`（搜索页）、`100201+`（首页） |
| 标题 | 真实作品名 | `サンプル作品 A` / `サンプル作品 B (Animation/Ver.2)` / `サンプル作品 01…` |
| 作者 | 真实作者名 | `SampleMaker` / `SampleArtist` |
| 直链域名 | 站点视频 CDN | `vdownload.example.invalid` |
| 图片域名 | 站点图片 CDN | `cdn.example.invalid` |
| 广告外链 | 站点广告商链接 | `ads.example.invalid` |
| `secure` 签名 | 真实签名串 | `fixture-token-*`（**保留真实的时间戳格式**，用于过期判断测试；时间戳统一为 `4102444800/4102444801` 等远期值，避免样本随时间失效） |
| 站点脚本 / 统计 / CSRF / 用户 ID / 评论 / 推荐位 | 存在 | 已全部移除 |

## 文件说明

| 文件 | 对应真实页面 | 关键结构 |
|---|---|---|
| `watch-100001.html` | `/watch?v=…`（最高 1080p） | `#player` 内 3 个 `<source>`，顺序为 720→480→1080（故意不做降序）；`#video-artist-name` 为 `SampleMaker`（已含在标题中，验证不重复加前缀） |
| `watch-100002.html` | `/watch?v=…`（最高 2160p + 变体） | 4 个 `<source>`；`.variation-switcher-bar` 提供「版本 A / 版本 B」；`<title>` / `og:title` / `#shareBtn-title` 三者**互不相同**（分别带/不带品牌前缀与集数），用于测试「标题来源」配置；`#video-artist-name` 为 `SampleMaker`（已含在标题中） |
| `watch-100499.html` | `/watch?v=…`（409499 场景） | 与真实页面一致：`#shareBtn-title` / `<title>` / `og:title` **都带** `[lmsk]` 前缀，标题里写的是 `1440p` 而实际最高画质 2160p，用于验证「标题已含分辨率时不再追加画质」与「作者不重复加前缀」 |
| `download-100001.html` | `/download?v=…`（单版本） | 1 张 `.download-table`，3 行（1080/720/480） |
| `download-100002.html` | `/download?v=…`（多版本） | 2 张 `.download-table`：主版本 + `-v1-` 变体，各 4 行 |
| `search-latest-release.html` | `/search?sort=最新上市` | 8 张 `.video-item-container`，其中 2 张为广告外链 |
| `search-latest-upload.html` | `/search?sort=最新上傳` | 同上，视频 ID 为 `100111-100116` |
| `home.html` | 首页 | 12 张视频卡片 |

> 若站点改版导致选择器变化，请同步更新这些样本与对应测试；样本中的类是脚本真实依赖的
> 契约（`#player source[size]`、`.download-table a[data-url]`、`.video-item-container`、
> `.video-buttons-wrapper`、`#downloadBtn` 等）。
