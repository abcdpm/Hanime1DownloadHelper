'use strict';
/**
 * 下载器：流式下载 + 自动跟随重定向 + 体积/卡死双超时 + 可取消。
 *
 * 超时策略（重点解决「10 分钟以上的视频被误判超时」）：
 *   1) 总超时 = max(minTimeoutMs(默认10分钟), 体积MB × timeoutPerMbMs)，封顶 maxTimeoutMs
 *   2) 卡死超时 = 连续 stallTimeoutMs(默认90秒) 没有任何新数据 → 立即失败重试
 * 只要数据还在流动，长视频就不会被总时长误杀；真卡住也能快速失败。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { computeTimeoutMs } = require('./config');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/124.0 Safari/537.36 Hanime1NAS/1.0';
const MAX_REDIRECTS = 5;

class Downloader {
    constructor(config, logger) {
        this.config = config;
        this.logger = logger;
        this.active = new Map();   // taskId -> ClientRequest
    }

    cancel(taskId) {
        const req = this.active.get(taskId);
        if (!req) return false;
        try { req.destroy(new Error('已取消')); } catch (err) { /* ignore */ }
        this.active.delete(taskId);
        return true;
    }

    open(url, headers, redirects) {
        return new Promise((resolve, reject) => {
            let target;
            try {
                target = new URL(url);
            } catch (err) {
                return reject(new Error('直链地址不合法'));
            }
            if (target.protocol !== 'http:' && target.protocol !== 'https:') {
                return reject(new Error('只支持 http/https 直链'));
            }

            const lib = target.protocol === 'https:' ? https : http;
            const req = lib.request(target, { method: 'GET', headers }, (res) => {
                const status = res.statusCode || 0;
                if ([301, 302, 303, 307, 308].indexOf(status) !== -1 && res.headers.location) {
                    res.resume();
                    if (redirects <= 0) return reject(new Error('重定向次数过多'));
                    const next = new URL(res.headers.location, target).toString();
                    return resolve(this.open(next, headers, redirects - 1));
                }
                if (status !== 200) {
                    res.resume();
                    return reject(new Error('HTTP ' + status));
                }
                resolve({ req, res });
            });
            req.setTimeout(0);
            req.on('error', reject);
            req.end();
        });
    }

    /**
     * @param {{id:string,url:string,referer?:string}} task
     * @param {{onProgress?:Function}} [options]
     * @returns {Promise<{tempPath:string,bytes:number,totalBytes:number,contentType:string}>}
     */
    async download(task, options) {
        const opts = options || {};
        const cfg = this.config.data;
        const tmpDir = path.join(cfg.downloadDir, '.tmp');
        fs.mkdirSync(tmpDir, { recursive: true });

        const tempPath = path.join(tmpDir, task.id + '.part');
        const headers = {
            'User-Agent': USER_AGENT,
            'Accept': '*/*',
            'Accept-Encoding': 'identity',
            'Referer': task.referer || 'https://hanime1.me/',
        };

        const { req, res } = await this.open(task.url, headers, MAX_REDIRECTS);
        this.active.set(task.id, req);

        const totalBytes = parseInt(res.headers['content-length'] || '0', 10) || 0;
        const contentType = String(res.headers['content-type'] || '');
        const totalTimeout = computeTimeoutMs(totalBytes, cfg);

        return new Promise((resolve, reject) => {
            let settled = false;
            let bytes = 0;
            let stallTimer = null;
            let totalTimer = null;

            const out = fs.createWriteStream(tempPath);
            const finish = (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(totalTimer);
                clearTimeout(stallTimer);
                this.active.delete(task.id);
                if (err) {
                    try { req.destroy(); } catch (e) { /* ignore */ }
                    try { out.destroy(); } catch (e) { /* ignore */ }
                    if (!cfg.keepTmp) {
                        try { fs.unlinkSync(tempPath); } catch (e) { /* ignore */ }
                    }
                    reject(err);
                    return;
                }
                resolve({ tempPath, bytes, totalBytes, contentType });
            };

            totalTimer = setTimeout(() => {
                finish(new Error('下载超时（' + Math.round(totalTimeout / 60000) + ' 分钟）'));
            }, totalTimeout);

            const touchStall = () => {
                clearTimeout(stallTimer);
                stallTimer = setTimeout(() => {
                    finish(new Error('下载卡住：' + Math.round(cfg.stallTimeoutMs / 1000) + ' 秒无数据'));
                }, cfg.stallTimeoutMs);
            };

            touchStall();
            res.on('data', (chunk) => {
                bytes += chunk.length;
                touchStall();
                if (opts.onProgress) opts.onProgress(bytes, totalBytes);
            });
            res.on('error', (err) => finish(err));
            res.on('aborted', () => finish(new Error('连接被中断')));
            out.on('error', (err) => finish(err));
            res.pipe(out);

            out.on('finish', () => {
                if (totalBytes > 0 && bytes !== totalBytes) {
                    finish(new Error('文件不完整：' + bytes + '/' + totalBytes));
                    return;
                }
                finish(null);
            });
        });
    }
}

module.exports = { Downloader, USER_AGENT };
