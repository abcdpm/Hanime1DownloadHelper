#!/usr/bin/env bash
# =====================================================================
# run-tests.sh —— 测试闭环总控（5 层 + 报告落盘 tests/test-report.md）
# L1 静态与配置 → L2 单元 → L3 功能/接口 → L4 回归（用户脚本/管理页）→ L5 环境与联动
# 用法: bash scripts/run-tests.sh [--report <path>] [--skip-env]
# 退出码: 0 全绿 ｜ 1 有失败层 ｜ 2 参数错误
# =====================================================================
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
REPORT="tests/test-report.md"
SKIP_ENV=0
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-env) SKIP_ENV=1 ;;
    --report) shift; REPORT="${1:-tests/test-report.md}" ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "[error] 未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done
mkdir -p "$(dirname "$REPORT")"

PASS=0; FAILED=0; SKIPPED=0
{
  echo "# 测试执行报告"
  echo
  echo "- 时间：$(date '+%Y-%m-%d %H:%M:%S')"
  if git rev-parse --abbrev-ref HEAD >/dev/null 2>&1; then
    echo "- 分支/提交：$(git rev-parse --abbrev-ref HEAD) @ $(git rev-parse --short HEAD 2>/dev/null)"
  fi
  echo
  echo "| 层 | 命令 | 结果 | 耗时 | 备注 |"
  echo "|---|---|---|---|---|"
} > "$REPORT"

layer() {
  local id="$1" name="$2" cmd="$3" note="${4:-}"
  local t0 rc dur out
  t0=$(date +%s)
  echo "[loop] ===== [$id $name] ====="
  out=$(bash -c "$cmd" 2>&1); rc=$?
  dur=$(( $(date +%s) - t0 ))
  if [ "$rc" -eq 0 ]; then
    PASS=$((PASS + 1))
    echo "| $id | \`$name\` | 通过 | ${dur}s | $note |" >> "$REPORT"
    echo "[ ok ] $id $name (${dur}s)"
  elif [ "$rc" -eq 3 ]; then
    SKIPPED=$((SKIPPED + 1))
    echo "| $id | \`$name\` | 跳过 | ${dur}s | $note |" >> "$REPORT"
    echo "[skip] $id $name（$note）"
  else
    FAILED=$((FAILED + 1))
    echo "| $id | \`$name\` | 失败 | ${dur}s | $note（exit=$rc） |" >> "$REPORT"
    echo "[fail] $id $name (exit=$rc)"
    echo "$out" | tail -n 18 | sed 's/^/    /'
  fi
}

layer "L1" "静态与配置" '
set -e
bash -n scripts/run-tests.sh scripts/test-userscript.sh scripts/test-server.sh server/build-and-push.sh server/entrypoint.sh
node --check hanime1-download-helper.user.js
for f in tests/parser.test.js tests/dom.test.js tests/admin.test.js tests/server.test.js server/server.js server/src/*.js server/public/app.js; do node --check "$f"; done
node -e "for (const p of [\"package.json\",\"server/package.json\",\"server/.vscode/tasks.json\",\"server/.vscode/settings.json\"]) JSON.parse(require(\"fs\").readFileSync(p,\"utf8\"));"
bash /workspace/documents/tooling/dockerfile-check.sh server >/dev/null
if docker image inspect hadolint/hadolint:2.12.0 >/dev/null 2>&1; then
  bash /workspace/documents/tooling/run-hadolint.sh server /workspace/documents/tooling/.hadolint.yaml >/dev/null
fi
' 'bash -n / node --check / JSON 校验 / dockerfile-check / hadolint'

layer "L2" "单元测试（解析层）" 'node tests/parser.test.js' 'tests/parser.test.js'

layer "L3" "功能/接口（NAS 服务）" 'node tests/server.test.js' 'tests/server.test.js（含 HTTP 端到端）'

layer "L4" "回归（用户脚本 + 管理页）" 'node tests/dom.test.js && node tests/admin.test.js' 'tests/dom.test.js + tests/admin.test.js（jsdom 缺失时自动跳过）'

if [ "$SKIP_ENV" -eq 1 ]; then
  SKIPPED=$((SKIPPED + 1))
  echo "| L5 | \`环境与联动\` | 跳过 | 0s | --skip-env |" >> "$REPORT"
else
  layer "L5" "环境与联动" '
set -e
git check-ignore -q server/.env
grep -qxF ".env" server/.dockerignore
grep -qxF "!.env.example" server/.dockerignore
MODE_LINE="$(git ls-files -s server/build-and-push.sh | cut -d" " -f1)"
[ "$MODE_LINE" = "100755" ]
BEFORE="$(sha256sum server/.env | cut -d" " -f1)"
(cd server && ./build-and-push.sh --dry-run >/dev/null)
AFTER="$(sha256sum server/.env | cut -d" " -f1)"
[ "$BEFORE" = "$AFTER" ]
grep -qE "^VERSION=[0-9]+\.[0-9]+\.[0-9]+$" server/.env.example
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  (cd server && docker compose config -q)
  if (cd server && docker compose config --images 2>/dev/null | grep -q ":latest$"); then
    echo "compose 镜像仍为 :latest" >&2
    exit 1
  fi
fi
' '.env 忽略 / dockerignore / 100755 / dry-run 不写 .env / compose 校验'
fi

{
  echo
  echo "**汇总**：通过 $PASS · 失败 $FAILED · 跳过 $SKIPPED"
  echo
  echo "## 剩余风险"
  echo "- 真实 hanime1 / Cloudflare 403 行为、Tampermonkey 安装拦截需在实机验证（单测用本地假站与 jsdom 模拟）。"
  echo "- jsdom 中 navigator.clipboard 不可用时复制会退化为 prompt（测试已覆盖 fallback）。"
  echo "- 镜像构建与双标签推送需在可访问 Docker Hub 的机器执行；本轮只做了 dry-run 与静态校验。"
} >> "$REPORT"

echo "[loop] 结果：通过 $PASS · 失败 $FAILED · 跳过 $SKIPPED ｜ 报告: $REPORT"
[ "$FAILED" -eq 0 ]
