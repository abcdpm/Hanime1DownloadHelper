'use strict';
/** 任务存储：内存 + data/tasks.json 持久化（写入去抖），重启后恢复未完成任务 */
const fs = require('fs');
const path = require('path');
const { nowIso } = require('./util');

class TaskStore {
    constructor(options) {
        const opts = options || {};
        this.dataDir = opts.dataDir;
        this.maxTasks = opts.maxTasks || 500;
        this.logger = opts.logger;
        this.file = path.join(this.dataDir, 'tasks.json');
        this.tasks = [];
        this.timer = null;
        this.load();
    }

    load() {
        try {
            const raw = fs.readFileSync(this.file, 'utf8');
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) this.tasks = parsed.filter((t) => t && t.id);
        } catch (err) {
            this.tasks = [];
        }
        return this.tasks;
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
            fs.writeFileSync(this.file, JSON.stringify(this.tasks, null, 2));
        } catch (err) {
            if (this.logger) this.logger.warn('任务写入失败: ' + err.message);
        }
    }

    add(task) {
        const record = Object.assign({
            status: 'queued',
            attempts: 0,
            bytes: 0,
            totalBytes: 0,
            percent: 0,
            error: '',
            createdAt: nowIso(),
        }, task);
        this.tasks.unshift(record);
        this.prune();
        this.scheduleSave();
        return record;
    }

    update(id, patch) {
        const task = this.get(id);
        if (!task) return null;
        Object.assign(task, patch, { updatedAt: nowIso() });
        this.scheduleSave();
        return task;
    }

    get(id) {
        return this.tasks.find((t) => t.id === id) || null;
    }

    remove(id) {
        const index = this.tasks.findIndex((t) => t.id === id);
        if (index === -1) return false;
        this.tasks.splice(index, 1);
        this.scheduleSave();
        return true;
    }

    /** 按 status / exclude 过滤（exclude 支持数组或逗号分隔字符串） */
    filter(options) {
        const opts = options || {};
        let out = this.tasks;
        if (opts.status) {
            const wanted = String(opts.status).split(',');
            out = out.filter((t) => wanted.indexOf(t.status) !== -1);
        }
        if (opts.exclude) {
            const banned = Array.isArray(opts.exclude) ? opts.exclude : String(opts.exclude).split(',');
            if (banned.length) out = out.filter((t) => banned.indexOf(t.status) === -1);
        }
        return out;
    }

    list(options) {
        const opts = options || {};
        const limit = Math.max(1, parseInt(opts.limit, 10) || 200);
        return this.filter(opts).slice(0, limit);
    }

    /** 满足过滤条件的任务条数（用于计算 hidden） */
    count(options) {
        return this.filter(options).length;
    }

    prune() {
        if (this.tasks.length <= this.maxTasks) return;
        // 优先丢弃最旧且已结束的任务
        const finished = ['done', 'error', 'cancelled'];
        const removable = this.tasks
            .map((task, index) => ({ task, index }))
            .filter((item) => finished.indexOf(item.task.status) !== -1)
            .slice(-Math.max(0, this.tasks.length - this.maxTasks));
        const drop = new Set(removable.map((item) => item.task.id));
        this.tasks = this.tasks.filter((task) => !drop.has(task.id));
        if (this.tasks.length > this.maxTasks) this.tasks = this.tasks.slice(0, this.maxTasks);
    }

    /** 重启时把「进行中」的任务标记为已中断，交由队列重试 */
    recoverInterrupted() {
        let count = 0;
        this.tasks.forEach((task) => {
            if (task.status === 'downloading' || task.status === 'processing') {
                task.status = 'queued';
                task.error = '服务重启，已重新排队';
                task.bytes = 0;
                task.percent = 0;
                count++;
            }
        });
        if (count) this.scheduleSave();
        return count;
    }

    stats() {
        const out = { total: this.tasks.length, queued: 0, downloading: 0, processing: 0, done: 0, error: 0, cancelled: 0 };
        this.tasks.forEach((task) => {
            if (out[task.status] !== undefined) out[task.status]++;
        });
        return out;
    }
}

module.exports = { TaskStore };
