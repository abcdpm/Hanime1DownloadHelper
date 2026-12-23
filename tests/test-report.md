# 测试执行报告

- 时间：2026-12-23 22:29:11
- 分支/提交：main @ a892e9e

| 层 | 命令 | 结果 | 耗时 | 备注 |
|---|---|---|---|---|
| L1 | `静态与配置` | 通过 | 2s | bash -n / node --check / JSON 校验 / dockerfile-check / hadolint |
| L2 | `单元测试（解析层）` | 通过 | 0s | tests/parser.test.js |
| L3 | `功能/接口（NAS 服务）` | 通过 | 11s | tests/server.test.js（含 HTTP 端到端） |
| L4 | `回归（用户脚本 + 管理页）` | 通过 | 19s | tests/dom.test.js + tests/admin.test.js（jsdom 缺失时自动跳过） |
| L5 | `环境与联动` | 通过 | 0s | .env 忽略 / dockerignore / 100755 / dry-run 不写 .env / compose 校验 |

**汇总**：通过 5 · 失败 0 · 跳过 0

## 剩余风险
- 真实 hanime1 / Cloudflare 403 行为、Tampermonkey 安装拦截需在实机验证（单测用本地假站与 jsdom 模拟）。
- jsdom 中 navigator.clipboard 不可用时复制会退化为 prompt（测试已覆盖 fallback）。
- 镜像构建与双标签推送需在可访问 Docker Hub 的机器执行；本轮只做了 dry-run 与静态校验。
