'use strict';
/** 通用小工具 */

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = n / 1024;
    let i = 0;
    while (value >= 1024 && i < units.length - 1) {
        value /= 1024;
        i++;
    }
    return value.toFixed(value >= 100 ? 0 : 1) + ' ' + units[i];
}

/**
 * 文件名清洗：去掉路径分隔符/Windows 非法字符/控制字符，限制长度。
 * 与油猴脚本侧的规则保持一致。
 */
function safeFileName(name, fallback) {
    let out = String(name == null ? '' : name)
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\.+/, '');
    if (out.length > 120) out = out.slice(0, 120).trim();
    return out || (fallback || 'hanime1_video.mp4');
}

/** 保证以 .mp4 结尾 */
function ensureMp4(name) {
    const base = String(name || '').trim();
    if (!base) return 'hanime1_video.mp4';
    return /\.mp4$/i.test(base) ? base : base + '.mp4';
}

function nowIso() {
    return new Date().toISOString();
}

function randomId(prefix) {
    const rand = Math.random().toString(36).slice(2, 10);
    return (prefix || '') + Date.now().toString(36) + rand;
}

function clamp(value, min, max) {
    const n = Number(value);
    const v = Number.isFinite(n) ? n : min;
    return Math.min(max, Math.max(min, v));
}

/** 解析 JSON 请求体（带大小上限） */
function readJsonBody(req, limitBytes) {
    const limit = limitBytes || 1024 * 1024;
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > limit) {
                reject(new Error('请求体过大'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!chunks.length) return resolve({});
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch (err) {
                reject(new Error('JSON 解析失败'));
            }
        });
        req.on('error', reject);
    });
}

/** 标题里是否已包含分辨率（1080p / 1440P / 2160p / 4K…）——与油猴脚本规则一致 */
function hasResolution(text) {
    return /(?:^|[^0-9a-z])(\d{3,4}p|[48]k)(?![0-9a-z])/i.test(String(text == null ? '' : text));
}

/** 兜底文件名：标题已含分辨率时不再追加画质标签 */
function buildFileName(title, quality) {
    const clean = safeFileName(title, 'hanime1_video');
    const q = parseInt(quality, 10) || 0;
    const tag = hasResolution(clean) ? '' : (q > 0 ? ' [' + q + 'p]' : '');
    return ensureMp4(clean + tag);
}

module.exports = {
    sleep, formatBytes, safeFileName, ensureMp4, nowIso, randomId, clamp, readJsonBody,
    hasResolution, buildFileName,
};
