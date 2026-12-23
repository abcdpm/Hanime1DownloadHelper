# 测试点清单（Test Points）

> 维护方式：新增需求 / 修 Bug 时先补本表，再写用例；用例与测试点一一对应。
> 用例位置：`tests/parser.test.js`（解析层）、`tests/dom.test.js`（油猴脚本 jsdom）、`tests/admin.test.js`（管理页 jsdom）、`tests/server.test.js`（NAS 服务单元 + HTTP 端到端）。

## 1. 需求 / Bug 覆盖矩阵

| 编号 | 来源 | 类型 | 测试点描述 | 预期结果 | 用例位置 | 状态 |
|---|---|---|---|---|---|---|
| TP-001 | 基础解析 | 正向 | 解析最高画质直链（多种官网页变体） | 选主版本最高画质 | parser.test.js / dom.test.js | 已实现 |
| TP-002 | 基础解析 | 边界 | 标题含分辨率 / 已有作者 / 非法文件名 | 不重复加分辨率、不重复作者、清理非法字符 | parser.test.js / dom.test.js | 已实现 |
| TP-003 | 推送 NAS | 正向 | 播放页推送 / 列表页批量推送（逐个解析直链） | POST /api/tasks 携带新直链 | dom.test.js / server.test.js | 已实现 |
| TP-004 | 推送 NAS | 异常 | 推送失败（HTTP 500）/ 未配置时隐藏入口 | 按钮变红提示、入口隐藏 | dom.test.js | 已实现 |
| TP-005 | 双向同步 | 正向 | 服务端完成任务 → 本地记录补全 → 卡片变灰 | `source: nas`，`已下载` 徽章 | dom.test.js / server.test.js | 已实现 |
| TP-006 | 双向同步 | 并发 | 多标签页同步锁：其它标签页持锁时不重复请求 | 无 `/api/sync` 请求 | dom.test.js | 已实现 |
| TP-007 | 双向同步 | 正向 | 本地下载记录回传 `PUT /api/state`（只增不删） | 服务端合并，返回 added/total | server.test.js / dom.test.js | 已实现 |
| TP-010 | 设置 | 正向 | 全量设置项（含 cacheTTL/requestGap/historyLimit）保存 / 回显 / 恢复默认 | localStorage 持久化且换算正确 | parser.test.js / dom.test.js | 已实现 |
| TP-011 | 设置 | 边界 | 设置范围校正（并发 1~16、间隔倒序交换、缓存 1~1440 分钟等） | 超界被夹取，非法回退默认 | parser.test.js | 已实现 |
| TP-020 | 勾选记忆 | 正向 | 勾选写入 localStorage，刷新后恢复（计数/按钮同步） | `hanime1-dl:checked:v1` 生效 | parser.test.js / dom.test.js | 已实现 |
| TP-021 | 勾选记忆 | 边界 | 取消勾选写墓碑，刷新不复活；同刻取消优先 | LWW 合并规则 | parser.test.js / dom.test.js | 已实现 |
| TP-022 | 勾选记忆 | 并发 | 多标签页合并写不互相覆盖；`storage` 事件即时同步 | 两条记录并存 / 本页勾选同步 | dom.test.js | 已实现 |
| TP-023 | 勾选记忆 | 异常 | 已下载卡片不恢复（并落墓碑）；下载完成/全选/取消全选自动持久化 | 刷新后状态一致 | dom.test.js | 已实现 |
| TP-030 | 管理页 | 正向 | `exclude=done` 隐藏已完成 + `hidden` 计数 + 本地记忆 | 列表不含 done、按钮显示隐藏数 | server.test.js（+ admin.test.js 隐藏开关） | 已实现 |
| TP-031 | 管理页 | 异常 | 非法 `exclude` 值被忽略；`limit` 上限 2000 | 不误过滤 | server.test.js | 已实现 |
| TP-040 | favicon | 正向 | `favicon.svg` / `favicon.ico` 可访问且类型正确；index 声明 rel=icon | 200 + 正确 Content-Type | server.test.js | 已实现 |
| TP-050 | 过期直链 | 正向 | 410 后 retry / retry-failed 自动重新解析新直链并成功下载 | 任务 done、`resolvedFrom` 记录 | server.test.js（假站端到端） | 已实现 |
| TP-051 | 过期直链 | 异常 | 解析页是人机验证 / 两页 403 → 标记 `blocked` / `needsBrowserResolve` | 错误带 blocked，任务带标记 | server.test.js | 已实现 |
| TP-052 | 过期直链 | 异常 | 站点 403 拦截：retry/retry-failed 不再用旧链白试、冷却期内不再打站点 | 不入队、siteHits 不增长 | server.test.js | 已实现 |
| TP-053 | 过期直链 | 正向 | 被拦任务进入 `sync.failed`（带 needsBrowserResolve）；油猴自动解析并 `renew` 回填 → 成功 | renew 携带新直链/画质/文件名 | dom.test.js / server.test.js | 已实现 |
| TP-054 | 过期直链 | 边界 | `renew` 非法 URL 400 / 不存在 404 / 进行中 409；完成后清标记 | 校验与状态正确 | server.test.js | 已实现 |
| TP-055 | 过期直链 | 回归 | 非 403/404/410 且未标记的失败不触发自动 renew | 无 renew 请求 | dom.test.js | 已实现 |
| TP-060 | 管理页 UI | 正向 | 「重试失败任务」点击 → 走 toast 通知栏（无 alert/confirm），展示 blocked 结果 | POST 调用 + toast 文案 | admin.test.js | 已实现 |
| TP-061 | 管理页 UI | 正向 | 存在 needsBrowserResolve 任务显示提示条；普通失败隐藏 | 文案含数量/版本/操作说明 | admin.test.js | 已实现 |
| TP-062 | 安装引导 | 正向 | 页头「安装油猴脚本」→ 弹窗：两安装链接来自配置、服务地址=origin、API Key 显示、Esc/遮罩关闭 | href/文本/隐藏态正确 | admin.test.js / server.test.js | 已实现 |
| TP-063 | 安装引导 | 边界 | 未填 Key 点复制 → warn toast；复制地址在无 Clipboard 时回退 prompt | 提示/回退生效 | admin.test.js | 已实现 |
| TP-064 | 安装引导 | 异常 | `HF_USERSCRIPT_URL` / `HF_USERSCRIPT_MIRROR_URL` 覆盖生效 | /api/config 返回覆盖值 | server.test.js | 已实现 |
| TP-070 | 构建发布 | 环境 | `build-and-push.sh` 100755、`--dry-run` 不改 `.env`、`.env` 忽略、compose 无 `:latest` | 全部断言通过 | scripts/run-tests.sh（L5） | 已实现 |
| TP-071 | Dockerfile | 环境 | `# syntax` / 版本锁定 / TZ / LABEL / `--chmod=0755` / hadolint | dockerfile-check 0 FAIL + hadolint 通过 | scripts/run-tests.sh（L1） | 已实现 |

## 2. 覆盖维度自检

- [x] 正向路径
- [x] 参数 / 边界（空值、极大值、非法类型、倒序）
- [x] 异常 / 鉴权（401/400/404/409/410/403、人机验证、冷却）
- [x] 前后端联动（/api/sync、/api/tasks/:id/renew、/api/state 契约与 UI 反馈）
- [x] 安全 / 环境（`.env` 忽略与去敏、compose 版本锁定、shell 语法、镜像静态检查）
