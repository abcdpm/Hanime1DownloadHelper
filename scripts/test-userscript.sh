#!/usr/bin/env bash
# 油猴用户脚本测试：解析层 + DOM 集成 + 管理页 UI（需要 jsdom，缺失时对应套件自动跳过）
# 用法: scripts/test-userscript.sh [--static|--unit|--functional|--regression|--all|--gen-points|-h]
# 退出码: 0 全通过 / 1 有失败 / 2 参数错误
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
MODE="${1:---all}"

case "$MODE" in
  -h|--help) sed -n '2,4p' "$0"; exit 0 ;;
  --gen-points)
    if [ ! -f tests/test-points.md ]; then
      printf '# 测试点清单（Test Points）\n\n> 执行前按改动范围补充；用例见 tests/*.test.js\n' > tests/test-points.md
      echo "已生成 tests/test-points.md"
    else
      echo "tests/test-points.md 已存在"
    fi
    exit 0 ;;
  --static|--unit|--functional|--regression|--all) ;;
  *) echo "未知参数: $MODE（可用: --static --unit --functional --regression --gen-points）" >&2; exit 2 ;;
esac

FAIL=0
run() { echo "==> $*"; "$@" || FAIL=1; }

if [ "$MODE" = "--static" ]; then
  run node --check hanime1-download-helper.user.js
  run node --check tests/parser.test.js
  run node --check tests/dom.test.js
  run node --check tests/admin.test.js
  exit "$FAIL"
fi

[ "$MODE" = "--unit" ] || [ "$MODE" = "--all" ] || [ "$MODE" = "--regression" ] && run node tests/parser.test.js
case "$MODE" in
  --functional|--regression|--all)
    run node tests/dom.test.js
    run node tests/admin.test.js ;;
esac
exit "$FAIL"
