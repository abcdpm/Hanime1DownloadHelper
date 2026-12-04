#!/bin/sh
# ==========================================================
# 构建 Docker 镜像并推送到 Docker Hub（双标签：<版本号> + latest）
#
# 用法:
#   ./build-and-push.sh                  # 使用 .env / 默认值
#   ./build-and-push.sh 1.1.0            # 指定版本号（写回 .env）
#   ./build-and-push.sh 1.1.0 myuser     # 指定 [版本号] [DockerHub 用户名]
#
# 部署:
#   docker compose pull && docker compose up -d
# ==========================================================
set -eu

cd "$(dirname "$0")"

DEFAULT_USER="llllalex"
DEFAULT_TAG="1.0.0"
IMAGE_NAME="hanime1-download-server"

ENV_USER="${DOCKERHUB_USER:-}"
ENV_TAG="${IMAGE_TAG:-}"
FILE_USER=""
FILE_TAG=""
if [ -f .env ]; then
    FILE_USER=$(sed -n 's/^DOCKERHUB_USER=//p' .env | head -1 | tr -d "\"' ")
    FILE_TAG=$(sed -n 's/^IMAGE_TAG=//p' .env | head -1 | tr -d "\"' ")
fi

USER_NAME="${2:-${ENV_USER:-${FILE_USER:-$DEFAULT_USER}}}"
TAG="${1:-${ENV_TAG:-${FILE_TAG:-$DEFAULT_TAG}}}"

command -v docker >/dev/null 2>&1 || {
    echo "错误: 未找到 docker，请先安装 Docker"
    exit 1
}

IMAGE="$USER_NAME/$IMAGE_NAME"
PLATFORM_ARGS=""
[ -n "${BUILD_PLATFORM:-}" ] && PLATFORM_ARGS="--platform $BUILD_PLATFORM"

# 构建镜像源（中国大陆速度优先，默认清华 TUNA + npmmirror；可用同名环境变量覆盖）
APT_MIRROR="${APT_MIRROR:-mirrors.tuna.tsinghua.edu.cn}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"
BASE_IMAGE="${BASE_IMAGE:-node:20-bookworm-slim}"

echo "==> 构建镜像: $IMAGE:$TAG 与 $IMAGE:latest"
echo "    基础镜像: $BASE_IMAGE | apt 源: $APT_MIRROR | npm 源: $NPM_REGISTRY"
# shellcheck disable=SC2086
docker build $PLATFORM_ARGS \
    --build-arg APP_VERSION="$TAG" \
    --build-arg BASE_IMAGE="$BASE_IMAGE" \
    --build-arg APT_MIRROR="$APT_MIRROR" \
    --build-arg NPM_REGISTRY="$NPM_REGISTRY" \
    -t "$IMAGE:$TAG" -t "$IMAGE:latest" .

if ! grep -q "index.docker.io" "$HOME/.docker/config.json" 2>/dev/null; then
    echo "==> 未检测到 Docker Hub 登录态，请按提示登录"
    docker login
fi

echo "==> 推送 $IMAGE:$TAG"
docker push "$IMAGE:$TAG"
if [ "$TAG" != "latest" ]; then
    echo "==> 推送 $IMAGE:latest"
    docker push "$IMAGE:latest"
fi

{
    echo "DOCKERHUB_USER=$USER_NAME"
    echo "IMAGE_TAG=$TAG"
} > .env
echo "==> 已写入 .env: DOCKERHUB_USER=$USER_NAME, IMAGE_TAG=$TAG"

echo ""
echo "完成！已推送: $IMAGE:$TAG 与 $IMAGE:latest"
echo "  部署: docker compose pull && docker compose up -d"
echo "  API Key: docker logs hanime1-download-server  （或 ./data/api-key.txt）"
