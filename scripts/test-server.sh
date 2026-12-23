#!/usr/bin/env bash
# NAS 下载服务测试（单元 + HTTP 端到端，套件为 tests/server.test.js）
# 用法: scripts/test-server.sh [--static|--unit|--functional|--regression|--all|--gen-points|-h]
# 退出码: 0 全通过 / 1 有失败 / 2 参数错误
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
MODE="${1:---all}"

case "$MODE" in
  -h|--help) sed -n '2,4p' "$0"; exit 0 ;;
  --gen-points)
    [ -f tests/test-points.md ] || printf '# 测试点清单（Test Points）\n' > tests/test-points.md
    echo "tests/test-points.md 就绪"
    exit 0 ;;
  --static)
    FAIL=0
    node --check server/server.js || FAIL=1
    for f in server/src/*.js; do node --check "$f" || FAIL=1; done
    node --check server/public/app.js || FAIL=1
    exit "$FAIL" ;;
  --unit|--functional|--regression|--all)
    echo "==> node tests/server.test.js"
    node tests/server.test.js; exit $? ;;
  *) echo "未知参数: $MODE" >&2; exit 2 ;;
esac
