'use strict';
/**
 * 浏览器本地下载记录（与服务端任务互补，用于「双向同步」）：
 * 油猴脚本用 PUT /api/state 上传本机下载过的视频，GET /api/sync 会把
 * 服务端已完成任务 + 这些本地记录一起返回，实现两端记录合并。
 */
const fs = require('fs');
const path = require('path');

class LocalStateStore {
    constructor(options) {
        const opts = options || {};
        this.dataDir = opts.dataDir;
        this.maxEntries = opts.maxEntries || 5000;
        this.logger = opts.logger;
        this.file = path.join(this.dataDir, 'state.json');
        this.downloaded = {};
        this.timer = null;
        this.load();
    }

    load() {
        try {
            const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (parsed && parsed.downloaded && typeof parsed.downloaded === 'object') {
                this.downloaded = parsed.downloaded;
            }
        } catch (err) {
            this.downloaded = {};
        }
        return this.downloaded;
    }

    scheduleSave() {
        if (this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            this.flush();
        }, 300);
        if (this.timer.unref) this.timer.unref();
    }

    flush() {
        try {
            fs.mkdirSync(this.dataDir, { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify({ downloaded: this.downloaded }, null, 2));
        } catch (err) {
            if (this.logger) this.logger.warn('本地记录写入失败: ' + err.message);
        }
    }

    /** 合并浏览器上传的记录（只增/更新，不删除），返回新增条数 */
    mergeDownloaded(map) {
        const src = map || {};
        let added = 0;
        Object.keys(src).forEach((videoId) => {
            const id = String(videoId || '').trim().slice(0, 40);
            if (!id) return;
            const item = src[videoId] || {};
            const exists = !!this.downloaded[id];
            if (!exists) added++;
            this.downloaded[id] = {
                videoId: id,
                title: String(item.title || '').slice(0, 300),
                fileName: String(item.fileName || '').slice(0, 300),
                at: String(item.at || '').trim() || new Date().toISOString(),
                source: 'browser',
            };
        });
        this.prune();
        this.scheduleSave();
        return added;
    }

    prune() {
        const keys = Object.keys(this.downloaded);
        if (keys.length <= this.maxEntries) return;
        keys.sort((a, b) => (Date.parse(this.downloaded[b].at) || 0) - (Date.parse(this.downloaded[a].at) || 0))
            .slice(this.maxEntries)
            .forEach((key) => { delete this.downloaded[key]; });
    }

    list() {
        return Object.keys(this.downloaded).map((id) => this.downloaded[id]);
    }

    count() {
        return Object.keys(this.downloaded).length;
    }
}

module.exports = { LocalStateStore };
