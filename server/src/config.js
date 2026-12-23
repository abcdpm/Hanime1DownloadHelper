'use strict';
/**
 * 配置：内置默认值 < data/config.json < 环境变量(HF_ 前缀)
 * 环境变量优先级最高，方便在 docker-compose 里固定部署参数。
 */
const fs = require('fs');
const path = require('path');

const MB = 1024 * 1024;

const DEFAULTS = {
    host: '0.0.0.0',
    port: 8787,
    dataDir: '/app/data',
    downloadDir: '/app/downloads',

    concurrency: 2,                 // 同时下载数
    retry: 2,                       // 失败重试次数
    retryDelayMs: 5000,

    // ---- 超时策略（重点：10 分钟以上的视频不能被误杀）----
    minTimeoutMs: 10 * 60 * 1000,   // 总超时下限：10 分钟
    timeoutPerMbMs: 1500,           // 每 MB 追加的时间（≈0.67MB/s 的保守速度）
    maxTimeoutMs: 6 * 60 * 60 * 1000,
    stallTimeoutMs: 90 * 1000,      // 连续 90 秒收不到数据 → 判定卡死并重试

    // ---- 视频处理（参考 Sample/更新视频修改时间为当前系统时间 v2.bat）----
    process: true,                  // 是否调用 ffmpeg 处理（去元数据/广告、重封装）
    ffmpeg: 'ffmpeg',
    ffprobe: 'ffprobe',
    trimStartSec: 0,                // 片头广告裁剪秒数（0=不裁剪）
    trimEndSec: 0,                  // 片尾广告裁剪秒数（0=不裁剪）
    keepTmp: false,                 // 保留中间文件便于排查

    maxTasks: 500,                  // 内存/磁盘中保留的任务数上限
    apiKey: '',                     // 留空则首次启动自动生成

    // ---- 过期直链重新解析（重试失败任务时按 videoId 重新抓页面拿新签名直链）----
    resolver: true,
    resolveBase: 'https://hanime1.me',
    resolveCookie: '',              // 可选：浏览器 Cookie（命中 Cloudflare 人机验证/登录墙时使用）

    // ---- 管理页「安装油猴脚本」引导链接（可在部署时改成本地/镜像地址）----
    userscriptUrl: 'https://github.com/abcdpm/Hanime1DownloadHelper/raw/refs/heads/main/hanime1-download-helper.user.js',
    userscriptMirrorUrl: 'https://cdn.jsdelivr.net/gh/abcdpm/Hanime1DownloadHelper@main/hanime1-download-helper.user.js',
    publicUrl: '',                  // 仅用于 Web UI 展示
    logLimit: 500,
};

const ENV_MAP = {
    HF_HOST: 'host',
    HF_PORT: 'port',
    HF_DATA_DIR: 'dataDir',
    HF_DOWNLOAD_DIR: 'downloadDir',
    HF_CONCURRENCY: 'concurrency',
    HF_RETRY: 'retry',
    HF_RETRY_DELAY_MS: 'retryDelayMs',
    HF_MIN_TIMEOUT_MS: 'minTimeoutMs',
    HF_TIMEOUT_PER_MB_MS: 'timeoutPerMbMs',
    HF_MAX_TIMEOUT_MS: 'maxTimeoutMs',
    HF_STALL_TIMEOUT_MS: 'stallTimeoutMs',
    HF_PROCESS: 'process',
    HF_FFMPEG: 'ffmpeg',
    HF_FFPROBE: 'ffprobe',
    HF_TRIM_START_SEC: 'trimStartSec',
    HF_TRIM_END_SEC: 'trimEndSec',
    HF_KEEP_TMP: 'keepTmp',
    HF_MAX_TASKS: 'maxTasks',
    HF_API_KEY: 'apiKey',
    HF_RESOLVER: 'resolver',
    HF_RESOLVE_BASE: 'resolveBase',
    HF_RESOLVE_COOKIE: 'resolveCookie',
    HF_USERSCRIPT_URL: 'userscriptUrl',
    HF_USERSCRIPT_MIRROR_URL: 'userscriptMirrorUrl',
    HF_PUBLIC_URL: 'publicUrl',
    HF_LOG_LIMIT: 'logLimit',
};

const BOOLEAN_KEYS = ['process', 'keepTmp', 'resolver'];

function toInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
}

function toBool(value, fallback) {
    if (value == null || value === '') return fallback;
    return /^(1|true|yes|on)$/i.test(String(value));
}

/** 由文件大小推算总超时：至少 minTimeoutMs，按体积线性放宽，封顶 maxTimeoutMs */
function computeTimeoutMs(totalBytes, config) {
    const size = Number(totalBytes) || 0;
    const min = toInt(config && config.minTimeoutMs, DEFAULTS.minTimeoutMs);
    const max = toInt(config && config.maxTimeoutMs, DEFAULTS.maxTimeoutMs);
    const perMb = toInt(config && config.timeoutPerMbMs, DEFAULTS.timeoutPerMbMs);

    if (size <= 0) return min;
    const bySize = Math.ceil(size / MB) * perMb;
    return Math.min(Math.max(min, bySize), Math.max(min, max));
}

class Config {
    constructor(dataDir) {
        this.dataDir = path.resolve(dataDir || process.env.HF_DATA_DIR || DEFAULTS.dataDir);
        fs.mkdirSync(this.dataDir, { recursive: true });
        this.file = path.join(this.dataDir, 'config.json');
        this.data = Object.assign({}, DEFAULTS, this.readFile(), this.readEnv());
        this.normalize();
    }

    readFile() {
        try {
            const raw = fs.readFileSync(this.file, 'utf8');
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (err) {
            return {};
        }
    }

    readEnv() {
        const out = {};
        Object.keys(ENV_MAP).forEach((key) => {
            if (process.env[key] !== undefined) out[ENV_MAP[key]] = process.env[key];
        });
        return out;
    }

    normalize() {
        const d = this.data;
        d.port = Math.min(65535, Math.max(0, toInt(d.port, DEFAULTS.port)));
        d.concurrency = Math.min(8, Math.max(1, toInt(d.concurrency, DEFAULTS.concurrency)));
        d.retry = Math.min(10, Math.max(0, toInt(d.retry, DEFAULTS.retry)));
        d.retryDelayMs = Math.max(0, toInt(d.retryDelayMs, DEFAULTS.retryDelayMs));
        d.minTimeoutMs = Math.max(30 * 1000, toInt(d.minTimeoutMs, DEFAULTS.minTimeoutMs));
        d.timeoutPerMbMs = Math.max(100, toInt(d.timeoutPerMbMs, DEFAULTS.timeoutPerMbMs));
        d.maxTimeoutMs = Math.max(d.minTimeoutMs, toInt(d.maxTimeoutMs, DEFAULTS.maxTimeoutMs));
        d.stallTimeoutMs = Math.max(10 * 1000, toInt(d.stallTimeoutMs, DEFAULTS.stallTimeoutMs));
        d.trimStartSec = Math.max(0, toInt(d.trimStartSec, 0));
        d.trimEndSec = Math.max(0, toInt(d.trimEndSec, 0));
        d.maxTasks = Math.min(5000, Math.max(20, toInt(d.maxTasks, DEFAULTS.maxTasks)));
        d.logLimit = Math.min(5000, Math.max(50, toInt(d.logLimit, DEFAULTS.logLimit)));
        BOOLEAN_KEYS.forEach((key) => { d[key] = toBool(d[key], DEFAULTS[key]); });
        d.dataDir = path.resolve(String(d.dataDir || DEFAULTS.dataDir));
        d.downloadDir = path.resolve(String(d.downloadDir || DEFAULTS.downloadDir));
        d.apiKey = String(d.apiKey || '').trim();
        d.resolveBase = String(d.resolveBase || DEFAULTS.resolveBase).trim().replace(/\/+$/, '') || DEFAULTS.resolveBase;
        d.resolveCookie = String(d.resolveCookie || '').trim();
        d.userscriptUrl = String(d.userscriptUrl || DEFAULTS.userscriptUrl).trim() || DEFAULTS.userscriptUrl;
        d.userscriptMirrorUrl = String(d.userscriptMirrorUrl || DEFAULTS.userscriptMirrorUrl).trim()
            || DEFAULTS.userscriptMirrorUrl;
    }

    get(key) {
        return this.data[key];
    }

    set(patch) {
        Object.keys(patch || {}).forEach((key) => {
            if (key in DEFAULTS || key === 'apiKey') this.data[key] = patch[key];
        });
        this.normalize();
        this.save();
        return this.data;
    }

    save() {
        try {
            fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
        } catch (err) {
            // 配置写入失败不影响服务运行（可能只读挂载）
        }
    }

    /** 给 Web UI 用的只读快照（不含 API Key 与站点 Cookie） */
    snapshot() {
        const out = Object.assign({}, this.data);
        delete out.apiKey;
        delete out.resolveCookie;
        return out;
    }
}

module.exports = { Config, DEFAULTS, computeTimeoutMs };
