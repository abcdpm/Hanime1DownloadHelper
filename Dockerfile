# syntax=docker/dockerfile:1
# ==========================================================
# Hanime1 NAS 下载服务镜像（构建上下文 = 仓库根目录）
# 构建并推送:  ./build-and-push.sh   （Windows: build-and-push.bat）
# 本地构建:    docker build -t hanime1-download-server:dev .
#
# 中国大陆构建速度优先：默认使用清华 TUNA 源（apt）+ npmmirror（npm）。
# 换源：--build-arg APT_MIRROR=mirrors.aliyun.com
# 基础镜像加速：--build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:20.20.2-bookworm-slim
# ==========================================================
ARG BASE_IMAGE=node:20.20.2-bookworm-slim
FROM ${BASE_IMAGE}

# 构建期镜像源（可由 build-and-push.sh/.bat 或 --build-arg 覆盖）
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG NPM_REGISTRY=https://registry.npmmirror.com

WORKDIR /app

# 视频处理依赖：ffmpeg/ffprobe（重封装、去元数据广告、可选裁剪）
# 说明：.bat 参考脚本用的 exiftool 在 Linux 下可用 ffmpeg 的 -map_metadata -1 等效清空，
#       文件时间由 fs.utimes 重置为当前系统时间，故不再额外安装 exiftool。
# apt 换源：bookworm 用 deb822（/etc/apt/sources.list.d/debian.sources），兼容旧版 sources.list；
#           只替换主机名，deb.debian.org/debian-security → <镜像站>/debian-security。
RUN set -eux; \
    for f in /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list; do \
        if [ -f "$f" ]; then \
            sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" "$f"; \
        fi; \
    done; \
    apt-get update; \
    apt-get install -y --no-install-recommends ffmpeg ca-certificates; \
    rm -rf /var/lib/apt/lists/*

COPY server/package.json server/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund --registry="${NPM_REGISTRY}"

COPY server/server.js ./
COPY server/src ./src
COPY server/public ./public
COPY --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/entrypoint.sh

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    HF_HOST=0.0.0.0 \
    HF_PORT=8787 \
    HF_DATA_DIR=/app/data \
    HF_DOWNLOAD_DIR=/app/downloads

VOLUME ["/app/data", "/app/downloads"]
EXPOSE 8787

ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
LABEL org.opencontainers.image.title="Hanime1 NAS 下载服务" \
      org.opencontainers.image.description="油猴脚本推送直链 → NAS 服务下载 → ffmpeg 清广告元数据 → 文件时间重置" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.source="https://github.com/abcdpm/Hanime1DownloadHelper" \
      org.opencontainers.image.revision="unknown"

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.HF_PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
