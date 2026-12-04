'use strict';
/** 极简日志：控制台 + 内存环形缓冲（Web UI 可查看） */
class Logger {
    constructor(limit) {
        this.limit = limit || 500;
        this.items = [];
    }

    push(level, message) {
        const entry = { at: new Date().toISOString(), level, message: String(message) };
        this.items.push(entry);
        if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit);
        const line = `[${entry.at}] ${level.toUpperCase()} ${entry.message}`;
        if (level === 'error') console.error(line);
        else if (level === 'warn') console.warn(line);
        else console.log(line);
        return entry;
    }

    info(message) { return this.push('info', message); }
    warn(message) { return this.push('warn', message); }
    error(message) { return this.push('error', message); }

    list(limit) {
        const n = Math.max(1, parseInt(limit, 10) || this.items.length);
        return this.items.slice(-n);
    }
}

module.exports = { Logger };
