'use strict';
/** API Key 管理：首次启动自动生成，写入 data/api-key.txt 便于在 NAS 上查看 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256(text) {
    return crypto.createHash('sha256').update(String(text), 'utf8').digest();
}

function safeEqual(a, b) {
    const ha = sha256(a);
    const hb = sha256(b);
    return ha.length === hb.length && crypto.timingSafeEqual(ha, hb);
}

class KeyStore {
    constructor(options) {
        const opts = options || {};
        this.dataDir = opts.dataDir;
        this.logger = opts.logger;
        this.file = path.join(this.dataDir, 'api-key.txt');
        this.key = String(opts.apiKey || '').trim();
    }

    /** 启动时调用：环境变量/配置里的 key 优先，否则读文件，再否则生成 */
    ensureInitialKey() {
        if (this.key) return null;

        try {
            const saved = fs.readFileSync(this.file, 'utf8').trim();
            if (saved) {
                this.key = saved;
                return null;
            }
        } catch (err) {
            /* 文件不存在 */
        }

        this.key = crypto.randomBytes(24).toString('hex');
        try {
            fs.mkdirSync(this.dataDir, { recursive: true });
            fs.writeFileSync(this.file, this.key + '\n', { mode: 0o600 });
        } catch (err) {
            if (this.logger) this.logger.warn('API Key 写入失败: ' + err.message);
        }
        return this.key;
    }

    get() {
        return this.key;
    }

    set(key) {
        this.key = String(key || '').trim();
        try {
            if (this.key) fs.writeFileSync(this.file, this.key + '\n', { mode: 0o600 });
            else if (fs.existsSync(this.file)) fs.unlinkSync(this.file);
        } catch (err) {
            /* ignore */
        }
    }

    /** 常量时间比较，避免时序泄露 */
    verify(candidate) {
        if (!this.key) return false;
        if (candidate == null || candidate === '') return false;
        return safeEqual(candidate, this.key);
    }
}

module.exports = { KeyStore, safeEqual };
