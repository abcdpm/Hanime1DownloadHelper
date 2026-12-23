#!/bin/sh
# 容器入口：支持 PUID / PGID 指定文件归属（linuxserver.io 风格）
set -e

PUID=${PUID:-1000}
PGID=${PGID:-100}

if [ "$(id -u)" = "0" ]; then
    groupmod -o -g "$PGID" node 2>/dev/null || true
    usermod  -o -u "$PUID" -g "$PGID" node 2>/dev/null || true

    mkdir -p /app/data /app/downloads
    chown -R "$PUID:$PGID" /app/data /app/downloads

    exec su -s /bin/sh -c 'exec node /app/server.js' node
fi

exec node /app/server.js
