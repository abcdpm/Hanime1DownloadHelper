'use strict';
/**
 * 任务队列：并发控制 + 失败重试 + 取消。
 * 单个任务流程：queued → downloading → processing → done / error / cancelled
 */
const { sleep, nowIso } = require('./util');
const { isUrlFresh } = require('./resolver');

class QueueManager {
    constructor(options) {
        const opts = options || {};
        this.store = opts.store;
        this.config = opts.config;
        this.logger = opts.logger;
        this.downloader = opts.downloader;
        this.processor = opts.processor;
        this.resolver = opts.resolver || null;
        this.pending = [];
        this.running = 0;
        this.stopped = true;
        this.active = new Set();
    }

    start() {
        this.stopped = false;
        // 重启后把之前 queued 的任务重新入队，按创建顺序执行
        const queued = this.store.list({ status: 'queued', limit: 5000 }).slice().reverse();
        queued.forEach((task) => this.pending.push(task.id));
        this.pump();
    }

    enqueue(task) {
        this.pending.push(task.id);
        this.pump();
        return task;
    }

    pump() {
        if (this.stopped) return;
        const limit = this.config.get('concurrency');

        while (this.running < limit && this.pending.length) {
            const id = this.pending.shift();
            const task = this.store.get(id);
            if (!task || task.status !== 'queued') continue;

            this.running++;
            this.active.add(id);
            this.runTask(task)
                .catch((err) => this.logger.error('任务异常 ' + id + ': ' + err.message))
                .then(() => {
                    this.running--;
                    this.active.delete(id);
                    this.pump();
                });
        }
    }

    /**
     * 重新解析过期直链并写回任务（缓存的旧直链 / 403·404·410 失败后调用）
     * @returns {Promise<boolean>} 是否成功换到新直链
     */
    async refreshTaskUrl(task) {
        if (!this.resolver || !task || !task.videoId) return false;
        const fresh = await this.resolver.resolve(task.videoId, { preferQuality: task.quality || 0 }).catch((err) => {
            this.logger.warn('重新解析直链失败（' + (task.title || task.videoId) + '）: ' + err.message);
            return null;
        });
        if (!fresh || !fresh.url) return false;

        task.url = fresh.url;
        task.referer = fresh.referer || task.referer || '';
        this.store.update(task.id, {
            url: fresh.url,
            quality: fresh.quality || task.quality || 0,
            referer: task.referer || '',
            resolvedAt: nowIso(),
            resolvedFrom: fresh.source || 'resolver',
        });
        this.logger.info('已重新解析直链（' + (fresh.quality || '?') + 'p，来源 ' + (fresh.source || 'resolver') + '）: ' +
            (task.title || task.videoId));
        return true;
    }

    /** 本次尝试前是否需要换新直链：链接已过期，或上次因 403/404/410 被拒 */
    needsFreshUrl(task, lastError) {
        if (!this.resolver || !task || !task.videoId) return false;
        if (!isUrlFresh(task.url)) return true;
        return !!(lastError && /HTTP (403|404|410)\b/i.test(lastError.message || ''));
    }

    async runTask(task) {
        const cfg = this.config.data;
        const attempts = Math.max(1, (cfg.retry || 0) + 1);
        let lastError = null;

        this.store.update(task.id, {
            status: 'downloading',
            startedAt: task.startedAt || nowIso(),
            error: '',
            bytes: 0,
            percent: 0,
            cancelled: false,
        });

        for (let attempt = 1; attempt <= attempts; attempt++) {
            if (task.cancelled) break;
            this.store.update(task.id, { attempts: attempt });

            // 旧任务保存的是当时带 secure 签名的直链（约 24h 过期）：过期或上次 403/404/410 就换新链
            if (this.needsFreshUrl(task, lastError)) {
                await this.refreshTaskUrl(task);
                if (task.cancelled) break;
            }

            try {
                let lastTick = 0;
                const downloaded = await this.downloader.download(task, {
                    onProgress: (bytes, totalBytes) => {
                        const now = Date.now();
                        task.bytes = bytes;
                        task.totalBytes = totalBytes || task.totalBytes || 0;
                        task.percent = task.totalBytes
                            ? Math.min(99, Math.floor((bytes / task.totalBytes) * 100))
                            : 0;
                        if (now - lastTick > 1000) {
                            lastTick = now;
                            this.store.update(task.id, {
                                bytes: task.bytes,
                                totalBytes: task.totalBytes,
                                percent: task.percent,
                            });
                        }
                    },
                });

                if (task.cancelled) break;

                this.store.update(task.id, {
                    status: 'processing',
                    bytes: downloaded.bytes,
                    totalBytes: downloaded.totalBytes || downloaded.bytes,
                    percent: 100,
                });

                const result = await this.processor.process(task, downloaded.tempPath);

                this.store.update(task.id, {
                    status: 'done',
                    percent: 100,
                    filePath: result.filePath,
                    fileName: result.fileName,
                    durationSec: result.durationSec,
                    processed: !!result.processed,
                    note: result.note || '',
                    finishedAt: nowIso(),
                    error: '',
                });
                this.logger.info('完成: ' + (task.title || task.videoId) + ' → ' + result.fileName +
                    (result.note ? '（' + result.note + '）' : ''));
                lastError = null;
                break;
            } catch (err) {
                lastError = err;
                if (task.cancelled || /已取消/.test(err.message)) {
                    lastError = null;
                    break;
                }
                this.logger.warn('下载失败（第 ' + attempt + '/' + attempts + ' 次）' +
                    (task.title || task.videoId) + ': ' + err.message);
                if (attempt < attempts) await sleep(cfg.retryDelayMs || 5000);
            }
        }

        if (task.cancelled) {
            this.store.update(task.id, { status: 'cancelled', error: '已取消', finishedAt: nowIso() });
        } else if (lastError) {
            this.store.update(task.id, {
                status: 'error',
                error: lastError.message,
                finishedAt: nowIso(),
            });
            this.logger.error('任务失败: ' + (task.title || task.videoId) + ' - ' + lastError.message);
        }
    }

    cancel(id) {
        const task = this.store.get(id);
        if (!task) return false;
        if (['done', 'error', 'cancelled'].indexOf(task.status) !== -1) return false;

        task.cancelled = true;
        this.pending = this.pending.filter((pid) => pid !== id);
        this.downloader.cancel(id);
        this.store.update(id, { status: 'cancelled', error: '已取消', finishedAt: nowIso() });
        return true;
    }

    retry(id) {
        const task = this.store.get(id);
        if (!task) return false;
        if (['queued', 'downloading', 'processing'].indexOf(task.status) !== -1) return false;

        task.cancelled = false;
        this.store.update(id, {
            status: 'queued',
            error: '',
            attempts: 0,
            bytes: 0,
            percent: 0,
            startedAt: '',
            finishedAt: '',
        });
        this.pending.push(id);
        this.pump();
        return true;
    }

    async stop() {
        this.stopped = true;
        this.pending = [];
        // 中断进行中的下载；任务保持 downloading 状态，重启后由 store 恢复
        Array.from(this.active).forEach((id) => this.downloader.cancel(id));
        const deadline = Date.now() + 5000;
        while (this.running > 0 && Date.now() < deadline) await sleep(100);
    }
}

module.exports = { QueueManager };

