'use strict';
/**
 * 直链重新解析（用于「重试」过期 / 被站点拒绝的旧任务）
 *
 * hanime1 的下载直链带 secure 签名（约 24 小时过期）；历史任务里保存的旧直链
 * 再次下载只会得到 HTTP 410/403。这里按 videoId 重新抓取站点页面并解析出新的直链：
 *   1) 优先下载页：/download?v=<id>（体积小，data-url 结构稳定）
 *   2) 回退播放页：/watch?v=<id>（<source src>）
 * 解析逻辑与油猴脚本（toCandidate / parseCandidatesFromHtml / pickBest）保持一致。
 *
 * 站点在 Cloudflare 后面：若命中人机验证/登录墙，可设置 HF_RESOLVE_COOKIE 传入浏览器 Cookie。
 */
const http = require('http');
const https = require('https');

const QUALITY_RE = /-(\d{3,4})p\.(?:mp4|m3u8)/i;
const VARIANT_RE = /\/\d+-(v\d+)-\d+p\./i;
const SECURE_TS_RE = /[?&]secure=[^&,]+(?:,|%2C)(\d{9,11})/i;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

function decodeEntities(text) {
    return String(text == null ? '' : text)
        .replace(/&amp;/gi, '&')
        .replace(/&#0*38;/g, '&')
        .replace(/&quot;/gi, '"');
}

function readAttributes(tagHtml) {
    const attrs = {};
    const re = /([\w-]+)\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(tagHtml)) !== null) attrs[m[1].toLowerCase()] = decodeEntities(m[2]);
    return attrs;
}

/** 直链归一化：quality / variant / expiresAt（secure 时间戳，毫秒） */
function toCandidate(url) {
    const clean = decodeEntities(url).trim();
    const q = clean.match(QUALITY_RE);
    const v = clean.match(VARIANT_RE);
    const s = clean.match(SECURE_TS_RE);
    return {
        url: clean,
        quality: q ? parseInt(q[1], 10) : 0,
        variant: v ? v[1] : 'main',
        expiresAt: s ? parseInt(s[1], 10) * 1000 : 0,
    };
}

/** 从 HTML 里提取所有候选直链（data-url 与 <source src>） */
function parseCandidatesFromHtml(html) {
    const text = String(html == null ? '' : html);
    const seen = {};
    const list = [];

    function add(url, qualityHint) {
        const candidate = toCandidate(url);
        if (!candidate.quality && qualityHint > 0) candidate.quality = qualityHint;
        if (!candidate.quality) return;
        if (seen[candidate.url]) return;
        seen[candidate.url] = true;
        list.push(candidate);
    }

    const dataUrlRe = /data-url\s*=\s*"([^"]+)"/gi;
    let m;
    while ((m = dataUrlRe.exec(text)) !== null) add(m[1], 0);

    const sourceRe = /<source\b[^>]*>/gi;
    while ((m = sourceRe.exec(text)) !== null) {
        const attrs = readAttributes(m[0]);
        const src = attrs.src || attrs['data-src'];
        if (!src) continue;
        add(src, parseInt(attrs.size || '', 10) || 0);
    }
    return list;
}

/** 直链是否仍在有效期内（预留 60 秒；解析不到 secure 时间戳时按有效处理） */
function isUrlFresh(input, now) {
    const candidate = typeof input === 'string' ? toCandidate(input) : (input || {});
    const expiresAt = candidate.expiresAt || (typeof input === 'string' ? 0 : toCandidate(candidate.url || '').expiresAt) || 0;
    if (!expiresAt) return true;
    return expiresAt - (now || Date.now()) > 60 * 1000;
}

/** 选出最高画质：优先 mp4、主版本；preferQuality 命中时优先同画质 */
function pickBest(candidates, options) {
    const opts = options || {};
    let pool = (candidates || []).filter((c) => c && c.url && c.quality > 0);
    if (!pool.length) return null;

    // m3u8 是播放列表而不是成品文件，有 mp4 时不用它
    const mp4 = pool.filter((c) => !/\.m3u8(\?|$)/i.test(c.url));
    if (mp4.length) pool = mp4;

    if (opts.preferMain !== false) {
        const main = pool.filter((c) => c.variant === 'main');
        if (main.length) pool = main;
    }
    if (opts.preferQuality > 0) {
        const same = pool.filter((c) => c.quality === opts.preferQuality);
        if (same.length) pool = same;
    }
    if (opts.maxQuality > 0) {
        const capped = pool.filter((c) => c.quality <= opts.maxQuality);
        if (capped.length) pool = capped;
    }
    return pool.reduce((best, cur) => (cur.quality > best.quality ? cur : best), pool[0]);
}

/** 简单的 HTTP(S) GET（跟随重定向 + 超时 + 体积上限） */
function httpGet(url, options) {
    const opts = options || {};
    const timeoutMs = opts.timeoutMs || 20000;
    const maxRedirects = opts.maxRedirects == null ? 4 : opts.maxRedirects;

    return new Promise((resolve, reject) => {
        let target;
        try {
            target = new URL(url);
        } catch (err) {
            return reject(new Error('URL 不合法'));
        }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') return reject(new Error('只支持 http/https'));

        let settled = false;
        function done(fn, value) {
            if (settled) return;
            settled = true;
            fn(value);
        }

        const lib = target.protocol === 'https:' ? https : http;
        const req = lib.request(target, { method: 'GET', headers: opts.headers || {} }, (res) => {
            const status = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].indexOf(status) !== -1 && res.headers.location && maxRedirects > 0) {
                res.resume();
                const next = new URL(res.headers.location, target).toString();
                return httpGet(next, Object.assign({}, opts, { maxRedirects: maxRedirects - 1 })).then(
                    (value) => done(resolve, value),
                    (err) => done(reject, err)
                );
            }
            const chunks = [];
            let size = 0;
            res.on('data', (chunk) => {
                size += chunk.length;
                if (size > MAX_PAGE_BYTES) {
                    try { req.destroy(); } catch (e) { /* ignore */ }
                    done(reject, new Error('页面体积过大'));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => done(resolve, {
                status,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }));
            res.on('error', (err) => done(reject, err));
        });
        req.setTimeout(timeoutMs, () => {
            try { req.destroy(); } catch (e) { /* ignore */ }
            done(reject, new Error('请求超时'));
        });
        req.on('error', (err) => done(reject, err));
        req.end();
    });
}

class Resolver {
    constructor(config, logger) {
        this.config = config;
        this.logger = logger;
    }

    get enabled() {
        return this.config.get('resolver') !== false;
    }

    get base() {
        return String(this.config.get('resolveBase') || 'https://hanime1.me').replace(/\/+$/, '');
    }

    async fetchPage(url) {
        const headers = {
            'User-Agent': USER_AGENT,
            'Accept': 'text/html,application/xhtml+xml',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'Referer': this.base + '/',
        };
        const cookie = String(this.config.get('resolveCookie') || '').trim();
        if (cookie) headers.Cookie = cookie;
        return httpGet(url, { headers, timeoutMs: 20000 });
    }

    /**
     * 按 videoId 重新解析直链
     * @returns {Promise<{url:string, quality:number, variant:string, expiresAt:number, referer:string, source:string}>}
     */
    async resolve(videoId, options) {
        const opts = options || {};
        const id = String(videoId == null ? '' : videoId).trim();
        if (!/^\d+$/.test(id)) {
            const err = new Error('videoId 不合法');
            err.status = 400;
            throw err;
        }
        if (!this.enabled) {
            const err = new Error('未开启直链自动重新解析（HF_RESOLVER）');
            err.status = 409;
            throw err;
        }

        const pages = [
            { url: this.base + '/download?v=' + id, tag: 'download-page' },
            { url: this.base + '/watch?v=' + id, tag: 'watch-page' },
        ];
        const errors = [];
        let blockedPages = 0;

        for (const page of pages) {
            let res;
            try {
                res = await this.fetchPage(page.url);
            } catch (err) {
                errors.push(page.url + ' → ' + err.message);
                continue;
            }
            if (res.status !== 200) {
                if ([403, 429, 503].indexOf(res.status) !== -1) blockedPages++;
                errors.push(page.url + ' → HTTP ' + res.status);
                continue;
            }
            const html = String(res.body || '');
            if (/cf-browser-verification|Just a moment|challenge-platform|cf_chl_opt/i.test(html)) {
                blockedPages++;
                errors.push(page.url + ' → 被站点人机验证拦截（可设置 HF_RESOLVE_COOKIE）');
                continue;
            }
            const candidates = parseCandidatesFromHtml(html);
            const fresh = candidates.filter((c) => isUrlFresh(c));
            if (!fresh.length) {
                errors.push(page.url + ' → 页面内没有可用直链' + (candidates.length ? '（候选均已过期）' : '（可能需要登录 Cookie）'));
                continue;
            }
            const picked = pickBest(fresh, { preferQuality: opts.preferQuality || 0, maxQuality: opts.maxQuality || 0 }) || fresh[0];
            return {
                url: picked.url,
                quality: picked.quality,
                variant: picked.variant,
                expiresAt: picked.expiresAt,
                referer: this.base + '/',
                source: page.tag,
            };
        }

        const err = new Error('重新解析直链失败：' + errors.join('；'));
        err.status = 502;
        err.blocked = blockedPages > 0;   // 站点 403 / 人机验证：NAS 直连被拦，需浏览器侧刷新
        throw err;
    }
}

module.exports = {
    Resolver,
    httpGet,
    toCandidate,
    parseCandidatesFromHtml,
    pickBest,
    isUrlFresh,
};
