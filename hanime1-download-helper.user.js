// ==UserScript==
// @name         Hanime1 专用视频直链提取
// @namespace    http://tampermonkey.net/
// @version      5.4.1
// @description  播放页/下载页/搜索页一键下载最高画质；列表页支持勾选批量下载、并发调度、右上角通知、失败重试、已下载记录与设置面板
// @author       Gemini
// @homepageURL  https://github.com/abcdpm/Hanime1DownloadHelper
// @supportURL   https://github.com/abcdpm/Hanime1DownloadHelper/issues
// @updateURL    https://github.com/abcdpm/Hanime1DownloadHelper/raw/refs/heads/main/hanime1-download-helper.user.js
// @downloadURL  https://github.com/abcdpm/Hanime1DownloadHelper/raw/refs/heads/main/hanime1-download-helper.user.js
// @match        https://hanime1.me/*
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @connect      hanime1.me
// @connect      vdownload.hembed.com
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    /* =====================================================================
     * 一、纯函数层（不依赖页面/网络，可被 tests/parser.test.js 直接抽取运行）
     * ===================================================================== */
    // ==GM-TEST-BEGIN==
    /* 默认配置（用户可在“设置”面板里修改，保存在 localStorage）。
     * 放在本区块内，保证 normalizeSettings 被单独抽取运行时也能取到兜底值。 */
    var CONFIG = {
        concurrency: 6,             // 同时下载数（1~16）
        startGapSec: 1.5,           // 两个下载任务之间的启动间隔（秒）
        saveAs: false,              // false = 后台静默下载（不弹保存对话框）
        subDir: '',                 // 保存子目录（仅“浏览器 API”下载模式生效，留空=默认下载目录）
        maxQuality: 0,              // 画质上限，0=不限制；1080=最高只下 1080p
        retry: 1,                   // 失败自动重试次数（重试会强制重新解析直链）
        titleSource: 'h3',          // 文件名标题来源：h3=#shareBtn-title（默认）/ title=<title> / og=og:title
        pushEnabled: false,         // 是否启用「推送到 NAS」
        pushEndpoint: '',           // NAS 服务地址，例如 http://192.168.1.10:10093
        pushApiKey: '',             // 服务端 API Key（data/api-key.txt）
        syncEnabled: true,          // 与下载服务自动同步「已下载」记录（服务端 ↔ 浏览器）
        cacheTTL: 10 * 60 * 1000,   // 直链缓存时长（直链签名约 24 小时过期）
        requestGap: [400, 900],     // 列表页解析请求间隔（毫秒，随机取值，避免限流）
        historyLimit: 2000,         // localStorage 中最多保留的已下载记录条数
    };

    var STORAGE_SETTINGS = 'hanime1-dl:settings:v1';
    var STORAGE_HISTORY = 'hanime1-dl:history:v1';
    var STORAGE_CHECKED = 'hanime1-dl:checked:v1';   // 勾选状态：{ videoId: { on, at } }（按 ID 全局，不设过期/上限）
    var STORAGE_LOCK_PREFIX = 'hanime1-dl:lock:';
    var SETTINGS_VERSION = 2;   // 设置结构版本：v2 起默认标题来源由 <title> 改为 #shareBtn-title

    // 多标签页协作：每个标签页一个 ID，用 localStorage 里的短锁避免同一视频被重复下载
    var TAB_ID = 'tab-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
    var LOCK_TTL = 45 * 1000;      // 锁有效期（期间会持续续期）
    var LOCK_RENEW_MS = 15 * 1000; // 续期间隔
    var LOCK_VERIFY_MS = 60;       // 写锁后回读校验的等待时间，降低竞争概率

    var QUALITY_RE = /-(\d{3,4})p\.(?:mp4|m3u8)/i;
    var VARIANT_RE = /\/\d+-(v\d+)-\d+p\./i;
    var SECURE_TS_RE = /[?&]secure=[^&,]+(?:,|%2C)(\d{9,11})/i;

    function decodeEntities(text) {
        return String(text == null ? '' : text)
            .replace(/&amp;/gi, '&')
            .replace(/&#0*38;/g, '&')
            .replace(/&quot;/gi, '"');
    }

    /** 把 "<source src=... size=...>" 这类标签解析成属性表 */
    function readAttributes(tagHtml) {
        var attrs = {};
        var re = /([\w-]+)\s*=\s*"([^"]*)"/g;
        var m;
        while ((m = re.exec(tagHtml)) !== null) {
            attrs[m[1].toLowerCase()] = decodeEntities(m[2]);
        }
        return attrs;
    }

    /**
     * 直链归一化
     * @returns {{url:string, quality:number, variant:string, expiresAt:number}}
     *  · quality   1080 / 720 / 480 / 2160
     *  · variant   'main' 主版本；'v1' 等为站点的内容变体
     *  · expiresAt secure 签名过期时间（毫秒，0 表示解析不到）
     */
    function toCandidate(url) {
        var clean = decodeEntities(url).trim();
        var q = clean.match(QUALITY_RE);
        var v = clean.match(VARIANT_RE);
        var s = clean.match(SECURE_TS_RE);
        return {
            url: clean,
            quality: q ? parseInt(q[1], 10) : 0,
            variant: v ? v[1] : 'main',
            expiresAt: s ? parseInt(s[1], 10) * 1000 : 0,
        };
    }

    /**
     * 从 HTML 文本里提取所有候选直链（兼容下载页 data-url 与播放页 <source>）。
     * 注意：播放页的 <source> 顺序是 720p→480p→1080p，并非从高到低。
     */
    function parseCandidatesFromHtml(html) {
        var text = String(html == null ? '' : html);
        var seen = {};
        var list = [];

        function add(url, qualityHint) {
            var candidate = toCandidate(url);
            if (!candidate.quality && qualityHint > 0) candidate.quality = qualityHint;
            if (!candidate.quality) return;
            if (seen[candidate.url]) return;
            seen[candidate.url] = true;
            list.push(candidate);
        }

        var dataUrlRe = /data-url\s*=\s*"([^"]+)"/gi;
        var m;
        while ((m = dataUrlRe.exec(text)) !== null) add(m[1], 0);

        var sourceRe = /<source\b[^>]*>/gi;
        while ((m = sourceRe.exec(text)) !== null) {
            var attrs = readAttributes(m[0]);
            var src = attrs.src || attrs['data-src'];
            if (!src) continue;
            add(src, parseInt(attrs.size || '', 10) || 0);
        }

        return list;
    }

    /**
     * 选出最高画质。
     *  · 默认只在主版本（无 -vN- 前缀）里挑，避免把“扶他版”等变体当成高画质
     *  · maxQuality 用于“1080p 封顶”这类省空间需求
     */
    function pickBest(candidates, options) {
        var opts = options || {};
        var pool = (candidates || []).filter(function (c) {
            return c && c.url && c.quality > 0;
        });
        if (!pool.length) return null;

        if (opts.preferMain !== false) {
            var main = pool.filter(function (c) { return c.variant === 'main'; });
            if (main.length) pool = main;
        }
        if (opts.maxQuality > 0) {
            var capped = pool.filter(function (c) { return c.quality <= opts.maxQuality; });
            if (capped.length) pool = capped;
        }

        return pool.reduce(function (best, cur) {
            return cur.quality > best.quality ? cur : best;
        }, pool[0]);
    }

    /** 文件名清洗：去掉 Windows 不允许的字符与多余空白 */
    function sanitizeFilename(name) {
        var out = String(name == null ? '' : name)
            .replace(/[\u0000-\u001f\u007f]/g, ' ')
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/^\.+/, '');
        if (out.length > 120) out = out.slice(0, 120).trim();
        return out || 'Hanime1_Video';
    }

    /** 例：标题 [1080p].mp4 / 标题 [v1-2160p].mp4 / [lmsk] 标题 1440p.mp4 */
    function buildFileName(title, candidate) {
        var clean = sanitizeFilename(title);
        var variant = candidate && candidate.variant && candidate.variant !== 'main' ? candidate.variant : '';
        var quality = candidate && candidate.quality ? candidate.quality + 'p' : '';

        var tag = '';
        if (hasResolution(clean)) {
            // 标题里已经写了分辨率（如 “1440p”），不再追加画质，避免出现 “1440p [2160p]”
            tag = variant ? ' [' + variant + ']' : '';
        } else if (variant && quality) {
            tag = ' [' + variant + '-' + quality + ']';
        } else if (variant) {
            tag = ' [' + variant + ']';
        } else if (quality) {
            tag = ' [' + quality + ']';
        } else {
            tag = ' [video]';
        }

        return clean + tag + '.mp4';
    }

    /** 标题里是否已包含分辨率（1080p / 1440P / 2160p / 4K / 8k…） */
    function hasResolution(text) {
        var value = String(text == null ? '' : text);
        return /(?:^|[^0-9a-z])(\d{3,4}p|[48]k)(?![0-9a-z])/i.test(value);
    }

    /**
     * 标题缺少作者/品牌前缀时补上 `[artist] `。
     * 站点把作者放在 #video-artist-name，部分视频标题里不带作者（如 409499），
     * 而另一些标题本身就带（如 [TDonTran] …），因此已包含时不重复添加。
     */
    function mergeArtist(title, artist) {
        var text = String(title == null ? '' : title).trim();
        var name = String(artist == null ? '' : artist).trim().replace(/^\[+|\]+$/g, '').trim();
        if (!text || !name) return text;
        if (text.toLowerCase().indexOf(name.toLowerCase()) !== -1) return text;
        return '[' + name + '] ' + text;
    }

    /** 直链是否还在有效期内（预留 60 秒余量） */
    function isUrlFresh(candidate, now) {
        var ts = now || Date.now();
        if (!candidate || !candidate.expiresAt) return true;
        return candidate.expiresAt - ts > 60 * 1000;
    }

    /** 从 "https://hanime1.me/watch?v=408470" 或 "?v=408470" 里取视频 ID */
    function extractVideoId(href) {
        var m = String(href == null ? '' : href).match(/[?&]v=(\d+)/);
        return m ? m[1] : '';
    }

    /** 去掉站点标题后缀，得到干净的视频标题 */
    function stripSiteSuffix(text) {
        return String(text == null ? '' : text)
            .replace(/\s*[-–—]\s*H動漫[\s\S]*$/, '')
            .replace(/\s*[-–—]\s*Hanime1\.me\s*$/i, '')
            .replace(/^\s*(下載|下载)\s*/, '')
            .replace(/\u00a0/g, ' ')
            .trim();
    }

    /**
     * 按设置的来源挑选标题，缺省时按“title → og → h3”的顺序回退。
     * @param {{title?:string, og?:string, h3?:string}} candidates
     * @param {string} source 'title'（默认，<title>）| 'og'（og:title）| 'h3'（#shareBtn-title）
     */
    function pickTitle(candidates, source) {
        var map = candidates || {};
        var fallback = {
            h3: ['h3', 'title', 'og'],
            title: ['title', 'h3', 'og'],
            og: ['og', 'h3', 'title'],
        };
        var order = fallback[source] || fallback.h3;

        for (var i = 0; i < order.length; i++) {
            var value = String(map[order[i]] == null ? '' : map[order[i]]).trim();
            if (value) return value;
        }
        return '';
    }

    /** 极简 HTML → 纯文本（去标签、解实体） */
    function htmlToText(html) {
        return decodeEntities(String(html == null ? '' : html)
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&#39;|&apos;/gi, "'")
            .replace(/\s+/g, ' '))
            .trim();
    }

    /**
     * 从详情页 HTML 里提取标题候选。
     * 列表页（搜索/首页）下载时用它拿到与详情页一致的文件名。
     * 来源：<title>、og:title、#shareBtn-title / 第一个 <h3>、#video-artist-name
     */
    function parseTitleFromHtml(html) {
        var text = String(html == null ? '' : html);

        var titleTag = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        var ogTag = text.match(/<meta[^>]+property=["']og:title["'][^>]*>/i);
        var ogContent = ogTag ? (ogTag[0].match(/content=["']([^"']*)["']/i) || [])[1] : '';
        var h3Tag = text.match(/<h3[^>]*id=["']shareBtn-title["'][^>]*>([\s\S]*?)<\/h3>/i) ||
            text.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
        var artistTag = text.match(/<a[^>]*id=["']video-artist-name["'][^>]*>([\s\S]*?)<\/a>/i);

        return {
            title: stripSiteSuffix(htmlToText(titleTag ? titleTag[1] : '')),
            og: stripSiteSuffix(htmlToText(ogContent || '')),
            h3: htmlToText(h3Tag ? h3Tag[1] : ''),
            artist: htmlToText(artistTag ? artistTag[1] : ''),
        };
    }

    /** 按设置来源 + 作者前缀，生成最终标题 */
    function buildResolvedTitle(parts, source) {
        var map = parts || {};
        return mergeArtist(pickTitle(map, source), map.artist);
    }

    /** 进度百分比文本；非确定长度进度返回空串，超过 100% 时封顶 */
    function formatPercent(progress) {
        if (!progress || !progress.lengthComputable || !progress.total) return '';
        return Math.min(100, Math.floor((progress.loaded / progress.total) * 100)) + '%';
    }

    /** 百分比数值（用于进度条宽度），未知时返回 -1 */
    function progressValue(progress) {
        if (!progress || !progress.lengthComputable || !progress.total) return -1;
        return Math.min(100, Math.floor((progress.loaded / progress.total) * 100));
    }

    /** 读取用户设置并做范围校正（纯函数，便于测试） */
    function normalizeSettings(raw, defaults) {
        var base = defaults || {};
        var src = raw || {};

        function int(value, fallback, min, max) {
            var n = parseInt(value, 10);
            if (isNaN(n)) n = fallback;
            return Math.min(max, Math.max(min, n));
        }
        function float(value, fallback, min, max) {
            var n = parseFloat(value);
            if (isNaN(n)) n = fallback;
            return Math.min(max, Math.max(min, n));
        }
        function oneOf(value, allowed, fallback) {
            var text = String(value == null ? fallback : value);
            return allowed.indexOf(text) === -1 ? fallback : text;
        }

        var gapDefaults = (base.requestGap && base.requestGap.length === 2) ? base.requestGap : CONFIG.requestGap;
        var gapSrc = (src.requestGap && src.requestGap.length === 2) ? src.requestGap : gapDefaults;
        var gapMin = int(gapSrc[0], gapDefaults[0], 0, 10000);
        var gapMax = int(gapSrc[1], gapDefaults[1], 0, 10000);
        if (gapMin > gapMax) {
            var swap = gapMin;
            gapMin = gapMax;
            gapMax = swap;
        }

        return {
            concurrency: int(src.concurrency, base.concurrency, 1, 16),
            startGapSec: float(src.startGapSec, base.startGapSec, 0, 30),
            saveAs: src.saveAs != null ? !!src.saveAs : !!base.saveAs,
            subDir: String(src.subDir != null ? src.subDir : (base.subDir || ''))
                .replace(/[\\:*?"<>|]/g, '')
                .replace(/^\/+|\/+$/g, '')
                .trim(),
            maxQuality: int(src.maxQuality, base.maxQuality, 0, 4320),
            retry: int(src.retry, base.retry, 0, 5),
            titleSource: oneOf(src.titleSource, ['title', 'og', 'h3'], base.titleSource || 'h3'),
            pushEnabled: src.pushEnabled != null ? !!src.pushEnabled : !!base.pushEnabled,
            pushEndpoint: normalizePushEndpoint(src.pushEndpoint != null ? src.pushEndpoint : base.pushEndpoint),
            pushApiKey: String(src.pushApiKey != null ? src.pushApiKey : (base.pushApiKey || '')).trim(),
            syncEnabled: src.syncEnabled != null ? !!src.syncEnabled : (base.syncEnabled !== false),
            cacheTTL: int(src.cacheTTL, base.cacheTTL != null ? base.cacheTTL : CONFIG.cacheTTL, 60 * 1000, 24 * 60 * 60 * 1000),
            requestGap: [gapMin, gapMax],
            historyLimit: int(src.historyLimit, base.historyLimit != null ? base.historyLimit : CONFIG.historyLimit, 100, 20000),
        };
    }

    /** 记录一次下载，返回新的历史对象（按 at 保留最新的 limit 条） */
    function addHistoryEntry(history, videoId, entry, limit) {
        var max = limit || 2000;
        var old = history || {};
        var list = [];

        Object.keys(old).forEach(function (key) {
            if (key !== videoId) list.push({ id: key, entry: old[key] });
        });
        list.push({ id: videoId, entry: entry });

        // 数字型 key 在对象里会被自动排序，因此按时间戳而非 key 顺序淘汰
        list.sort(function (a, b) {
            return ((b.entry && b.entry.at) || 0) - ((a.entry && a.entry.at) || 0);
        });

        var out = {};
        list.slice(0, max).forEach(function (item) { out[item.id] = item.entry; });
        return out;
    }
    /** 统一推送地址：去掉末尾斜杠、补全 http(s) 前缀 */
    function normalizePushEndpoint(value) {
        var text = String(value == null ? '' : value).trim();
        if (!text) return '';
        if (!/^https?:\/\//i.test(text)) text = 'http://' + text;
        return text.replace(/\/+$/, '');
    }

    /** 组装推送到 NAS 的 payload（服务端按 fileName 落盘） */
    function buildPushPayload(input) {
        var data = input || {};
        var candidate = data.candidate || null;
        var title = String(data.title || '').trim();
        return {
            videoId: String(data.videoId || ''),
            title: title,
            url: candidate && candidate.url ? candidate.url : '',
            quality: candidate && candidate.quality ? candidate.quality : 0,
            fileName: buildFileName(title, candidate),
            referer: data.referer || 'https://hanime1.me/',
            source: 'hanime1-userscript',
        };
    }
    /**
     * 把下载服务返回的已下载列表并入本地记录：已存在的条目保持不动（本地记录的
     * 文件名/时间更可信），只补充缺失的；条目带 source 标记来源（nas / browser）。
     * @returns {{history:Object, added:string[]}}
     */
    function mergeSyncedHistory(history, list, now) {
        var out = {};
        var base = history || {};
        Object.keys(base).forEach(function (id) { out[id] = base[id]; });

        var added = [];
        (list || []).forEach(function (item) {
            if (!item) return;
            var id = String(item.videoId || '').trim();
            if (!id || out[id]) return;
            var at = Date.parse(item.at);
            out[id] = {
                title: String(item.title || ''),
                fileName: String(item.fileName || ''),
                quality: parseInt(item.quality, 10) || 0,
                at: isNaN(at) ? (now || Date.now()) : at,
                source: String(item.source || 'nas'),
            };
            added.push(id);
        });

        return { history: out, added: added };
    }

    /**
     * 合并两份「勾选状态」：每个视频 ID 各自「后写胜出」（LWW，比 at），
     * at 相等时「取消优先」（避免误复活）；不同 ID 互不影响。
     * 按需求**不设过期时间、不设条数上限**：旧条目一律保留，不做淘汰。
     * @param {Object} current 已存储的 { videoId: { on:boolean, at:number } }
     * @param {Object} patch   本次变更 { videoId: { on:boolean, at:number } }
     * @returns {Object} 合并后的新对象（不修改入参）
     */
    function mergeCheckedState(current, patch) {
        function read(map) {
            var out = {};
            if (!map || typeof map !== 'object') return out;
            Object.keys(map).forEach(function (key) {
                var id = String(key || '').trim();
                var item = map[key];
                if (!id || !item || typeof item !== 'object') return;
                var at = Number(item.at);
                if (!isFinite(at) || at < 0) return;
                out[id] = { on: !!item.on, at: at };
            });
            return out;
        }

        var base = read(current);
        var incoming = read(patch);
        Object.keys(incoming).forEach(function (id) {
            var next = incoming[id];
            var prev = base[id];
            if (!prev || next.at > prev.at) {
                base[id] = next;
            } else if (next.at === prev.at && !next.on) {
                base[id] = next;   // 同一时刻：取消优先
            }
        });
        return base;
    }

    /** 某个视频当前是否处于「已勾选」状态 */
    function isCheckedEntry(map, videoId) {
        var id = String(videoId || '').trim();
        if (!id || !map || typeof map !== 'object') return false;
        var item = map[id];
        return !!(item && item.on);
    }
    // ==GM-TEST-END==


    /* =====================================================================
     * 二、设置与「已下载」记录（localStorage）
     * ===================================================================== */
    var settingsCache = null;
    var historyCache = null;

    function readStorage(key, fallback) {
        try {
            var raw = window.localStorage.getItem(key);
            if (!raw) return fallback;
            var parsed = JSON.parse(raw);
            return parsed == null ? fallback : parsed;
        } catch (err) {
            return fallback;
        }
    }

    function writeStorage(key, value) {
        try {
            window.localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (err) {
            console.warn('[Hanime1 下载助手] localStorage 写入失败', err);
            return false;
        }
    }

    function removeStorage(key) {
        try {
            window.localStorage.removeItem(key);
            return true;
        } catch (err) {
            return false;
        }
    }

    function parseJson(text, fallback) {
        try {
            var value = JSON.parse(text);
            return value == null ? fallback : value;
        } catch (err) {
            return fallback;
        }
    }

    function withSettingsVersion(settings) {
        var out = {};
        Object.keys(settings || {}).forEach(function (key) { out[key] = settings[key]; });
        out.__v = SETTINGS_VERSION;
        return out;
    }

    function getSettings() {
        if (!settingsCache) {
            var stored = readStorage(STORAGE_SETTINGS, null);
            settingsCache = normalizeSettings(stored, CONFIG);

            // 旧版本（无 __v 或 __v < 2）的默认标题来源是 <title>，升级后迁移到新的默认值
            var version = (stored && stored.__v) || 1;
            if (stored && version < SETTINGS_VERSION) {
                settingsCache.titleSource = CONFIG.titleSource;
                writeStorage(STORAGE_SETTINGS, withSettingsVersion(settingsCache));
            }
        }
        return settingsCache;
    }

    function saveSettings(patch) {
        // 先读 localStorage 里的最新值，避免覆盖其他标签页刚改的设置
        var latest = normalizeSettings(readStorage(STORAGE_SETTINGS, null), CONFIG);
        Object.keys(patch || {}).forEach(function (key) { latest[key] = patch[key]; });
        settingsCache = normalizeSettings(latest, CONFIG);
        writeStorage(STORAGE_SETTINGS, withSettingsVersion(settingsCache));
        return settingsCache;
    }

    function getHistory() {
        if (!historyCache) historyCache = readStorage(STORAGE_HISTORY, {}) || {};
        return historyCache;
    }

    function isDownloaded(videoId) {
        return !!(videoId && getHistory()[videoId]);
    }

    function markDownloaded(videoId, info) {
        if (!videoId) return;
        // 重新读取最新记录，避免覆盖其他标签页刚写入的条目
        var latest = readStorage(STORAGE_HISTORY, {}) || {};
        historyCache = addHistoryEntry(latest, videoId, {
            title: (info && info.title) || '',
            fileName: (info && info.fileName) || '',
            quality: (info && info.quality) || 0,
            at: Date.now(),
            source: (info && info.source) || 'local',
        }, getSettings().historyLimit);
        writeStorage(STORAGE_HISTORY, historyCache);
        scheduleStateUpload();
    }

    function clearHistory() {
        historyCache = {};
        writeStorage(STORAGE_HISTORY, historyCache);
    }

    function historyCount() {
        return Object.keys(getHistory()).length;
    }

    /* ---- 勾选状态持久化（按视频 ID 全局，跨刷新 / 跨标签页，不设过期/上限） ---- */
    var checkedCache = null;
    var lastCheckedAt = 0;

    function normalizeChecked(raw) {
        return mergeCheckedState(raw, {});
    }

    function getChecked() {
        if (!checkedCache) checkedCache = normalizeChecked(readStorage(STORAGE_CHECKED, null));
        return checkedCache;
    }

    function isCheckedId(videoId) {
        return isCheckedEntry(getChecked(), videoId);
    }

    /** 本轮写入用的时间戳：保证同一标签页内单调递增（同毫秒连续操作也能分出先后） */
    function nextCheckedAt() {
        var now = Date.now();
        if (now <= lastCheckedAt) now = lastCheckedAt + 1;
        lastCheckedAt = now;
        return now;
    }

    /** 合并写入勾选状态：先读最新再 patch 合并，绝不整块覆盖其它标签页的改动 */
    function saveCheckedPatch(patch) {
        var latest = normalizeChecked(readStorage(STORAGE_CHECKED, null));
        var merged = mergeCheckedState(latest, patch);
        checkedCache = merged;
        writeStorage(STORAGE_CHECKED, merged);
        return merged;
    }

    function markChecked(videoId, on) {
        var id = String(videoId || '').trim();
        if (!id) return;
        var patch = {};
        patch[id] = { on: !!on, at: nextCheckedAt() };
        saveCheckedPatch(patch);
    }

    /* ---- 多标签页：同一视频的短锁 + 变更同步 ---- */
    function lockKey(videoId) {
        return STORAGE_LOCK_PREFIX + videoId;
    }

    /** 尝试获取某视频的下载锁（写后回读校验，降低两个标签页同时拿到锁的概率） */
    function acquireVideoLock(job) {
        if (!job.videoId) return Promise.resolve(true);
        job.lockToken = job.lockToken || (TAB_ID + '-' + Math.random().toString(36).slice(2, 8));

        var key = lockKey(job.videoId);
        var now = Date.now();
        var existing = readStorage(key, null);
        if (existing && existing.tab !== TAB_ID && now - (existing.at || 0) < LOCK_TTL) {
            return Promise.resolve(false);
        }

        writeStorage(key, { tab: TAB_ID, token: job.lockToken, at: now });

        return sleep(LOCK_VERIFY_MS).then(function () {
            var current = readStorage(key, null);
            return !!(current && current.tab === TAB_ID && current.token === job.lockToken);
        });
    }

    function renewVideoLock(job) {
        if (!job.videoId || !job.lockToken) return;
        var key = lockKey(job.videoId);
        var current = readStorage(key, null);
        if (current && (current.tab !== TAB_ID || current.token !== job.lockToken)) return;
        writeStorage(key, { tab: TAB_ID, token: job.lockToken, at: Date.now() });
    }

    function releaseVideoLock(job) {
        if (!job.videoId || !job.lockToken) return;
        var key = lockKey(job.videoId);
        var current = readStorage(key, null);
        if (current && current.tab === TAB_ID && current.token === job.lockToken) removeStorage(key);
    }

    function makeSkippedError() {
        var err = new Error('其他标签页正在下载');
        err.skipped = true;
        return err;
    }

    function refreshDownloadedCards() {
        var cards = document.querySelectorAll('[' + HISTORY_BTN_ATTR + ']');
        for (var i = 0; i < cards.length; i++) {
            setCardDownloaded(cards[i], isDownloaded(cards[i].getAttribute(HISTORY_BTN_ATTR)));
        }
        updateDockState();
    }

    /** 把持久化的勾选状态应用到当前页卡片；已下载的跳过并补写「取消」墓碑 */
    function applyCheckedToCards() {
        var map = getChecked();
        var stale = {};
        var now = 0;
        Array.prototype.forEach.call(document.querySelectorAll(CARD_SELECTOR), function (card) {
            var id = card.getAttribute(HISTORY_BTN_ATTR);
            if (!id) return;
            var check = card.querySelector('.gm-dl-check');
            if (check && check._gmManual) return;   // 本次会话里用户手动勾选的已下载卡片，不被恢复逻辑覆盖
            var wanted = isCheckedEntry(map, id);
            if (wanted && isDownloaded(id)) {
                if (!now) now = nextCheckedAt();
                stale[id] = { on: false, at: now };
                wanted = false;
            }
            setCardSelected(card, wanted);
        });
        if (Object.keys(stale).length) saveCheckedPatch(stale);
        updateDockState();
    }

    /** 用户手动切换某张卡片的勾选：更新 DOM 并持久化（点击与 change 事件共用） */
    function userSetCardSelected(card, selected) {
        setCardSelected(card, selected);
        var id = card.getAttribute(HISTORY_BTN_ATTR);
        var check = card.querySelector('.gm-dl-check');
        if (check) check._gmManual = !!(selected && id && isDownloaded(id));
        if (id) markChecked(id, selected);
        updateDockState();
    }

    /** 其他标签页改了设置/下载记录时，同步内存缓存与页面 UI */
    function setupCrossTabSync() {
        if (typeof window.addEventListener !== 'function') return;
        if (window.__gmDlCrossTabSync) return;
        window.__gmDlCrossTabSync = true;

        window.addEventListener('storage', function (event) {
            if (!event || !event.key) return;
            if (event.key === STORAGE_HISTORY) {
                historyCache = parseJson(event.newValue, {});
                refreshDownloadedCards();
            } else if (event.key === STORAGE_CHECKED) {
                checkedCache = normalizeChecked(parseJson(event.newValue, null));
                applyCheckedToCards();
            } else if (event.key === STORAGE_SETTINGS) {
                settingsCache = normalizeSettings(parseJson(event.newValue, null), CONFIG);
                updateDockState();
            }
        });
    }

    /* =====================================================================
     * 三、直链解析（带请求节流与缓存）
     * ===================================================================== */
    var ORIGIN = location.origin;
    var CARD_SELECTOR = '.video-item-container';
    var HISTORY_BTN_ATTR = 'data-gm-video';
    var resolvedCache = {};

    function sleep(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    var requestChain = Promise.resolve();
    /** 串行化网络请求并加入随机间隔，避免列表页批量解析时被站点限流 */
    function serializeRequest(task) {
        var gapRange = getSettings().requestGap;
        var gap = gapRange[0] + Math.random() * Math.max(0, gapRange[1] - gapRange[0]);
        var run = requestChain.then(function () { return sleep(gap); }).then(task);
        requestChain = run.catch(function () { });
        return run;
    }

    function fetchText(url) {
        return fetch(url, {
            credentials: 'include',
            headers: { Accept: 'text/html,application/xhtml+xml' },
        }).then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.text();
        });
    }

    function readCachedLink(videoId, force) {
        if (force) return null;
        var hit = resolvedCache[videoId];
        if (!hit) return null;
        if (Date.now() - hit.at > getSettings().cacheTTL) return null;
        if (!isUrlFresh(hit.best)) return null;
        return hit;
    }

    /**
     * 给定视频 ID 解析出最高画质直链，并同时解析出「详情页标题」。
     * 优先请求体积小的下载页（约 30KB，是播放页的 1/20~1/30），
     * 未登录/下载页不可用时再回退播放页（约 600~900KB）。
     * @returns {Promise<{best:Object, title:string, at:number}>}
     */
    function resolveBestLink(videoId, options) {
        var opts = options || {};
        var cached = readCachedLink(videoId, opts.force);
        if (cached) return Promise.resolve(cached);

        var candidates = [];
        var titleParts = null;
        var lastError = null;

        return serializeRequest(function () {
            return fetchText(ORIGIN + '/download?v=' + encodeURIComponent(videoId));
        }).then(function (html) {
            candidates = parseCandidatesFromHtml(html);
            titleParts = parseTitleFromHtml(html);
        }, function (err) {
            lastError = err;
        }).then(function () {
            if (candidates.length) return null;
            return serializeRequest(function () {
                return fetchText(ORIGIN + '/watch?v=' + encodeURIComponent(videoId));
            }).then(function (html) {
                candidates = parseCandidatesFromHtml(html);
                titleParts = parseTitleFromHtml(html);
            }, function (err) {
                lastError = lastError || err;
            });
        }).then(function () {
            if (!candidates.length) {
                throw lastError || new Error('未解析到视频直链（可能需要登录或通过 Cloudflare 验证）');
            }
            var entry = {
                best: pickBest(candidates, { maxQuality: getSettings().maxQuality }),
                title: buildResolvedTitle(titleParts, getSettings().titleSource),
                at: Date.now(),
            };
            resolvedCache[videoId] = entry;
            return entry;
        });
    }


    /* =====================================================================
     * 四、样式 / 轻提示 / 右上角通知
     * ===================================================================== */
    var STYLE_ID = 'gm-dl-style';
    var NOTIFY_ID = 'gm-dl-notify';

    var CSS_TEXT = `
/* ---- 列表页卡片 ---- */
.gm-dl-btn{position:absolute;top:6px;left:6px;z-index:21;min-width:30px;height:30px;padding:0 7px;border:0;border-radius:6px;background:rgba(0,0,0,.7);color:#fff;font-size:13px;font-weight:600;line-height:30px;text-align:center;cursor:pointer;opacity:0;transition:opacity .15s ease,background-color .15s ease;font-family:inherit;box-sizing:border-box}
.video-item-container{position:relative}
.thumb-container{position:relative}
.gm-thumb-ctl{position:absolute;top:0;left:0;right:0;bottom:0;z-index:20;pointer-events:none}
.gm-thumb-ctl>*{pointer-events:auto}
.video-item-container:hover .gm-dl-btn,.gm-dl-btn:focus{opacity:1}
.gm-dl-btn[data-state="queued"]{background:#6c757d;opacity:1}
.gm-dl-btn[data-state="busy"]{background:#17a2b8;opacity:1}
.gm-dl-btn[data-state="downloading"]{background:#007bff;opacity:1}
.gm-dl-btn[data-state="done"]{background:#28a745;opacity:1}
.gm-dl-btn[data-state="error"]{background:#dc3545;opacity:1}
.gm-dl-check-wrap{position:absolute;top:6px;right:6px;z-index:21;line-height:0}
.gm-dl-check{width:22px;height:22px;margin:0;padding:0;border:2px solid #fff;border-radius:5px;background:rgba(0,0,0,.55);cursor:pointer;box-sizing:border-box;position:relative;appearance:none;-webkit-appearance:none;outline:none}
.gm-dl-check[aria-checked="true"]{background:#007bff;border-color:#007bff}
.gm-dl-check[aria-checked="true"]::after{content:"✓";position:absolute;left:0;top:0;right:0;bottom:0;display:flex;align-items:center;justify-content:center;font-size:14px;line-height:1;color:#fff}
.gm-dl-downloaded{opacity:.45}
.gm-dl-downloaded .gm-dl-check{cursor:not-allowed}
.gm-dl-badge{position:absolute;left:6px;bottom:8px;z-index:21;background:rgba(40,167,69,.95);color:#fff;font-size:11px;line-height:1.6;padding:0 6px;border-radius:4px;pointer-events:none}
@media (hover:none){.gm-dl-btn{opacity:.92;min-width:34px;height:34px;line-height:34px}}

/* ---- 下载页按钮 ---- */
.gm-direct-link{display:inline-block;text-decoration:none;color:#fff;background-color:#007bff;border-radius:5px;cursor:pointer;margin-left:8px;vertical-align:middle;text-align:center;padding:5px 10px;font-size:14px;line-height:1.2;border:0;font-family:inherit;box-sizing:border-box}
.gm-direct-link[data-state="busy"]{background-color:#17a2b8}
.gm-direct-link[data-state="done"]{background-color:#28a745}
.gm-direct-link[data-state="error"]{background-color:#dc3545}
.gm-best-bar{margin:12px 0;padding:10px 12px;border-radius:6px;background:#1f1f1f;color:#fff;font-size:14px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}

/* ---- 播放页按钮（图标垂直居中） ---- */
.gm-watch-inner{background-color:#007bff !important;color:#fff !important;display:inline-flex !important;align-items:center;justify-content:center;gap:4px;line-height:1.2}
.gm-watch-inner i.material-icons{font-size:18px !important;line-height:18px !important;height:18px !important;display:inline-block;vertical-align:middle !important;margin:0 4px 0 0 !important;padding:0 !important;position:static !important;top:auto !important;left:auto !important;transform:none !important}
.gm-watch-btn[data-state="done"] .gm-watch-inner{background-color:#28a745 !important}
.gm-watch-btn[data-state="error"] .gm-watch-inner{background-color:#dc3545 !important}
.gm-push-inner{background-color:#28a745 !important}
.gm-push-btn[data-state="done"] .gm-push-inner{background-color:#28a745 !important}
.gm-push-btn[data-state="error"] .gm-push-inner{background-color:#dc3545 !important}

/* ---- 轻提示 ---- */
.gm-toast{position:fixed;left:50%;bottom:40px;transform:translateX(-50%);z-index:2147483200;max-width:80vw;padding:10px 16px;border-radius:6px;background:rgba(0,0,0,.85);color:#fff;font-size:13px;line-height:1.4;box-shadow:0 4px 16px rgba(0,0,0,.35)}
.gm-toast[data-type="error"]{background:rgba(200,35,51,.95)}
`;

    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        var style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = CSS_TEXT + MORE_CSS;
        (document.head || document.documentElement).appendChild(style);
    }

    function toast(message, type) {
        if (!document.body) return;
        var el = document.createElement('div');
        el.className = 'gm-toast';
        el.setAttribute('data-type', type || 'info');
        el.textContent = message;
        document.body.appendChild(el);
        setTimeout(function () { el.remove(); }, 3200);
    }

    /** 从状态文案里取百分比部分（如 "45% · 1080p" → "45%"），没有则返回兜底文案 */
    function progressHead(text, fallback) {
        var first = String(text == null ? '' : text).split(' ')[0];
        return /^\d+%$/.test(first) ? first : fallback;
    }

    var MORE_CSS = `
/* ---- 右上角通知栏 ---- */
.gm-notify-panel{position:fixed;top:16px;right:16px;z-index:2147483000;width:320px;max-width:calc(100vw - 32px);display:flex;flex-direction:column;gap:8px;pointer-events:none}
.gm-notify-item{pointer-events:auto;position:relative;background:rgba(20,20,20,.96);color:#fff;border-radius:8px;padding:10px 12px 11px;box-shadow:0 8px 24px rgba(0,0,0,.45);font-size:12px;line-height:1.4;border-left:3px solid #007bff}
.gm-notify-item[data-state="done"]{border-left-color:#28a745}
.gm-notify-item[data-state="error"]{border-left-color:#dc3545}
.gm-notify-title{font-weight:600;padding-right:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gm-notify-status{margin-top:2px;color:#c9c9c9;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gm-notify-bar{margin-top:6px;height:4px;border-radius:2px;background:rgba(255,255,255,.16);overflow:hidden}
.gm-notify-bar i{display:block;height:100%;width:0;background:#007bff;transition:width .2s ease}
.gm-notify-item[data-state="done"] .gm-notify-bar i{background:#28a745}
.gm-notify-item[data-state="error"] .gm-notify-bar i{background:#dc3545}
.gm-notify-actions{margin-top:8px;display:flex;gap:6px}
.gm-notify-actions button{background:#2f2f2f;color:#eaeaea;border:1px solid #444;border-radius:5px;padding:3px 9px;font-size:12px;cursor:pointer;font-family:inherit}
.gm-notify-actions button:hover{background:#3a3a3a}
.gm-notify-close{position:absolute;top:3px;right:6px;background:none;border:0;color:#9a9a9a;font-size:16px;line-height:1;cursor:pointer;padding:2px}

/* ---- 底部工具条 ---- */
.gm-dl-dock{position:fixed;bottom:16px;z-index:2147482000;display:flex;align-items:center;gap:8px;background:rgba(20,20,20,.95);color:#fff;border-radius:10px;padding:8px 10px;font-size:12px;box-shadow:0 6px 20px rgba(0,0,0,.45)}
.gm-dl-dock-left{left:16px}
.gm-dl-dock-right{right:16px}
.gm-dl-dock button{background:#2f2f2f;color:#eaeaea;border:1px solid #444;border-radius:6px;padding:6px 12px;font-size:12px;cursor:pointer;font-family:inherit}
.gm-dl-dock button:hover{background:#3a3a3a}
.gm-dl-dock .gm-dl-start{background:#007bff;border-color:#007bff}
.gm-dl-dock .gm-dl-start:hover{background:#0b8df0}
.gm-dl-dock .gm-dl-start[disabled]{opacity:.45;cursor:not-allowed}
.gm-dl-dock .gm-dl-count{color:#a9a9a9;margin-left:2px}

/* ---- 右下角设置按钮（与下载按钮并排，文字形式）---- */
.gm-dl-dock .gm-dl-push{background:#28a745;border-color:#28a745;color:#fff}
.gm-dl-dock .gm-dl-push:hover{background:#2fbf52}
.gm-dl-dock .gm-dl-push[disabled]{opacity:.45;cursor:not-allowed}

/* ---- 设置弹窗 ---- */
.gm-dl-mask{position:fixed;inset:0;background:rgba(0,0,0,.65);z-index:2147483100;display:flex;align-items:center;justify-content:center}
.gm-dl-modal{width:380px;max-width:calc(100vw - 32px);max-height:calc(100vh - 64px);overflow:auto;background:#1e1e1e;color:#eee;border-radius:10px;padding:16px;font-size:13px;box-shadow:0 16px 48px rgba(0,0,0,.6)}
.gm-dl-modal h4{margin:0 0 14px;font-size:15px}
.gm-dl-field{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px}
.gm-dl-field label{color:#bbb;flex:0 0 auto}
.gm-dl-field input[type="number"],.gm-dl-field input[type="text"],.gm-dl-field select{width:150px;background:#2a2a2a;color:#fff;border:1px solid #3a3a3a;border-radius:6px;padding:5px 8px;font-size:13px;font-family:inherit}
.gm-dl-hint{color:#888;font-size:11px;line-height:1.5;margin:-4px 0 10px}
.gm-dl-modal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
.gm-dl-modal-actions .gm-dl-reset{margin-right:auto}
.gm-dl-group{margin:14px 0 10px;padding-top:10px;border-top:1px solid #333;color:#8ab4f8;font-size:12px;font-weight:600}
.gm-dl-group:first-of-type{margin-top:0;padding-top:0;border-top:0}
.gm-dl-pair{display:flex;align-items:center;gap:6px;color:#888}
.gm-dl-pair input[type="number"]{width:64px}
.gm-dl-modal-actions button{border-radius:6px;padding:6px 14px;font-size:13px;cursor:pointer;border:1px solid #444;background:#2f2f2f;color:#eaeaea;font-family:inherit}
.gm-dl-modal-actions .gm-dl-primary{background:#007bff;border-color:#007bff;color:#fff}
`;


    function ensureNotifyPanel() {
        var panel = document.getElementById(NOTIFY_ID);
        if (panel) return panel;
        panel = document.createElement('div');
        panel.id = NOTIFY_ID;
        panel.className = 'gm-notify-panel';
        (document.body || document.documentElement).appendChild(panel);
        return panel;
    }

    /** 右上角通知条目：标题 / 状态 / 进度条 / 重试 / 取消 */
    function notifyCreate(job) {
        var panel = ensureNotifyPanel();
        var item = document.createElement('div');
        item.className = 'gm-notify-item';
        item.setAttribute('data-state', 'queued');
        item.innerHTML =
            '<button type="button" class="gm-notify-close" title="关闭">\u00d7</button>' +
            '<div class="gm-notify-title"></div>' +
            '<div class="gm-notify-status">排队中…</div>' +
            '<div class="gm-notify-bar"><i></i></div>' +
            '<div class="gm-notify-actions">' +
            '<button type="button" class="gm-notify-retry" hidden>重试</button>' +
            '<button type="button" class="gm-notify-cancel">取消</button>' +
            '</div>';

        var titleNode = item.querySelector('.gm-notify-title');
        titleNode.textContent = job.title || ('视频 ' + job.videoId);
        titleNode.title = job.title || '';
        item.querySelector('.gm-notify-bar').style.display = 'none';

        item.querySelector('.gm-notify-close').addEventListener('click', function () { item.remove(); });
        item.querySelector('.gm-notify-cancel').addEventListener('click', function () { cancelJob(job); });
        item.querySelector('.gm-notify-retry').addEventListener('click', function () { retryJob(job); });

        panel.insertBefore(item, panel.firstChild);
        while (panel.children.length > 30) panel.removeChild(panel.lastChild);
        job.node = item;
        return item;
    }

    /** 解析出详情页标题后，同步更新任务与通知条目上的标题 */
    function setJobTitle(job, title) {
        var clean = String(title || '').trim();
        if (!clean || clean === job.title) return;
        job.title = clean;
        if (job.node && job.node.parentNode) {
            var node = job.node.querySelector('.gm-notify-title');
            if (node) {
                node.textContent = clean;
                node.title = clean;
            }
        }
    }

    function notifyUpdate(job, state, text, percent) {
        var item = job.node;
        if (!item || !item.parentNode) return;
        item.setAttribute('data-state', state);
        item.querySelector('.gm-notify-status').textContent = text || '';

        var bar = item.querySelector('.gm-notify-bar');
        if (percent == null || percent < 0) {
            bar.style.display = 'none';
        } else {
            bar.style.display = '';
            bar.querySelector('i').style.width = percent + '%';
        }
        item.querySelector('.gm-notify-retry').hidden = state !== 'error';
        item.querySelector('.gm-notify-cancel').hidden = !(state === 'busy' || state === 'downloading');

        if (state === 'skipped') {
            item.querySelector('.gm-notify-cancel').hidden = true;
            setTimeout(function () { if (item.parentNode) item.remove(); }, 3000);
        }
        if (state === 'done') {
            setTimeout(function () { if (item.parentNode) item.remove(); }, 4000);
        }
    }


    /* =====================================================================
     * 五、下载器：并发调度 + 通知 + 已下载记录 + 失败重试
     * ===================================================================== */
    function buildDownloadName(title, candidate) {
        var base = buildFileName(title, candidate);
        var dir = getSettings().subDir;
        return dir ? dir + '/' + base : base;
    }

    function makeCancelledError() {
        var err = new Error('已取消');
        err.cancelled = true;
        return err;
    }

    function gmDownload(candidate, fileName, options) {
        var opts = options || {};
        return new Promise(function (resolve, reject) {
            if (typeof GM_download !== 'function') {
                // 管理器不支持 GM_download 时的兜底：交给浏览器原生下载
                var a = document.createElement('a');
                a.href = candidate.url;
                a.download = fileName;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                document.body.appendChild(a);
                a.click();
                a.remove();
                resolve();
                return;
            }

            var request = GM_download({
                url: candidate.url,
                name: fileName,
                saveAs: opts.saveAs != null ? opts.saveAs : getSettings().saveAs,
                onprogress: opts.onprogress,
                onload: function () { resolve(); },
                onerror: function (err) {
                    reject(new Error((err && (err.error || err.details)) || '下载失败'));
                },
                ontimeout: function () { reject(new Error('下载超时')); },
            });

            if (typeof opts.onRequest === 'function') opts.onRequest(request);
        });
    }

    var scheduler = { active: 0, queue: [], lastStart: 0, timer: null };

    function createJob(options) {
        return {
            videoId: options.videoId,
            title: options.title,
            candidate: options.candidate || null,
            btn: options.btn || null,
            card: options.card || null,
            onStage: options.onStage || null,
            attempts: 0,
            cancelled: false,
            inFlight: false,
            request: null,
            node: null,
            fileName: '',
            state: 'idle',
        };
    }

    function enqueueJob(job) {
        if (job.inFlight || scheduler.queue.indexOf(job) !== -1) return job;
        job.cancelled = false;
        job.state = 'queued';
        scheduler.queue.push(job);
        setJobStage(job, 'queued', '排队中…');
        pumpScheduler();
        return job;
    }

    /** 按“同时下载数 + 启动间隔”调度队列 */
    function pumpScheduler() {
        var settings = getSettings();
        while (scheduler.active < settings.concurrency && scheduler.queue.length) {
            var gap = settings.startGapSec * 1000;
            var wait = scheduler.lastStart ? gap - (Date.now() - scheduler.lastStart) : 0;
            if (wait > 0) {
                if (!scheduler.timer) {
                    scheduler.timer = setTimeout(function () {
                        scheduler.timer = null;
                        pumpScheduler();
                    }, wait);
                }
                return;
            }

            var job = scheduler.queue.shift();
            if (job.cancelled) {
                setJobStage(job, 'idle', '已取消');
                continue;
            }
            scheduler.active++;
            scheduler.lastStart = Date.now();
            startJob(job);
        }
    }

    function startJob(job) {
        job.inFlight = true;
        job.state = 'running';
        if (!job.node || !job.node.parentNode) notifyCreate(job);   // 重试时复用原通知条目
        updateDockState();

        // 下载期间持续续期，避免锁过期后被其他标签页抢走
        var renewTimer = setInterval(function () { renewVideoLock(job); }, LOCK_RENEW_MS);

        runJob(job).then(function () {
            clearInterval(renewTimer);
            releaseVideoLock(job);
            job.inFlight = false;
            scheduler.active = Math.max(0, scheduler.active - 1);
            updateDockState();
            pumpScheduler();
        });
    }

    function setJobStage(job, state, text, percent) {
        job.state = state;
        job.statusText = text;
        if (job.node) notifyUpdate(job, state, text, percent);
        if (typeof job.onStage === 'function') job.onStage(state, text, percent);
        updateCardStage(job, state, text, percent);
    }


    /** 卡片按钮状态（文字尽量短，进度显示百分比） */
    function updateCardStage(job, state, text, percent) {
        var btn = job.btn;
        if (!btn) return;

        if (state === 'queued') {
            btn.setAttribute('data-state', 'queued');
            btn.textContent = '排队';
        } else if (state === 'busy') {
            btn.setAttribute('data-state', 'busy');
            btn.textContent = '解析';
        } else if (state === 'downloading') {
            btn.setAttribute('data-state', 'downloading');
            btn.textContent = percent >= 0 ? (percent + '%') : '下载';
        } else if (state === 'done') {
            btn.setAttribute('data-state', 'done');
            btn.textContent = '\u2713';
            btn.title = text || '已下载';
        } else if (state === 'error') {
            btn.setAttribute('data-state', 'error');
            btn.textContent = '!';
            btn.title = text || '下载失败';
            setTimeout(function () {
                if (btn.getAttribute('data-state') === 'error') {
                    btn.setAttribute('data-state', 'idle');
                    btn.textContent = '\u2b07';
                }
            }, 4000);
        } else if (state === 'cancelled' || state === 'skipped') {
            btn.setAttribute('data-state', 'idle');
            btn.textContent = '\u2b07';
        } else {
            btn.setAttribute('data-state', 'idle');
            btn.textContent = '\u2b07';
        }
    }

    function attemptJob(job) {
        setJobStage(job, 'busy', '解析中…');
        return acquireVideoLock(job).then(function (acquired) {
            if (!acquired) throw makeSkippedError();
            return downloadOnce(job);
        });
    }

    /** 真正执行一次「解析 → 下载」；锁由 attemptJob 获取 */
    function downloadOnce(job) {
        var ready = job.candidate
            ? Promise.resolve({ best: job.candidate, title: '' })
            : resolveBestLink(job.videoId, { force: !!job.forceResolve });

        return ready.then(function (resolved) {
            var candidate = (resolved && resolved.best) ? resolved.best : resolved;
            job.candidate = candidate;
            job.forceResolve = false;

            // 列表页的标题取自卡片，可能与详情页不一致 → 用解析到的详情页标题覆盖
            if (resolved && resolved.title) setJobTitle(job, resolved.title);
            if (job.cancelled) throw makeCancelledError();

            job.fileName = buildDownloadName(job.title, candidate);
            setJobStage(job, 'downloading', candidate.quality + 'p 下载中', 0);

            return gmDownload(candidate, job.fileName, {
                saveAs: getSettings().saveAs,
                onprogress: function (progress) {
                    renewVideoLock(job);
                    var pct = formatPercent(progress);
                    setJobStage(job, 'downloading',
                        (pct ? pct + ' · ' : '') + candidate.quality + 'p',
                        progressValue(progress));
                },
                onRequest: function (request) {
                    job.request = request;
                    if (job.cancelled) {
                        try { request.abort(); } catch (e) { /* ignore */ }
                    }
                },
            });
        }).then(function () {
            job.request = null;
            markDownloaded(job.videoId, {
                title: job.title,
                fileName: job.fileName,
                quality: job.candidate ? job.candidate.quality : 0,
            });
            setJobStage(job, 'done', '已保存：' + job.fileName, 100);
            applyDownloadedToCards(job.videoId);
        }, function (err) {
            job.request = null;
            throw err;
        });
    }

    function runJob(job) {
        return attemptJob(job).catch(function (err) {
            if (job.cancelled || (err && err.cancelled)) {
                setJobStage(job, 'cancelled', '已取消');
                return;
            }
            if (err && err.skipped) {
                // 另一个标签页已经在下载同一个视频，跳过本次
                setJobStage(job, 'skipped', '其他标签页正在下载');
                return;
            }
            if ((job.attempts || 0) < getSettings().retry) {
                job.attempts = (job.attempts || 0) + 1;
                job.candidate = null;      // 重试时强制重新解析直链
                job.forceResolve = true;
                return runJob(job);
            }
            setJobStage(job, 'error', '失败：' + ((err && err.message) || '未知错误'));
            toast('下载失败：' + job.title, 'error');
            console.warn('[Hanime1 下载助手]', job.videoId, err);
        });
    }

    function cancelJob(job) {
        job.cancelled = true;
        var index = scheduler.queue.indexOf(job);
        if (index !== -1) {
            scheduler.queue.splice(index, 1);
            setJobStage(job, 'cancelled', '已取消');
            return;
        }
        if (job.request) {
            try { job.request.abort(); } catch (e) { /* ignore */ }
        }
        setJobStage(job, 'cancelled', '已取消');
    }

    function retryJob(job) {
        if (job.inFlight || scheduler.queue.indexOf(job) !== -1) return;
        job.attempts = 0;
        job.candidate = null;
        job.forceResolve = true;
        enqueueJob(job);
    }

    /* =====================================================================
     * 五·二、推送到 NAS（用 GM_xmlhttpRequest 绕过 CORS / 混合内容限制）
     * ===================================================================== */
    function pushConfigured() {
        var settings = getSettings();
        return !!(settings.pushEnabled && settings.pushEndpoint);
    }

    /** 统一的服务端请求（GM_xmlhttpRequest 绕过 CORS / 混合内容限制，回退 fetch） */
    function serverRequest(method, pathname, payload) {
        return new Promise(function (resolve, reject) {
            var settings = getSettings();
            if (!settings.pushEnabled) return reject(new Error('下载服务未启用'));
            if (!settings.pushEndpoint) return reject(new Error('未配置下载服务地址'));

            var url = settings.pushEndpoint + pathname;
            var headers = {};
            var body = null;
            if (payload != null) {
                headers['Content-Type'] = 'application/json';
                body = JSON.stringify(payload);
            }
            if (settings.pushApiKey) headers['X-API-Key'] = settings.pushApiKey;

            function handle(status, text) {
                var data = {};
                try { data = JSON.parse(text || '{}'); } catch (err) { data = {}; }
                if (status >= 200 && status < 300) {
                    resolve(data);
                    return;
                }
                reject(new Error(data.error || ('HTTP ' + status)));
            }

            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: method,
                    url: url,
                    headers: headers,
                    data: body,
                    timeout: 20000,
                    onload: function (res) { handle(res.status, res.responseText); },
                    onerror: function () { reject(new Error('无法连接下载服务')); },
                    ontimeout: function () { reject(new Error('请求超时')); },
                });
                return;
            }

            fetch(url, { method: method, headers: headers, body: body })
                .then(function (res) {
                    return res.text().then(function (text) { handle(res.status, text); });
                })
                .catch(function () { reject(new Error('无法连接下载服务')); });
        });
    }

    function pushVideo(payload) {
        var settings = getSettings();
        if (!settings.pushEnabled) return Promise.reject(new Error('推送未启用'));
        if (!settings.pushEndpoint) return Promise.reject(new Error('未配置下载服务地址'));
        if (!payload || !payload.url) return Promise.reject(new Error('直链为空'));
        return serverRequest('POST', '/api/tasks', payload);
    }

    /** 未配置推送时隐藏所有推送入口 */
    function refreshPushUi() {
        var enabled = pushConfigured();
        var watchBtn = document.querySelector('.gm-push-btn');
        if (watchBtn) watchBtn.hidden = !enabled;
        var dockBtn = document.querySelector('.gm-dl-dock-right [data-act="push"]');
        if (dockBtn) dockBtn.hidden = !enabled;
    }


    /* =====================================================================
     * 五·三、与下载服务双向同步
     *   服务端 → 前端：GET /api/sync 拉「已下载/下载中」，合并进本地记录（列表页变灰）
     *   前端 → 服务端：PUT /api/state 上传本机下载记录，供其它设备/服务端对账
     *   多标签页：短锁选主 + localStorage 变更事件，同一时刻只有一个标签页真正轮询
     * ===================================================================== */
    var SYNC_LOCK_KEY = 'hanime1-dl:sync:v1';
    var SYNC_INTERVAL_MS = 20 * 1000;
    var SYNC_STATE_UPLOAD_MS = 1200;
    var syncTimer = null;
    var syncInFlight = false;
    var stateUploadTimer = null;

    function syncConfigured() {
        var settings = getSettings();
        return !!(settings.pushEnabled && settings.pushEndpoint && settings.syncEnabled !== false);
    }

    /** 抢本轮同步锁：避免多标签页同时轮询同一个服务端 */
    function acquireSyncLock() {
        var now = Date.now();
        var lock = readStorage(SYNC_LOCK_KEY, null) || {};
        if (lock.tab && lock.tab !== TAB_ID && lock.at && (now - lock.at) < SYNC_INTERVAL_MS) return false;
        writeStorage(SYNC_LOCK_KEY, { tab: TAB_ID, at: now });
        return true;
    }

    /** 拉取服务端已下载记录并合并进本地（只增不改），返回新增条数 */
    function syncServerDownloads(options) {
        var opts = options || {};
        if (!syncConfigured()) return Promise.resolve(0);
        if (syncInFlight) return Promise.resolve(0);
        if (!opts.force && !acquireSyncLock()) return Promise.resolve(0);

        syncInFlight = true;
        return serverRequest('GET', '/api/sync')
            .then(function (data) {
                autoHealFailed(data && data.failed);
                var merged = mergeSyncedHistory(getHistory(), (data && data.downloaded) || [], Date.now());
                if (!merged.added.length) return 0;
                historyCache = merged.history;
                writeStorage(STORAGE_HISTORY, historyCache);
                refreshDownloadedCards();
                uncheckSyncedCards(merged.added);
                updateDockState();
                toast('已同步 ' + merged.added.length + ' 条下载服务记录');
                return merged.added.length;
            })
            .catch(function (err) {
                console.warn('[Hanime1 下载助手] 同步下载服务失败', err);
                return 0;
            })
            .then(function (count) {
                syncInFlight = false;
                return count;
            });
    }

    /** 推送后 4s / 12s 各对账一次，服务端下载完就能尽快变灰 */
    function scheduleServerSync() {
        if (!syncConfigured()) return;
        setTimeout(function () { syncServerDownloads({ force: true }); }, 4000);
        setTimeout(function () { syncServerDownloads({ force: true }); }, 12000);
    }

    /* ---- 过期直链（HTTP 403/404/410）自动修复：浏览器里重新解析 → 回填服务端并重新入队 ---- */
    var healAttempted = {};
    var healCounts = {};

    function autoHealFailed(list) {
        if (!list || !list.length) return;
        var pending = [];
        list.forEach(function (item) {
            if (!item || !item.id || !item.videoId) return;
            // 优先级：服务端标记「NAS 被 403 拦截，需浏览器刷新」；兼容旧服务端按 HTTP 403/404/410 判断
            var flagged = item.needsBrowserResolve === true;
            if (!flagged && !/HTTP (403|404|410)\b/i.test(String(item.error || ''))) return;
            if ((healCounts[item.id] || 0) >= 2) return;
            var key = item.id + '|' + (item.updatedAt || '');
            if (healAttempted[key]) return;
            healAttempted[key] = Date.now();
            pending.push(item);
        });
        pending.slice(0, 3).forEach(function (item) {
            healCounts[item.id] = (healCounts[item.id] || 0) + 1;
            resolveBestLink(item.videoId, { force: true })
                .then(function (entry) {
                    var best = entry && entry.best;
                    if (!best || !best.url) throw new Error('未解析到直链');
                    if (!isUrlFresh(best)) throw new Error('解析到的直链仍是过期的');
                    var title = (entry && entry.title) || item.title || '';
                    return serverRequest('POST', '/api/tasks/' + encodeURIComponent(item.id) + '/renew', {
                        url: best.url,
                        quality: best.quality || 0,
                        fileName: buildFileName(title, best),
                        referer: 'https://hanime1.me/',
                    });
                })
                .then(function () {
                    toast('已自动刷新过期直链：' + (item.title || item.videoId));
                    scheduleServerSync();
                })
                .catch(function (err) {
                    console.warn('[Hanime1 下载助手] 自动刷新直链失败', item.id, err);
                });
        });
    }

    function startSyncLoop() {
        if (syncTimer || !syncConfigured()) return;
        setTimeout(function () { syncServerDownloads(); }, 1500);
        syncTimer = setInterval(function () {
            if (typeof document !== 'undefined' && document.hidden) return;
            syncServerDownloads();
        }, SYNC_INTERVAL_MS);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) syncServerDownloads();
        });
    }

    /** 刚被服务端标记完成、仍被勾选的卡片取消勾选 */
    function uncheckSyncedCards(ids) {
        if (!ids || !ids.length) return;
        var wanted = {};
        ids.forEach(function (id) { wanted[id] = true; });
        var patch = {};
        var now = 0;
        Array.prototype.forEach.call(document.querySelectorAll(CARD_SELECTOR), function (card) {
            var id = card.getAttribute(HISTORY_BTN_ATTR);
            if (!id || !wanted[id]) return;
            if (cardSelected(card) || isCheckedId(id)) {
                if (!now) now = nextCheckedAt();
                patch[id] = { on: false, at: now };
            }
            setCardSelected(card, false);
        });
        // 不在当前页但被勾选过的 id 也要落墓碑，避免刷新/翻页后复活
        ids.forEach(function (id) {
            var key = String(id || '').trim();
            if (!key || patch[key] || !isCheckedId(key)) return;
            if (!now) now = nextCheckedAt();
            patch[key] = { on: false, at: now };
        });
        if (Object.keys(patch).length) saveCheckedPatch(patch);
    }

    /** 本机（非服务端）下载记录快照：只上传最近的若干条，避免请求过大 */
    function localStateSnapshot(limit) {
        var history = getHistory();
        var ids = Object.keys(history).filter(function (id) {
            return history[id] && history[id].source !== 'nas';
        });
        ids.sort(function (a, b) {
            return ((history[b] && history[b].at) || 0) - ((history[a] && history[a].at) || 0);
        });
        var map = {};
        ids.slice(0, limit || 300).forEach(function (id) {
            var item = history[id] || {};
            map[id] = {
                title: String(item.title || ''),
                fileName: String(item.fileName || ''),
                at: new Date(item.at || Date.now()).toISOString(),
            };
        });
        return map;
    }

    /** 本机下载记录变更后，防抖上传给服务端（双向同步的另一半） */
    function scheduleStateUpload() {
        if (!syncConfigured()) return;
        if (stateUploadTimer) clearTimeout(stateUploadTimer);
        stateUploadTimer = setTimeout(function () {
            stateUploadTimer = null;
            var map = localStateSnapshot();
            if (!Object.keys(map).length) return;
            serverRequest('PUT', '/api/state', { downloaded: map })
                .catch(function (err) {
                    console.warn('[Hanime1 下载助手] 上传本地记录失败', err);
                });
        }, SYNC_STATE_UPLOAD_MS);
    }

    /* =====================================================================
     * 六、标题提取：来源可在设置中配置（默认 <title>，可切 og:title / #shareBtn-title）
     * ===================================================================== */
    function collectTitleParts() {
        var og = document.querySelector('meta[property="og:title"]');
        var heading = document.querySelector('#shareBtn-title') ||
            document.querySelector('.mobile-padding h3');

        var artistNode = document.querySelector('#video-artist-name');
        var artist = artistNode ? artistNode.textContent.trim() : '';
        if (!artist) {
            var avatar = document.querySelector('#video-user-avatar');
            var alt = avatar ? avatar.getAttribute('alt') : '';
            if (alt) artist = alt.trim();
        }

        return {
            title: stripSiteSuffix(document.title),
            og: og ? stripSiteSuffix(og.getAttribute('content')) : '',
            h3: heading ? heading.textContent.trim() : '',
            artist: artist,
        };
    }

    function getVideoTitle() {
        var parts = collectTitleParts();
        var base = pickTitle(parts, getSettings().titleSource);
        return mergeArtist(base, parts.artist) || 'Hanime1_Video';
    }

    /* =====================================================================
     * 七、播放页：静默下载最高画质（0 次额外请求）
     * ===================================================================== */
    /** 读取播放器当前 DOM 里的全部画质（切换「版本」后也能拿到当前版本） */
    function collectFromPlayerDom() {
        var player = document.querySelector('#player');
        if (!player) return [];
        var list = parseCandidatesFromHtml(player.outerHTML);
        var current = player.currentSrc;
        if (current && QUALITY_RE.test(current)) {
            var cand = toCandidate(current);
            var exists = list.some(function (c) { return c.url === cand.url; });
            if (cand.quality && !exists) list.push(cand);
        }
        return list;
    }

    function setupWatchPage() {
        var wrapper = document.querySelector('.video-buttons-wrapper');
        if (!wrapper || wrapper.querySelector('.gm-watch-btn')) return;

        var original = wrapper.querySelector('#downloadBtn');
        var originalHref = (original && original.getAttribute('href'))
            ? original.getAttribute('href')
            : ORIGIN + '/download?v=' + (extractVideoId(location.search) || '');

        var btn = document.createElement('a');
        btn.className = 'single-icon-wrapper gm-watch-btn';
        btn.href = 'javascript:void(0)';
        btn.setAttribute('data-state', 'idle');
        btn.title = '后台静默下载当前视频的最高画质（Ctrl/⌘ 点击可打开原下载页）';
        btn.innerHTML =
            '<div class="video-show-action-btn default no-select single-icon-outlier gm-watch-inner">' +
            '<i class="material-icons">download_for_offline</i>' +
            '<span class="gm-watch-label">直链下载</span></div>';

        var label = btn.querySelector('.gm-watch-label');
        var currentJob = null;

        function setLabel(text, state) {
            btn.setAttribute('data-state', state || 'idle');
            if (label) label.textContent = text;
        }

        if (original) wrapper.insertBefore(btn, original.nextSibling);
        else wrapper.appendChild(btn);

        // 「推送到下载服务」按钮（未配置时隐藏）
        var pushBtn = document.createElement('a');
        pushBtn.className = 'single-icon-wrapper gm-push-btn';
        pushBtn.href = 'javascript:void(0)';
        pushBtn.setAttribute('data-state', 'idle');
        pushBtn.title = '推送到下载服务：由 NAS 服务端下载、去广告并重置文件时间';
        pushBtn.innerHTML =
            '<div class="video-show-action-btn default no-select single-icon-outlier gm-watch-inner gm-push-inner">' +
            '<i class="material-icons">cloud_upload</i>' +
            '<span class="gm-push-label">推送到下载服务</span></div>';

        var pushLabel = pushBtn.querySelector('.gm-push-label');
        wrapper.insertBefore(pushBtn, btn.nextSibling);

        pushBtn.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();

            if (!pushConfigured()) {
                toast('请先在设置里配置 NAS 地址与 API Key', 'error');
                return;
            }
            if (pushBtn.getAttribute('data-state') === 'busy') return;

            var videoId = extractVideoId(location.search) || extractVideoId(originalHref);
            var title = getVideoTitle();
            var candidate = pickBest(collectFromPlayerDom(), { maxQuality: getSettings().maxQuality });

            pushBtn.setAttribute('data-state', 'busy');
            if (pushLabel) pushLabel.textContent = '推送中…';

            pushVideo(buildPushPayload({ videoId: videoId, title: title, candidate: candidate }))
                .then(function () {
                    pushBtn.setAttribute('data-state', 'done');
                    if (pushLabel) pushLabel.textContent = '已推送';
                    toast('已推送到下载服务：' + title);
                    scheduleServerSync();
                })
                .catch(function (err) {
                    pushBtn.setAttribute('data-state', 'error');
                    if (pushLabel) pushLabel.textContent = '推送失败';
                    toast('推送失败：' + err.message, 'error');
                    console.warn('[Hanime1 下载助手] 推送失败', err);
                });
        });

        btn.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();

            if (event.ctrlKey || event.metaKey || event.shiftKey) {
                window.open(originalHref, '_blank', 'noopener');
                return;
            }

            // 下载中再次点击 = 取消
            if (currentJob && (currentJob.inFlight || scheduler.queue.indexOf(currentJob) !== -1)) {
                cancelJob(currentJob);
                return;
            }

            var videoId = extractVideoId(location.search) || extractVideoId(originalHref);
            var candidate = pickBest(collectFromPlayerDom(), { maxQuality: getSettings().maxQuality });
            if (!candidate && !videoId) {
                toast('未找到视频地址', 'error');
                return;
            }

            currentJob = createJob({
                videoId: videoId,
                title: getVideoTitle(),
                candidate: candidate,
                onStage: function (state, text) {
                    if (state === 'queued') setLabel('排队中', 'busy');
                    else if (state === 'busy') setLabel('解析中', 'busy');
                    else if (state === 'downloading') setLabel(progressHead(text, '下载中'), 'downloading');
                    else if (state === 'done') setLabel('下载完成', 'done');
                    else if (state === 'error') setLabel('下载失败', 'error');
                    else if (state === 'cancelled') setLabel('已取消', 'idle');
                    else setLabel('直链下载', 'idle');
                },
            });
            enqueueJob(currentJob);
        });
    }


    /* =====================================================================
     * 八、下载页：逐行「直链下载」+ 每个版本「一键下载最高画质」
     * ===================================================================== */
    function createLinkButton(text) {
        var btn = document.createElement('a');
        btn.className = 'gm-direct-link';
        btn.href = 'javascript:void(0)';
        btn.setAttribute('data-state', 'idle');
        btn.textContent = text;
        return btn;
    }

    function setDirectLinkState(btn, text, state) {
        btn.setAttribute('data-state', state || 'idle');
        btn.textContent = text;
    }

    /** 下载页按钮的状态文案（空闲时还原成按钮初始文字） */
    function linkButtonStage(btn) {
        var idleText = btn.textContent;
        return function (state, text) {
            if (state === 'queued' || state === 'busy') {
                setDirectLinkState(btn, '准备中', 'busy');
            } else if (state === 'downloading') {
                setDirectLinkState(btn, progressHead(text, '下载中'), 'downloading');
            } else if (state === 'done') {
                setDirectLinkState(btn, '下载完成', 'done');
            } else if (state === 'error') {
                setDirectLinkState(btn, '下载失败', 'error');
            } else if (state === 'cancelled') {
                setDirectLinkState(btn, '已取消', 'idle');
            } else {
                setDirectLinkState(btn, idleText, 'idle');
            }
        };
    }

    function addRowDirectLink(link, videoId) {
        var cell = link.parentNode;
        if (!cell || cell.querySelector('.gm-direct-link')) return;
        cell.style.whiteSpace = 'nowrap';
        link.style.verticalAlign = 'middle';

        var btn = createLinkButton('直链下载');
        var job = null;

        btn.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();

            if (job && (job.inFlight || scheduler.queue.indexOf(job) !== -1)) {
                cancelJob(job);
                return;
            }

            var candidate = toCandidate(link.getAttribute('data-url') || '');
            var usable = candidate && candidate.quality && isUrlFresh(candidate);
            job = createJob({
                videoId: videoId,
                title: getVideoTitle(),
                candidate: usable ? candidate : null,   // 直链过期 → 交给解析层重新获取
                onStage: linkButtonStage(btn),
            });
            enqueueJob(job);
        });

        cell.appendChild(btn);
    }

    function addBestQualityBar(table, links, videoId) {
        if (table.getAttribute('data-gm-best') === '1') return;

        var candidates = links.map(function (link) {
            return toCandidate(link.getAttribute('data-url') || '');
        });
        var best = pickBest(candidates, { maxQuality: getSettings().maxQuality });
        if (!best) return;
        table.setAttribute('data-gm-best', '1');

        var bar = document.createElement('div');
        bar.className = 'gm-best-bar';

        var text = document.createElement('span');
        text.innerHTML = (best.variant === 'main' ? '最高画质：<b>' : '变体 ' + best.variant + ' 最高画质：<b>') +
            best.quality + 'p</b>';

        var btn = createLinkButton('一键下载最高画质');
        var job = null;
        btn.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();

            if (job && (job.inFlight || scheduler.queue.indexOf(job) !== -1)) {
                cancelJob(job);
                return;
            }
            job = createJob({
                videoId: videoId,
                title: getVideoTitle(),
                candidate: best,
                onStage: linkButtonStage(btn),
            });
            enqueueJob(job);
        });

        bar.appendChild(text);
        bar.appendChild(btn);
        table.parentNode.insertBefore(bar, table);
    }

    function setupDownloadPage() {
        // 一个视频可能有“多个版本”（主版本 / 扶他版…），每个版本各有一张下载表格
        var tables = Array.prototype.slice.call(document.querySelectorAll('.download-table'));
        if (!tables.length) return;

        var videoId = extractVideoId(location.search);

        tables.forEach(function (table) {
            var links = Array.prototype.slice.call(table.querySelectorAll('a[data-url]'));
            if (!links.length) return;
            links.forEach(function (link) { addRowDirectLink(link, videoId); });
            addBestQualityBar(table, links, videoId);
        });
    }


    /* =====================================================================
     * 九、搜索 / 首页等列表页：勾选批量下载 + 已下载标记 + 底部工具条
     * ===================================================================== */
    function setupListPage() {
        scanListCards();
        ensureDocks();
        observeListCards();
    }

    function cardVideoLink(card) {
        return card.querySelector('a.video-link[href*="watch?v="]') ||
            card.querySelector('a[href*="watch?v="]');
    }

    function cardTitle(card, videoId) {
        var titleEl = card.querySelector('.title');
        return (card.getAttribute('title') || (titleEl && titleEl.textContent) || ('video_' + videoId)).trim();
    }

    function bindCardDownload(btn, card, videoId, title) {
        btn.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();

            if (btn._gmJob && (btn._gmJob.inFlight || scheduler.queue.indexOf(btn._gmJob) !== -1)) {
                cancelJob(btn._gmJob);
                return;
            }
            var job = createJob({ videoId: videoId, title: title, btn: btn, card: card });
            btn._gmJob = job;
            enqueueJob(job);
        });
    }

    /** 封面图上的浮层（勾选框 / 下载按钮 / 已下载徽章都放这里，跟随封面定位） */
    function cardOverlay(card) {
        var host = card.querySelector('.thumb-container') || card;
        var overlay = host.querySelector('.gm-thumb-ctl');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.className = 'gm-thumb-ctl';
            host.appendChild(overlay);
        }
        return overlay;
    }

    /** 给每张视频卡片加：封面右上角勾选框 + 左上角快速下载 + 左下角已下载标记 */
    function scanListCards() {
        var cards = document.querySelectorAll(CARD_SELECTOR);
        for (var i = 0; i < cards.length; i++) {
            var card = cards[i];
            if (card.querySelector('.gm-dl-check')) continue;

            var link = cardVideoLink(card);
            if (!link) continue;
            var videoId = extractVideoId(link.getAttribute('href'));
            if (!videoId) continue;

            card.setAttribute(HISTORY_BTN_ATTR, videoId);
            var title = cardTitle(card, videoId);
            var overlay = cardOverlay(card);

            var wrap = document.createElement('div');
            wrap.className = 'gm-dl-check-wrap';
            var check = document.createElement('button');
            check.type = 'button';
            check.className = 'gm-dl-check';
            check.setAttribute('role', 'checkbox');
            check.setAttribute('aria-checked', 'false');
            check.setAttribute('aria-label', '选择：' + title);
            check.title = '勾选后可批量下载：' + title;
            check.addEventListener('mousedown', function (event) { event.stopPropagation(); });
            check.addEventListener('click', function (event) {
                // 控件位于卡片 <a> 内：阻止默认跳转；勾选状态由脚本维护（避免与 <a> 的原生激活冲突）
                event.preventDefault();
                event.stopPropagation();
                var owner = this.closest ? this.closest(CARD_SELECTOR) : null;
                if (owner) userSetCardSelected(owner, this.getAttribute('aria-checked') !== 'true');
            });
            check.addEventListener('change', function () {
                var owner = this.closest ? this.closest(CARD_SELECTOR) : null;
                if (owner) userSetCardSelected(owner, cardSelected(owner));
            });
            wrap.appendChild(check);
            overlay.appendChild(wrap);

            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'gm-dl-btn';
            btn.setAttribute('data-state', 'idle');
            btn.textContent = '\u2b07';
            btn.title = '下载最高画质：' + title;
            btn.addEventListener('mousedown', function (event) { event.stopPropagation(); });
            bindCardDownload(btn, card, videoId, title);
            overlay.appendChild(btn);

            setCardDownloaded(card, isDownloaded(videoId));
        }
        applyCheckedToCards();
    }

    function cardSelected(card) {
        var check = card.querySelector('.gm-dl-check');
        return !!(check && check.getAttribute('aria-checked') === 'true');
    }

    function setCardSelected(card, selected) {
        var check = card.querySelector('.gm-dl-check');
        if (check) check.setAttribute('aria-checked', selected ? 'true' : 'false');
    }

    function setCardDownloaded(card, downloaded) {
        if (downloaded) card.classList.add('gm-dl-downloaded');
        else card.classList.remove('gm-dl-downloaded');

        var badge = card.querySelector('.gm-dl-badge');
        if (downloaded && !badge) {
            badge = document.createElement('span');
            badge.className = 'gm-dl-badge';
            badge.textContent = '已下载';
            cardOverlay(card).appendChild(badge);   // 徽章跟随封面图定位（左下角）
        } else if (!downloaded && badge) {
            badge.remove();
        }

        if (downloaded) {
            setCardSelected(card, false);
            var id = card.getAttribute(HISTORY_BTN_ATTR);
            if (id && isCheckedId(id)) markChecked(id, false);
        }
    }

    /** 下载完成后，把页面上同一视频的所有卡片标记为“已下载” */
    function applyDownloadedToCards(videoId) {
        if (!videoId) return;
        var cards = document.querySelectorAll('[' + HISTORY_BTN_ATTR + '="' + videoId + '"]');
        for (var i = 0; i < cards.length; i++) setCardDownloaded(cards[i], true);
        updateDockState();
    }

    /** 站点会在部分列表页懒加载内容，这里做一次轻量监听补齐 */
    function hasPendingCards() {
        var cards = document.querySelectorAll(CARD_SELECTOR);
        for (var i = 0; i < cards.length; i++) {
            if (!cards[i].querySelector('.gm-dl-check')) return true;
        }
        return false;
    }

    function observeListCards() {
        if (typeof MutationObserver !== 'function') return;
        if (window.__gmDlObserverInstalled) return;
        window.__gmDlObserverInstalled = true;

        var timer = null;
        var observer = new MutationObserver(function () {
            if (timer) return;
            timer = setTimeout(function () {
                timer = null;
                if (hasPendingCards()) scanListCards();
            }, 400);
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }


    /* ---- 底部工具条：左下角全选/取消；右下角 本地下载 / 推送到下载服务 / 设置 ---- */
    function ensureDocks(mode) {
        var single = mode === 'single';
        if (document.querySelector('.gm-dl-dock-right')) return;
        if (!document.body) return;

        var left = null;
        if (!single) {
            left = document.createElement('div');
            left.className = 'gm-dl-dock gm-dl-dock-left';
            left.innerHTML =
                '<button type="button" data-act="select-undownloaded">全选未下载</button>' +
                '<button type="button" data-act="clear">取消全选</button>' +
                '<span class="gm-dl-count">已选 0</span>';
        }

        var right = document.createElement('div');
        right.className = 'gm-dl-dock gm-dl-dock-right';
        right.innerHTML = single
            ? '<button type="button" data-act="settings">设置</button>'
            : '<button type="button" class="gm-dl-start" data-act="start" disabled>本地下载 (0)</button>' +
              '<button type="button" class="gm-dl-push" data-act="push" hidden>推送到下载服务 (0)</button>' +
              '<button type="button" data-act="settings">设置</button>';

        if (left) {
            document.body.appendChild(left);
            left.querySelector('[data-act="select-undownloaded"]').addEventListener('click', selectUndownloaded);
            left.querySelector('[data-act="clear"]').addEventListener('click', clearSelection);
            right.querySelector('[data-act="start"]').addEventListener('click', startBatchDownload);
            right.querySelector('[data-act="push"]').addEventListener('click', startBatchPush);
        }
        right.querySelector('[data-act="settings"]').addEventListener('click', openSettings);

        document.body.appendChild(right);
        updateDockState();
    }

    function selectedCards() {
        return Array.prototype.slice.call(document.querySelectorAll(CARD_SELECTOR)).filter(function (card) {
            return !!card.getAttribute(HISTORY_BTN_ATTR) && cardSelected(card);
        });
    }

    /** 全选未下载：已下载的不会自动勾选（仍可手动勾选） */
    function selectUndownloaded() {
        var patch = {};
        var now = 0;
        Array.prototype.forEach.call(document.querySelectorAll(CARD_SELECTOR), function (card) {
            var id = card.getAttribute(HISTORY_BTN_ATTR);
            if (!id) return;
            var want = !isDownloaded(id);
            setCardSelected(card, want);
            if (want !== isCheckedId(id)) {
                if (!now) now = nextCheckedAt();
                patch[id] = { on: want, at: now };
            }
        });
        if (Object.keys(patch).length) saveCheckedPatch(patch);
        updateDockState();
    }

    function clearSelection() {
        var patch = {};
        var now = 0;
        Array.prototype.forEach.call(document.querySelectorAll(CARD_SELECTOR), function (card) {
            if (cardSelected(card)) {
                var id = card.getAttribute(HISTORY_BTN_ATTR);
                if (id) {
                    if (!now) now = nextCheckedAt();
                    patch[id] = { on: false, at: now };
                }
            }
            setCardSelected(card, false);
        });
        if (Object.keys(patch).length) saveCheckedPatch(patch);
        updateDockState();
    }

    function startBatchDownload() {
        var cards = selectedCards();
        if (!cards.length) return;

        var queued = 0;
        cards.forEach(function (card) {
            var id = card.getAttribute(HISTORY_BTN_ATTR);
            var btn = card.querySelector('.gm-dl-btn');
            if (!id || !btn) return;
            if (btn._gmJob && (btn._gmJob.inFlight || scheduler.queue.indexOf(btn._gmJob) !== -1)) return;

            var job = createJob({ videoId: id, title: cardTitle(card, id), btn: btn, card: card });
            btn._gmJob = job;
            enqueueJob(job);
            queued++;
        });

        clearSelection();
        if (queued) toast('已加入下载队列：' + queued + ' 个');
    }

    function updateDockState() {
        var count = selectedCards().length;

        var label = document.querySelector('.gm-dl-dock-left .gm-dl-count');
        if (label) label.textContent = '已选 ' + count;

        var start = document.querySelector('.gm-dl-dock-right .gm-dl-start');
        if (start) {
            start.textContent = '本地下载 (' + count + ')';
            start.disabled = count === 0;
        }

        var push = document.querySelector('.gm-dl-dock-right [data-act="push"]');
        if (push) {
            push.textContent = '推送到下载服务 (' + count + ')';
            push.disabled = count === 0;
        }
        refreshPushUi();
    }

    /** 批量推送：逐个解析直链后推送到 NAS（成功后由服务端下载与压制） */
    function startBatchPush() {
        if (!pushConfigured()) {
            toast('请先在设置里配置 NAS 地址与 API Key', 'error');
            return;
        }
        var cards = selectedCards();
        if (!cards.length) return;
        clearSelection();

        var queue = cards.slice();
        var total = queue.length;
        var done = 0;
        var failed = 0;

        function next() {
            if (!queue.length) {
                toast('推送完成：成功 ' + done + ' / 失败 ' + failed + '（共 ' + total + '）', failed ? 'error' : 'info');
                if (done > 0) scheduleServerSync();
                return;
            }

            var card = queue.shift();
            var id = card.getAttribute(HISTORY_BTN_ATTR);
            var btn = card.querySelector('.gm-dl-btn');
            var title = cardTitle(card, id);
            if (btn) {
                btn.setAttribute('data-state', 'busy');
                btn.textContent = '推送';
            }

            resolveBestLink(id)
                .then(function (entry) {
                    return pushVideo(buildPushPayload({
                        videoId: id,
                        title: (entry && entry.title) || title,
                        candidate: entry && entry.best ? entry.best : null,
                    }));
                })
                .then(function () {
                    done++;
                    if (btn) {
                        btn.setAttribute('data-state', 'done');
                        btn.textContent = '\u2713';
                    }
                }, function (err) {
                    failed++;
                    if (btn) {
                        btn.setAttribute('data-state', 'error');
                        btn.textContent = '!';
                    }
                    toast('推送失败：' + title + '（' + err.message + '）', 'error');
                })
                .then(function () {
                    setTimeout(next, 300);
                });
        }

        next();
    }


    /* =====================================================================
     * 十、设置面板
     * ===================================================================== */
    function escapeAttr(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/</g, '&lt;');
    }

    function openSettings() {
        if (document.querySelector('.gm-dl-mask')) return;
        if (!document.body) return;
        var s = getSettings();

        var mask = document.createElement('div');
        mask.className = 'gm-dl-mask';
        mask.innerHTML =
            '<div class="gm-dl-modal" role="dialog" aria-modal="true">' +
            '<h4>Hanime1 下载助手 · 设置</h4>' +
            '<div class="gm-dl-group">下载与保存</div>' +
            '<div class="gm-dl-field"><label for="gm-set-concurrency">同时下载数</label>' +
            '<input id="gm-set-concurrency" type="number" name="concurrency" min="1" max="16" value="' + s.concurrency + '"></div>' +
            '<div class="gm-dl-field"><label for="gm-set-gap">启动间隔（秒）</label>' +
            '<input id="gm-set-gap" type="number" name="startGapSec" min="0" max="30" step="0.5" value="' + s.startGapSec + '"></div>' +
            '<div class="gm-dl-field"><label for="gm-set-saveas">下载方式</label>' +
            '<select id="gm-set-saveas" name="saveAs">' +
            '<option value="0">后台静默下载（不弹窗）</option>' +
            '<option value="1">每次询问保存位置</option>' +
            '</select></div>' +
            '<div class="gm-dl-field"><label for="gm-set-subdir">保存子目录</label>' +
            '<input id="gm-set-subdir" type="text" name="subDir" placeholder="留空 = 默认下载目录" value="' + escapeAttr(s.subDir) + '"></div>' +
            '<div class="gm-dl-hint">子目录仅在 Tampermonkey「浏览器 API」下载模式下生效，' +
            '例如填 <code>Hanime1</code> 会保存到 &lt;下载目录&gt;/Hanime1/。</div>' +
            '<div class="gm-dl-field"><label for="gm-set-quality">画质上限</label>' +
            '<select id="gm-set-quality" name="maxQuality">' +
            '<option value="0">不限制（最高画质）</option>' +
            '<option value="2160">2160p</option>' +
            '<option value="1080">1080p</option>' +
            '<option value="720">720p</option>' +
            '<option value="480">480p</option>' +
            '</select></div>' +
            '<div class="gm-dl-group">解析与记录</div>' +
            '<div class="gm-dl-field"><label for="gm-set-title">标题来源</label>' +
            '<select id="gm-set-title" name="titleSource">' +
            '<option value="h3">#shareBtn-title（默认）</option>' +
            '<option value="title">&lt;title&gt;</option>' +
            '<option value="og">og:title</option>' +
            '</select></div>' +
            '<div class="gm-dl-hint">标题来源决定文件名：站点页面上显示的 #shareBtn-title 通常最完整（含 [作者] 前缀），' +
            '&lt;title&gt; / og:title 可能缺少前缀。</div>' +
            '<div class="gm-dl-field"><label for="gm-set-retry">失败自动重试</label>' +
            '<input id="gm-set-retry" type="number" name="retry" min="0" max="5" value="' + s.retry + '"></div>' +
            '<div class="gm-dl-field"><label for="gm-set-cachettl">直链缓存（分钟）</label>' +
            '<input id="gm-set-cachettl" type="number" name="cacheTTL" min="1" max="1440" value="' + Math.round(s.cacheTTL / 60000) + '"></div>' +
            '<div class="gm-dl-hint">同一视频在缓存期内不会重复解析；直链签名约 24 小时过期，不建议设得比这更久。</div>' +
            '<div class="gm-dl-field"><label>解析请求间隔（毫秒）</label>' +
            '<span class="gm-dl-pair">' +
            '<input type="number" name="requestGapMin" aria-label="最小间隔" min="0" max="10000" value="' + s.requestGap[0] + '">' +
            '<span>~</span>' +
            '<input type="number" name="requestGapMax" aria-label="最大间隔" min="0" max="10000" value="' + s.requestGap[1] + '">' +
            '</span></div>' +
            '<div class="gm-dl-hint">列表页批量解析时每个请求前随机等待的时间：越小越快，但更容易被站点限流。</div>' +
            '<div class="gm-dl-field"><label for="gm-set-historylimit">已下载记录上限</label>' +
            '<input id="gm-set-historylimit" type="number" name="historyLimit" min="100" max="20000" step="100" value="' + s.historyLimit + '"></div>' +
            '<div class="gm-dl-hint">记录用于给列表页卡片打「已下载」标记；超出上限时淘汰最旧的记录。</div>' +
            '<div class="gm-dl-field"><label>已下载记录</label>' +
            '<button type="button" class="gm-dl-clear">清空（' + historyCount() + '）</button></div>' +
            '<div class="gm-dl-group">推送到 NAS</div>' +
            '<div class="gm-dl-field"><label for="gm-set-push">启用推送</label>' +
            '<select id="gm-set-push" name="pushEnabled">' +
            '<option value="0">关闭</option><option value="1">开启</option>' +
            '</select></div>' +
            '<div class="gm-dl-field"><label for="gm-set-endpoint">NAS 地址</label>' +
            '<input id="gm-set-endpoint" type="text" name="pushEndpoint" placeholder="http://192.168.1.10:10093" value="' + escapeAttr(s.pushEndpoint) + '"></div>' +
            '<div class="gm-dl-field"><label for="gm-set-pushkey">API Key</label>' +
            '<input id="gm-set-pushkey" type="text" name="pushApiKey" placeholder="服务端 data/api-key.txt" value="' + escapeAttr(s.pushApiKey) + '"></div>' +
            '<div class="gm-dl-field"><label for="gm-set-sync">自动同步记录</label>' +
            '<select id="gm-set-sync" name="syncEnabled">' +
            '<option value="1">开启（推荐）</option><option value="0">关闭</option>' +
            '</select></div>' +
            '<div class="gm-dl-hint">开启后：服务端下载完成会自动把视频标记为「已下载」（跨设备/多标签页生效）；' +
            '本机下载记录也会回传服务端对账。</div>' +
            '<div class="gm-dl-hint">开启后：播放页会出现「推送 NAS」，列表页右下角出现「推送 (N)」。' +
            '由 NAS 服务端下载、ffmpeg 去广告元数据并把文件时间改为当前时间。</div>' +
            '<div class="gm-dl-modal-actions">' +
            '<button type="button" class="gm-dl-reset">恢复默认</button>' +
            '<button type="button" class="gm-dl-cancel">关闭</button>' +
            '<button type="button" class="gm-dl-primary gm-dl-save">保存</button>' +
            '</div></div>';

        document.body.appendChild(mask);

        /** 把一份设置渲染到表单（打开面板与「恢复默认」共用） */
        function fillForm(v) {
            mask.querySelector('[name="concurrency"]').value = v.concurrency;
            mask.querySelector('[name="startGapSec"]').value = v.startGapSec;
            mask.querySelector('[name="saveAs"]').value = v.saveAs ? '1' : '0';
            mask.querySelector('[name="subDir"]').value = v.subDir;
            mask.querySelector('[name="maxQuality"]').value = String(v.maxQuality);
            mask.querySelector('[name="titleSource"]').value = v.titleSource;
            mask.querySelector('[name="retry"]').value = v.retry;
            mask.querySelector('[name="cacheTTL"]').value = Math.round(v.cacheTTL / 60000);
            mask.querySelector('[name="requestGapMin"]').value = v.requestGap[0];
            mask.querySelector('[name="requestGapMax"]').value = v.requestGap[1];
            mask.querySelector('[name="historyLimit"]').value = v.historyLimit;
            mask.querySelector('[name="pushEnabled"]').value = v.pushEnabled ? '1' : '0';
            mask.querySelector('[name="pushEndpoint"]').value = v.pushEndpoint;
            mask.querySelector('[name="pushApiKey"]').value = v.pushApiKey;
            mask.querySelector('[name="syncEnabled"]').value = v.syncEnabled ? '1' : '0';
        }

        fillForm(s);

        function close() { mask.remove(); }

        mask.querySelector('.gm-dl-cancel').addEventListener('click', close);
        mask.addEventListener('click', function (event) {
            if (event.target === mask) close();
        });

        // 恢复默认：只重置表单，点「保存」后才写入
        mask.querySelector('.gm-dl-reset').addEventListener('click', function () {
            fillForm(normalizeSettings(null, CONFIG));
            toast('已恢复默认值，点「保存」生效');
        });

        mask.querySelector('.gm-dl-clear').addEventListener('click', function () {
            clearHistory();
            this.textContent = '清空（0）';
            Array.prototype.forEach.call(document.querySelectorAll(CARD_SELECTOR), function (card) {
                setCardDownloaded(card, false);
            });
            updateDockState();
            toast('已下载记录已清空');
        });

        mask.querySelector('.gm-dl-save').addEventListener('click', function () {
            var gapMin = parseInt(mask.querySelector('[name="requestGapMin"]').value, 10);
            var gapMax = parseInt(mask.querySelector('[name="requestGapMax"]').value, 10);
            var cacheMinutes = parseFloat(mask.querySelector('[name="cacheTTL"]').value);

            var next = saveSettings({
                concurrency: mask.querySelector('[name="concurrency"]').value,
                startGapSec: mask.querySelector('[name="startGapSec"]').value,
                saveAs: mask.querySelector('[name="saveAs"]').value === '1',
                subDir: mask.querySelector('[name="subDir"]').value,
                maxQuality: mask.querySelector('[name="maxQuality"]').value,
                retry: mask.querySelector('[name="retry"]').value,
                titleSource: mask.querySelector('[name="titleSource"]').value,
                cacheTTL: isNaN(cacheMinutes) ? undefined : Math.round(cacheMinutes * 60000),
                requestGap: [isNaN(gapMin) ? undefined : gapMin, isNaN(gapMax) ? undefined : gapMax],
                historyLimit: mask.querySelector('[name="historyLimit"]').value,
                pushEnabled: mask.querySelector('[name="pushEnabled"]').value === '1',
                pushEndpoint: mask.querySelector('[name="pushEndpoint"]').value,
                pushApiKey: mask.querySelector('[name="pushApiKey"]').value,
                syncEnabled: mask.querySelector('[name="syncEnabled"]').value === '1',
            });
            close();
            toast('设置已保存：同时 ' + next.concurrency + ' 个 · 间隔 ' + next.startGapSec + 's');
            pumpScheduler();
            refreshPushUi();
            updateDockState();
            startSyncLoop();
            syncServerDownloads({ force: true });
        });
    }

    /* =====================================================================
     * 十一、入口：按页面类型分发
     * ===================================================================== */
    function bootstrap() {
        setupCrossTabSync();

        var path = location.pathname;
        if (path === '/watch') {
            injectStyles();
            ensureDocks('single');
            startSyncLoop();
            setupWatchPage();
            refreshPushUi();
            return;
        }
        if (path === '/download') {
            injectStyles();
            ensureDocks('single');
            startSyncLoop();
            setupDownloadPage();
            return;
        }
        if (document.querySelector(CARD_SELECTOR)) {
            injectStyles();
            setupListPage();
            startSyncLoop();
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootstrap);
    } else {
        bootstrap();
    }
})();

