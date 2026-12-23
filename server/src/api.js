'use strict';
/**
 * HTTP API + 极简 Web 管理页
 *   GET    /api/health           健康检查（无需鉴权）
 *   GET    /api/tasks            任务列表 + 统计
 *   POST   /api/tasks            新建任务（支持单条或数组）
 *   GET    /api/tasks/:id        任务详情
 *   DELETE /api/tasks/:id        取消任务（?remove=1 同时删除记录）
 *   POST   /api/tasks/:id/retry  重试
 *   GET    /api/logs             运行日志
 *   GET    /api/sync             同步：服务端已完成任务 + 浏览器本地记录（油猴脚本回填用）
 *   PUT    /api/state            合并浏览器上传的本地下载记录（双向同步）
 *   GET    /api/config           配置快照（不含 API Key）
 *   PUT    /api/config           修改配置
 *   GET    /                     管理页面
 */
const fs = require('fs');
const path = require('path');
const { readJsonBody, safeFileName, ensureMp4, buildFileName, randomId, nowIso } = require('./util');
const { isUrlFresh } = require('./resolver');

const VERSION = require('../package.json').version;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const ACTIVE_STATUS = ['queued', 'downloading', 'processing'];

function sendJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
}

/** 校验并规范化推送内容（油猴脚本推送的直接直链） */
function buildTaskRecord(input) {
    const payload = input || {};
    const url = String(payload.url || '').trim();
    const err = new Error('直链地址不合法');
    err.status = 400;
    if (!/^https?:\/\//i.test(url)) throw err;

    const title = String(payload.title || '').trim() || ('video_' + (payload.videoId || randomId('')));
    const quality = parseInt(payload.quality, 10) || 0;
    const fileName = payload.fileName
        ? ensureMp4(safeFileName(payload.fileName))
        : buildFileName(title, quality);

    return {
        id: randomId('t'),
        videoId: String(payload.videoId || '').trim(),
        title: title,
        url: url,
        quality: quality,
        referer: String(payload.referer || '').trim(),
        fileName: fileName,
        source: String(payload.source || 'userscript').slice(0, 40),
        createdAt: nowIso(),
    };
}

function createHandler(ctx) {
    const { config, store, queue, logger, keys, state } = ctx;

    return async function handler(req, res) {
        const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
        const pathname = url.pathname;

        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, Authorization');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('Access-Control-Max-Age', '86400');

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }

        // ---------- 静态页面 ----------
        if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
            try {
                const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'));
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length });
                res.end(html);
            } catch (err) {
                res.writeHead(500);
                res.end('index.html 缺失');
            }
            return;
        }

        // 只暴露 public 目录下的白名单静态文件
        const staticMap = {
            '/app.js': 'application/javascript; charset=utf-8',
            '/style.css': 'text/css; charset=utf-8',
            '/favicon.svg': 'image/svg+xml; charset=utf-8',
            '/favicon.ico': 'image/x-icon',
            '/favicon-32.png': 'image/png',
            '/apple-touch-icon.png': 'image/png',
        };
        if (req.method === 'GET' && staticMap[pathname]) {
            const isIcon = /^\/(favicon|apple-touch-icon)/.test(pathname);
            try {
                const buf = fs.readFileSync(path.join(PUBLIC_DIR, path.basename(pathname)));
                const headers = { 'Content-Type': staticMap[pathname], 'Content-Length': buf.length };
                if (isIcon) headers['Cache-Control'] = 'public, max-age=86400';
                res.writeHead(200, headers);
                res.end(buf);
            } catch (err) {
                if (isIcon) {
                    res.writeHead(204);
                    res.end();
                } else {
                    res.writeHead(404);
                    res.end('Not Found');
                }
            }
            return;
        }

        // ---------- 健康检查（无需鉴权） ----------
        if (pathname === '/api/health') {
            sendJson(res, 200, {
                ok: true,
                version: VERSION,
                stats: store.stats(),
                concurrency: config.get('concurrency'),
                time: nowIso(),
            });
            return;
        }

        if (!pathname.startsWith('/api/')) {
            res.writeHead(404);
            res.end('Not Found');
            return;
        }

        // ---------- 鉴权 ----------
        const headerKey = req.headers['x-api-key'] ||
            String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const provided = String(headerKey || url.searchParams.get('key') || '');
        if (!keys.verify(provided)) {
            sendJson(res, 401, { error: 'API Key 无效（请求头 X-API-Key）' });
            return;
        }

        try {
            // ---------- 任务列表 ----------
            if (req.method === 'GET' && pathname === '/api/tasks') {
                const status = url.searchParams.get('status') || '';
                const allowedStatus = ['queued', 'downloading', 'processing', 'done', 'error', 'cancelled'];
                const exclude = String(url.searchParams.get('exclude') || '')
                    .split(',')
                    .map((s) => s.trim())
                    .filter((s) => allowedStatus.indexOf(s) !== -1);
                const limitParam = parseInt(url.searchParams.get('limit'), 10);
                const limit = Math.min(2000, Math.max(1, isNaN(limitParam) ? 200 : limitParam));

                const tasks = store.list({ status, exclude, limit });
                const hidden = exclude.length ? store.count({ status }) - store.count({ status, exclude }) : 0;
                sendJson(res, 200, { tasks, stats: store.stats(), hidden, limit });
                return;
            }

            // ---------- 新建任务 ----------
            if (req.method === 'POST' && pathname === '/api/tasks') {
                const body = await readJsonBody(req);
                const inputs = Array.isArray(body) ? body : (Array.isArray(body.tasks) ? body.tasks : [body]);
                if (!inputs.length || inputs.length > 100) {
                    sendJson(res, 400, { error: '单次最多推送 100 个任务' });
                    return;
                }

                const created = [];
                const skipped = [];
                inputs.forEach((input) => {
                    const record = buildTaskRecord(input);
                    const duplicate = store.list({ limit: 5000 }).find((task) =>
                        task.url === record.url && ['error', 'cancelled'].indexOf(task.status) === -1);
                    if (duplicate) {
                        skipped.push({ id: duplicate.id, url: duplicate.url, reason: 'duplicate' });
                        return;
                    }
                    store.add(record);
                    queue.enqueue(record);
                    created.push(record.id);
                    logger.info('收到推送: ' + record.title + '（' + record.fileName + '）');
                });

                sendJson(res, 200, { ok: true, created, skipped });
                return;
            }

            // ---------- 批量重试失败任务（逐条重新解析过期直链；被站点 403 拦截的等浏览器自动刷新） ----------
            if (req.method === 'POST' && pathname === '/api/tasks/retry-failed') {
                const total = store.count({ status: 'error' });
                const batch = store.list({ status: 'error', limit: 50 });
                let refreshed = 0;
                let queued = 0;
                let blocked = 0;
                const skipped = [];
                await Promise.all(batch.map(async (task) => {
                    const stale = !isUrlFresh(task.url) || /HTTP (403|404|410)\b/i.test(String(task.error || ''));
                    const r = await queue.refreshTaskUrl(task);
                    if (r.ok) refreshed++;
                    if (!r.ok && r.blocked) {
                        blocked++;
                        if (stale) {   // 旧直链注定 410：不再入队白试，交给浏览器侧 renew
                            skipped.push(task.id);
                            return;
                        }
                    }
                    if (queue.retry(task.id)) queued++;
                    else skipped.push(task.id);
                }));
                sendJson(res, 200, {
                    ok: true,
                    total,
                    processed: batch.length,
                    queued,
                    refreshed,
                    blocked,
                    skipped,
                });
                return;
            }

            // ---------- 更新任务直链（油猴在浏览器里重新解析后回填，用于过期 410 修复） ----------
            const renewMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/renew$/);
            if (req.method === 'POST' && renewMatch) {
                const id = decodeURIComponent(renewMatch[1]);
                const task = store.get(id);
                if (!task) {
                    sendJson(res, 404, { error: '任务不存在' });
                    return;
                }
                if (ACTIVE_STATUS.indexOf(task.status) !== -1) {
                    sendJson(res, 409, { error: '任务进行中，无需更新直链' });
                    return;
                }
                const body = await readJsonBody(req);
                const freshUrl = String(body.url || '').trim();
                if (!/^https?:\/\//i.test(freshUrl)) {
                    sendJson(res, 400, { error: '直链地址不合法' });
                    return;
                }
                const patch = {
                    url: freshUrl,
                    resolvedAt: nowIso(),
                    resolvedFrom: 'userscript',
                    needsBrowserResolve: false,
                    resolveBlockedAt: '',
                    resolveError: '',
                };
                if (body.quality != null) patch.quality = parseInt(body.quality, 10) || task.quality || 0;
                if (body.fileName) patch.fileName = ensureMp4(safeFileName(String(body.fileName)));
                if (body.referer) patch.referer = String(body.referer);
                store.update(id, patch);
                const queued = queue.retry(id);
                logger.info('收到浏览器回填的新直链: ' + (task.title || task.videoId));
                sendJson(res, 200, { ok: queued, task: store.get(id) });
                return;
            }

            // ---------- 单任务操作 ----------
            const match = pathname.match(/^\/api\/tasks\/([^/]+)(\/retry)?$/);
            if (match) {
                const id = decodeURIComponent(match[1]);
                const isRetry = !!match[2];
                const task = store.get(id);

                if (!task) {
                    sendJson(res, 404, { error: '任务不存在' });
                    return;
                }
                if (isRetry && req.method === 'POST') {
                    if (ACTIVE_STATUS.indexOf(task.status) !== -1) {
                        sendJson(res, 409, { ok: false, error: '任务进行中' });
                        return;
                    }
                    // 旧任务的直链已过期（HTTP 410）：先按 videoId 重新解析拿新签名直链
                    const stale = !isUrlFresh(task.url) || /HTTP (403|404|410)\b/i.test(String(task.error || ''));
                    const r = await queue.refreshTaskUrl(task);
                    if (!r.ok && r.blocked && stale) {
                        // 服务端被站点 403 拦截：旧直链重试也必然 410，直接提示走浏览器自动刷新
                        sendJson(res, 200, {
                            ok: false,
                            queued: false,
                            refreshed: false,
                            blocked: true,
                            needsBrowserResolve: true,
                            error: '直链已过期，且 NAS 重新解析被站点 403 拦截：请打开 hanime1.me 页面由油猴自动刷新直链后重新下载',
                            task: store.get(id),
                        });
                        return;
                    }
                    const queued = queue.retry(id);
                    sendJson(res, queued ? 200 : 409, {
                        ok: queued,
                        queued,
                        refreshed: r.ok,
                        blocked: r.blocked,
                        task: store.get(id),
                    });
                    return;
                }
                if (req.method === 'GET') {
                    sendJson(res, 200, { task });
                    return;
                }
                if (req.method === 'DELETE') {
                    const removed = queue.cancel(id);
                    if (url.searchParams.get('remove') === '1') store.remove(id);
                    sendJson(res, 200, { ok: true, cancelled: removed, task: store.get(id) });
                    return;
                }
            }

            // ---------- 同步：已下载 / 下载中（油猴脚本回填本地记录） ----------
            if (req.method === 'GET' && pathname === '/api/sync') {
                const tasks = store.list({ limit: 5000 });
                const downloaded = [];
                const downloading = [];
                const failed = [];
                const seen = {};

                tasks.forEach((task) => {
                    if (!task.videoId) return;
                    if (task.status === 'done') {
                        if (seen[task.videoId]) return;
                        seen[task.videoId] = true;
                        downloaded.push({
                            videoId: task.videoId,
                            title: task.title,
                            fileName: task.fileName,
                            at: task.finishedAt || task.updatedAt || task.createdAt,
                            source: 'nas',
                        });
                    } else if (ACTIVE_STATUS.indexOf(task.status) !== -1) {
                        downloading.push({
                            videoId: task.videoId,
                            title: task.title,
                            percent: task.percent || 0,
                        });
                    } else if (task.status === 'error') {
                        failed.push({
                            id: task.id,
                            videoId: task.videoId,
                            title: task.title,
                            error: task.error || '',
                            attempts: task.attempts || 0,
                            needsBrowserResolve: !!task.needsBrowserResolve,
                            resolveError: task.resolveError || '',
                            updatedAt: task.finishedAt || task.updatedAt || '',
                        });
                    }
                });

                if (state) {
                    state.list().forEach((item) => {
                        if (!item || !item.videoId || seen[item.videoId]) return;
                        seen[item.videoId] = true;
                        downloaded.push(item);
                    });
                }

                sendJson(res, 200, {
                    ok: true,
                    downloaded,
                    downloading,
                    failed,
                    counts: {
                        downloaded: downloaded.length,
                        downloading: downloading.length,
                        failed: failed.length,
                    },
                    time: nowIso(),
                });
                return;
            }

            // ---------- 浏览器本地记录回传（合并，不删除服务端已有数据） ----------
            if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/state') {
                const body = await readJsonBody(req);
                const map = (body && body.downloaded) ||
                    (body && body.state && body.state.downloaded) || null;
                if (!map || typeof map !== 'object' || Array.isArray(map)) {
                    sendJson(res, 400, { error: 'downloaded 必须是 { videoId: {...} } 对象' });
                    return;
                }
                if (Object.keys(map).length > 2000) {
                    sendJson(res, 400, { error: '单次最多同步 2000 条记录' });
                    return;
                }
                const added = state ? state.mergeDownloaded(map) : 0;
                sendJson(res, 200, { ok: true, added, total: state ? state.count() : 0 });
                return;
            }

            // ---------- 日志 ----------
            if (req.method === 'GET' && pathname === '/api/logs') {
                sendJson(res, 200, { logs: logger.list(url.searchParams.get('limit') || 200) });
                return;
            }

            // ---------- 配置 ----------
            if (pathname === '/api/config') {
                if (req.method === 'GET') {
                    sendJson(res, 200, { config: config.snapshot() });
                    return;
                }
                if (req.method === 'PUT' || req.method === 'POST') {
                    const patch = await readJsonBody(req);
                    config.set(patch || {});
                    sendJson(res, 200, { ok: true, config: config.snapshot() });
                    return;
                }
            }

            sendJson(res, 404, { error: 'Not Found' });
        } catch (err) {
            const status = err.status || 500;
            if (status >= 500) logger.error('API 异常 ' + pathname + ': ' + err.message);
            sendJson(res, status, { error: err.message || '服务器错误' });
        }
    };
}

module.exports = { createHandler, buildTaskRecord, ACTIVE_STATUS };

