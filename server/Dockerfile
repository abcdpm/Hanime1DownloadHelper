# ==========================================================
# Hanime1 NAS 下载服务镜像
# 构建并推送:  ./build-and-push.sh   （Windows: build-and-push.bat）
# 本地构建:    docker compose up -d --build
# ==========================================================
FROM node:20-bookworm-slim

WORKDIR /app

# 视频处理依赖：ffmpeg/ffprobe（重封装、去元数据广告、可选裁剪）
# 说明：.bat 参考脚本用的 exiftool 在 Linux 下可用 ffmpeg 的 -map_metadata -1 等效清空，
#       文件时间由 fs.utimes 重置为当前系统时间，故不再额外安装 exiftool。
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js ./
COPY src ./src
COPY public ./public
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/entrypoint.sh \
    && chmod +x /usr/local/bin/entrypoint.sh

ENV HF_HOST=0.0.0.0 \
    HF_PORT=8787 \
    HF_DATA_DIR=/app/data \
    HF_DOWNLOAD_DIR=/app/downloads \
    NODE_ENV=production

VOLUME ["/app/data", "/app/downloads"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.HF_PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
