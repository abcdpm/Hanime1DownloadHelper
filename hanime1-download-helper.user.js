// ==UserScript==
// @name         Hanime1 专用视频直链提取（最高画质版）
// @namespace    http://tampermonkey.net/
// @version      3.1
// @description  播放页 / 下载页 / 搜索列表页一键下载最高画质（自动识别 2160p、1080p 等），带解析进度、下载队列、取消与失败重试
// @author       Gemini
// @match        https://hanime1.me/*
// @grant        GM_download
// @connect      hanime1.me
// @connect      vdownload.hembed.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    /* =====================================================================
     * 配置（改这里即可，无需改动下面的逻辑）
     * ===================================================================== */
    var CONFIG = {
        saveAs: true,               // 单个下载是否弹出“另存为”对话框
        batchSaveAs: false,         // 列表页/批量下载是否弹框（false = 直接存到浏览器默认目录）
        maxQuality: 0,              // 画质上限，0 = 不限制；例如设 1080 则最高只下 1080p
        cacheTTL: 10 * 60 * 1000,   // 直链缓存时长（直链签名本身约 24 小时过期）
        requestGap: [400, 900],     // 批量解析请求间隔（毫秒，随机取值，避免触发站点限流）
        retry: 1,                   // 失败重试次数（重试时会强制重新解析直链）
    };

    /* =====================================================================
     * 一、纯函数解析层
     *  不依赖页面/网络，可被 tests/parser.test.js 直接抽取运行
     * ===================================================================== */
    // ==GM-TEST-BEGIN==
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
     *  · quality   1080 / 720 / 480 / 2160（0 表示识别失败）
     *  · variant   'main' 主版本；'v1' 等为站点的“通常版/扶他版”内容变体
     *  · expiresAt secure 签名里的过期时间（毫秒，0 表示解析不到）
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
     * 从 HTML 文本里提取所有候选直链。兼容两种页面：
     *  · 下载页  <a data-url="https://vdownload.hembed.com/ID-1080p.mp4?secure=...">
     *  · 播放页  <source src="https://vdownload.hembed.com/ID-2160p.mp4?secure=..." size="2160">
     * 注意：播放页的 <source> 顺序是 720p→480p→1080p，并非从高到低，必须按 size/文件名排序。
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
     * @param {Array} candidates
     * @param {{preferMain?:boolean, maxQuality?:number}} [options]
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

    /** 例：标题 [1080p].mp4 / 标题 [v1-2160p].mp4 */
    function buildFileName(title, candidate) {
        var variantTag = candidate && candidate.variant && candidate.variant !== 'main'
            ? candidate.variant + '-'
            : '';
        var qualityTag = candidate && candidate.quality ? candidate.quality + 'p' : 'video';
        return sanitizeFilename(title) + ' [' + variantTag + qualityTag + '].mp4';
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

    /** 进度百分比文本；非确定长度进度返回空串，超过 100% 时封顶 */
    function formatPercent(progress) {
        if (!progress || !progress.lengthComputable || !progress.total) return '';
        return Math.min(100, Math.floor((progress.loaded / progress.total) * 100)) + '%';
    }
    // ==GM-TEST-END==

    /* =====================================================================
     * 二、运行期：请求节流 + 直链解析（带缓存）
     * ===================================================================== */
    var ORIGIN = location.origin;
    var CARD_SELECTOR = '.video-item-container';
    var resolvedCache = {};   // videoId -> { best: Candidate, at: 时间戳 }

    function sleep(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    var requestChain = Promise.resolve();
    /** 串行化网络请求并加入随机间隔，避免列表页批量解析时被站点限流 */
    function serializeRequest(task) {
        var gapRange = CONFIG.requestGap;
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
        if (Date.now() - hit.at > CONFIG.cacheTTL) return null;
        if (!isUrlFresh(hit.best)) return null;
        return hit.best;
    }

    /**
     * 给定视频 ID 解析出最高画质直链。
     * 优先请求体积小的下载页（约 30KB，是播放页的 1/20~1/30），
     * 未登录/下载页不可用时再回退播放页（约 600~900KB）。
     */
    function resolveBestLink(videoId, options) {
        var opts = options || {};
        var cached = readCachedLink(videoId, opts.force);
        if (cached) return Promise.resolve(cached);

        var candidates = [];
        var lastError = null;

        return serializeRequest(function () {
            return fetchText(ORIGIN + '/download?v=' + encodeURIComponent(videoId));
        }).then(function (html) {
            candidates = parseCandidatesFromHtml(html);
        }, function (err) {
            lastError = err;
        }).then(function () {
            if (candidates.length) return null;
            return serializeRequest(function () {
                return fetchText(ORIGIN + '/watch?v=' + encodeURIComponent(videoId));
            }).then(function (html) {
                candidates = parseCandidatesFromHtml(html);
            }, function (err) {
                lastError = lastError || err;
            });
        }).then(function () {
            if (!candidates.length) {
                throw lastError || new Error('未解析到视频直链（可能需要登录或通过 Cloudflare 验证）');
            }
            var best = pickBest(candidates, { maxQuality: CONFIG.maxQuality });
            resolvedCache[videoId] = { best: best, at: Date.now() };
            return best;
        });
    }

    /* =====================================================================
     * 三、下载层：GM_download 封装（进度 / 取消 / 失败重试 / 直链过期重解析）
     * ===================================================================== */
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
                saveAs: opts.saveAs != null ? opts.saveAs : CONFIG.saveAs,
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

    /**
     * 解析 + 下载一体化。
     * 直链带签名（约 24 小时过期），下载失败时清缓存并强制重新解析一次。
     * @returns {Promise<{candidate:Object, fileName:string}>}
     */
    function resolveAndDownload(videoId, title, options) {
        var opts = options || {};
        var attempts = Math.max(1, CONFIG.retry + 1);
        var lastError = null;

        function next(attempt) {
            if (attempt >= attempts) return Promise.reject(lastError || new Error('下载失败'));
            return resolveBestLink(videoId, { force: attempt > 0 }).then(function (candidate) {
                if (typeof opts.onResolved === 'function') opts.onResolved(candidate, attempt === 0);
                var fileName = buildFileName(title, candidate);
                return gmDownload(candidate, fileName, opts).then(function () {
                    return { candidate: candidate, fileName: fileName };
                }, function (err) {
                    if (typeof opts.isCancelled === 'function' && opts.isCancelled()) {
                        var cancelled = new Error('已取消');
                        cancelled.cancelled = true;
                        throw cancelled;
                    }
                    lastError = err;
                    return next(attempt + 1);
                });
            }, function (err) {
                // 解析失败（限流 / 临时 5xx / 需要重新登录）同样重试
                lastError = err;
                return next(attempt + 1);
            });
        }

        return next(0);
    }

    /* =====================================================================
     * 四、UI 基础：样式 / 轻提示 / 按钮状态
     * ===================================================================== */
    var STYLE_ID = 'gm-dl-style';

    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        var style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = [
            /* 列表页卡片角标按钮 */
            '.gm-dl-btn{position:absolute;top:6px;right:6px;z-index:20;min-width:30px;height:30px;padding:0 7px;',
            'border:0;border-radius:6px;background:rgba(0,0,0,.7);color:#fff;font-size:13px;font-weight:600;',
            'line-height:30px;text-align:center;cursor:pointer;opacity:0;transition:opacity .15s ease,background-color .15s ease;',
            'font-family:inherit;box-sizing:border-box}',
            '.video-item-container{position:relative}',
            '.video-item-container:hover .gm-dl-btn,.gm-dl-btn:focus{opacity:1}',
            '.gm-dl-btn[data-state="queued"]{background:#6c757d;opacity:1}',
            '.gm-dl-btn[data-state="busy"]{background:#17a2b8;opacity:1}',
            '.gm-dl-btn[data-state="downloading"]{background:#007bff;opacity:1}',
            '.gm-dl-btn[data-state="done"]{background:#28a745;opacity:1}',
            '.gm-dl-btn[data-state="error"]{background:#dc3545;opacity:1}',
            '@media (hover:none){.gm-dl-btn{opacity:.92;min-width:34px;height:34px;line-height:34px}}',
            /* 下载页 / 播放页的直链按钮 */
            '.gm-direct-link{display:inline-block;text-decoration:none;color:#fff;background-color:#007bff;border-radius:5px;',
            'cursor:pointer;margin-left:8px;vertical-align:middle;text-align:center;padding:5px 10px;font-size:14px;',
            'line-height:1.2;border:0;font-family:inherit;box-sizing:border-box}',
            '.gm-direct-link[data-state="busy"]{background-color:#17a2b8}',
            '.gm-direct-link[data-state="downloading"]{background-color:#007bff}',
            '.gm-direct-link[data-state="done"]{background-color:#28a745}',
            '.gm-direct-link[data-state="error"]{background-color:#dc3545}',
            '.gm-best-bar{margin:12px 0;padding:10px 12px;border-radius:6px;background:#1f1f1f;color:#fff;font-size:14px;',
            'display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
            '.gm-watch-inner{background-color:#007bff !important;color:#fff !important}',
            '.gm-watch-btn[data-state="done"] .gm-watch-inner{background-color:#28a745 !important}',
            '.gm-watch-btn[data-state="error"] .gm-watch-inner{background-color:#dc3545 !important}',
            '.gm-toast{position:fixed;left:50%;bottom:40px;transform:translateX(-50%);z-index:99999;max-width:80vw;',
            'padding:10px 16px;border-radius:6px;background:rgba(0,0,0,.85);color:#fff;font-size:13px;line-height:1.4;',
            'box-shadow:0 4px 16px rgba(0,0,0,.35)}',
            '.gm-toast[data-type="error"]{background:rgba(200,35,51,.95)}',
        ].join('');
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

    function createLinkButton(text) {
        var btn = document.createElement('a');
        btn.className = 'gm-direct-link';
        btn.href = 'javascript:void(0)';
        btn.setAttribute('data-state', 'idle');
        btn.textContent = text;
        return btn;
    }

    function getWatchTitle() {
        var h3 = document.querySelector('#shareBtn-title');
        if (h3 && h3.textContent.trim()) return h3.textContent.trim();
        var og = document.querySelector('meta[property="og:title"]');
        if (og) return stripSiteSuffix(og.getAttribute('content'));
        return stripSiteSuffix(document.title);
    }

    function getDownloadPageTitle() {
        var h3 = document.querySelector('.mobile-padding h3');
        if (h3 && h3.textContent.trim()) return h3.textContent.trim();
        var og = document.querySelector('meta[property="og:title"]');
        if (og) return stripSiteSuffix(og.getAttribute('content'));
        return stripSiteSuffix(document.title);
    }


    /* =====================================================================
     * 五、播放页：新增「直链下载」按钮，0 次额外请求直接拿最高画质
     * ===================================================================== */
    /** 读取播放器当前 DOM 里的全部画质（用户切换“版本变体”后也能拿到当前版本） */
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
        btn.title = '直接下载当前视频的最高画质（按住 Ctrl/⌘ 点击可打开原下载页）';
        btn.innerHTML =
            '<div class="video-show-action-btn default no-select single-icon-outlier gm-watch-inner">' +
            '<i class="material-icons">download_for_offline</i>' +
            '<span class="gm-watch-label">直链下载</span></div>';

        var label = btn.querySelector('.gm-watch-label');

        function setLabel(text, state) {
            btn.setAttribute('data-state', state || 'idle');
            if (label) label.textContent = text;
        }

        function resetLater(delay) {
            setTimeout(function () {
                if (btn.getAttribute('data-state') !== 'downloading' && btn.getAttribute('data-state') !== 'busy') {
                    setLabel('直链下载', 'idle');
                }
            }, delay || 3000);
        }

        if (original) wrapper.insertBefore(btn, original.nextSibling);
        else wrapper.appendChild(btn);

        btn.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();

            if (event.ctrlKey || event.metaKey || event.shiftKey) {
                window.open(originalHref, '_blank', 'noopener');
                return;
            }

            // 下载中再次点击 = 取消
            if (btn.getAttribute('data-state') === 'downloading' && btn._gmRequest) {
                btn._gmCancelled = true;
                try { btn._gmRequest.abort(); } catch (e) { /* ignore */ }
                setLabel('已取消', 'idle');
                resetLater(2000);
                return;
            }

            var videoId = extractVideoId(location.search) || extractVideoId(originalHref);
            var title = getWatchTitle();
            var candidate = pickBest(collectFromPlayerDom(), { maxQuality: CONFIG.maxQuality });
            var options = {
                saveAs: CONFIG.saveAs,
                isCancelled: function () { return btn._gmCancelled; },
                onprogress: function (progress) {
                    var pct = formatPercent(progress);
                    if (pct) setLabel(pct, 'downloading');
                },
                onRequest: function (request) { btn._gmRequest = request; },
            };
            var task;

            btn._gmCancelled = false;
            setLabel('准备中', 'busy');

            if (candidate) {
                // 播放页 DOM 里已经列出全部画质：直接下载，不发任何请求
                setLabel(candidate.quality + 'p 下载中', 'downloading');
                task = gmDownload(candidate, buildFileName(title, candidate), options);
            } else if (videoId) {
                // 极端情况（页面被改造导致 source 丢失）才回退到网络解析
                options.onResolved = function (resolved) {
                    setLabel(resolved.quality + 'p 下载中', 'downloading');
                };
                task = resolveAndDownload(videoId, title, options);
            } else {
                task = Promise.reject(new Error('未找到视频地址'));
            }

            task.then(function () {
                setLabel('下载完成', 'done');
            }, function (err) {
                if (btn._gmCancelled) {
                    setLabel('已取消', 'idle');
                    resetLater(2000);
                    return;
                }
                setLabel('下载失败', 'error');
                toast('下载失败：' + err.message, 'error');
                console.warn('[Hanime1 下载助手]', err);
                resetLater(4000);
            }).then(function () {
                btn._gmRequest = null;
            });
        });
    }


    /* =====================================================================
     * 六、下载页：每行保留「直链下载」按钮 + 表格上方「一键下载最高画质」
     * ===================================================================== */
    function setDirectLinkState(btn, text, state) {
        btn.setAttribute('data-state', state || 'idle');
        btn.textContent = text;
    }

    /**
     * 单按钮下载：candidate 有效就直接下，直链过期/缺失则按 videoId 重新解析。
     * 下载中再次点击 = 取消。
     */
    function startButtonDownload(btn, candidate, title, videoId, saveAs) {
        if (btn.getAttribute('data-state') === 'downloading' && btn._gmRequest) {
            btn._gmCancelled = true;
            try { btn._gmRequest.abort(); } catch (e) { /* ignore */ }
            setDirectLinkState(btn, '已取消', 'idle');
            setTimeout(function () {
                if (btn.getAttribute('data-state') === 'idle') setDirectLinkState(btn, '直链下载', 'idle');
            }, 2000);
            return;
        }

        btn._gmCancelled = false;
        setDirectLinkState(btn, '准备中...', 'busy');

        var options = {
            saveAs: saveAs != null ? saveAs : CONFIG.saveAs,
            isCancelled: function () { return btn._gmCancelled; },
            onResolved: function (resolved) {
                setDirectLinkState(btn, resolved.quality + 'p 准备中', 'busy');
            },
            onprogress: function (progress) {
                var pct = formatPercent(progress);
                if (pct) setDirectLinkState(btn, pct, 'downloading');
            },
            onRequest: function (request) { btn._gmRequest = request; },
        };

        var task;
        if (candidate && candidate.url && candidate.quality && isUrlFresh(candidate)) {
            setDirectLinkState(btn, candidate.quality + 'p 下载中', 'downloading');
            task = gmDownload(candidate, buildFileName(title, candidate), options);
        } else if (videoId) {
            task = resolveAndDownload(videoId, title, options);
        } else {
            task = Promise.reject(new Error('未找到视频地址'));
        }

        task.then(function () {
            setDirectLinkState(btn, '下载完成', 'done');
        }, function (err) {
            if (btn._gmCancelled) {
                setDirectLinkState(btn, '已取消', 'idle');
                return;
            }
            setDirectLinkState(btn, '下载失败', 'error');
            toast('下载失败：' + err.message, 'error');
            console.warn('[Hanime1 下载助手]', err);
            setTimeout(function () {
                if (btn.getAttribute('data-state') === 'error') setDirectLinkState(btn, '直链下载', 'idle');
            }, 3000);
        }).then(function () {
            btn._gmRequest = null;
        });
    }

    function addRowDirectLink(link, title, videoId) {
        var cell = link.parentNode;
        if (!cell || cell.querySelector('.gm-direct-link')) return;
        cell.style.whiteSpace = 'nowrap';
        link.style.verticalAlign = 'middle';

        var btn = createLinkButton('直链下载');
        btn.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();
            var candidate = toCandidate(link.getAttribute('data-url') || '');
            startButtonDownload(btn, candidate, title, videoId, CONFIG.saveAs);
        });
        cell.appendChild(btn);
    }

    function addBestQualityBar(table, links, title, videoId) {
        if (table.getAttribute('data-gm-best') === '1') return;   // 防止重复注入

        var candidates = links.map(function (link) {
            return toCandidate(link.getAttribute('data-url') || '');
        });
        var best = pickBest(candidates, { maxQuality: CONFIG.maxQuality });
        if (!best) return;
        table.setAttribute('data-gm-best', '1');

        var bar = document.createElement('div');
        bar.className = 'gm-best-bar';

        var text = document.createElement('span');
        text.innerHTML = (best.variant === 'main' ? '最高画质：<b>' : '变体 ' + best.variant + ' 最高画质：<b>') +
            best.quality + 'p</b>';

        var btn = createLinkButton('一键下载最高画质');
        btn.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();
            startButtonDownload(btn, best, title, videoId, CONFIG.saveAs);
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
        var title = getDownloadPageTitle();

        tables.forEach(function (table) {
            var links = Array.prototype.slice.call(table.querySelectorAll('a[data-url]'));
            if (!links.length) return;
            links.forEach(function (link) { addRowDirectLink(link, title, videoId); });
            addBestQualityBar(table, links, title, videoId);
        });
    }



    /* =====================================================================
     * 七、搜索 / 列表页：卡片角标按钮 + 串行下载队列
     * ===================================================================== */
    var downloadQueue = [];
    var queueRunning = false;

    function setCardState(btn, text, state) {
        btn.setAttribute('data-state', state || 'idle');
        btn.textContent = text;
    }

    function enqueueDownload(job) {
        var btn = job.btn;
        var state = btn.getAttribute('data-state');

        // 下载中再次点击 = 取消
        if (state === 'downloading') {
            btn._gmCancelled = true;
            if (btn._gmRequest) {
                try { btn._gmRequest.abort(); } catch (e) { /* ignore */ }
            }
            return;
        }

        // 排队中再次点击 = 移出队列
        if (state === 'queued' && btn._gmJob) {
            var index = downloadQueue.indexOf(btn._gmJob);
            if (index >= 0) downloadQueue.splice(index, 1);
            btn._gmJob = null;
            setCardState(btn, '⬇', 'idle');
            return;
        }

        if (state === 'busy') return;   // 正在解析，忽略重复点击

        btn._gmCancelled = false;
        btn._gmJob = job;
        setCardState(btn, '排队', 'queued');
        downloadQueue.push(job);
        pumpQueue();
    }

    function pumpQueue() {
        if (queueRunning) return;
        queueRunning = true;

        function next() {
            if (!downloadQueue.length) {
                queueRunning = false;
                return;
            }
            var job = downloadQueue.shift();
            runQueueJob(job).then(next, next);
        }

        next();
    }

    function runQueueJob(job) {
        var btn = job.btn;

        if (btn._gmCancelled) {
            setCardState(btn, '⬇', 'idle');
            return Promise.resolve();
        }

        btn._gmJob = null;
        setCardState(btn, '解析', 'busy');
        btn.title = '正在解析最高画质：' + job.title;

        return resolveAndDownload(job.videoId, job.title, {
            saveAs: CONFIG.batchSaveAs,
            isCancelled: function () { return btn._gmCancelled; },
            onResolved: function (candidate) {
                setCardState(btn, candidate.quality + 'p', 'downloading');
            },
            onprogress: function (progress) {
                var pct = formatPercent(progress);
                if (pct) setCardState(btn, pct, 'downloading');
            },
            onRequest: function (request) { btn._gmRequest = request; },
        }).then(function (result) {
            btn._gmRequest = null;
            setCardState(btn, '✓', 'done');
            btn.title = '已下载：' + result.fileName;
        }, function (err) {
            btn._gmRequest = null;
            if (btn._gmCancelled) {
                setCardState(btn, '⬇', 'idle');
                return;
            }
            setCardState(btn, '!', 'error');
            btn.title = '下载失败：' + err.message;
            toast('下载失败：' + job.title + '（' + err.message + '）', 'error');
            console.warn('[Hanime1 下载助手]', job.videoId, err);
            setTimeout(function () {
                if (btn.getAttribute('data-state') === 'error') setCardState(btn, '⬇', 'idle');
            }, 4000);
        });
    }

    /** 给每张视频卡片加上下载角标；广告卡片（外链，没有 /watch?v=）自动跳过 */
    function scanListCards() {
        var cards = document.querySelectorAll(CARD_SELECTOR);
        for (var i = 0; i < cards.length; i++) {
            var card = cards[i];
            if (card.querySelector('.gm-dl-btn')) continue;

            // 只认站内播放链接，自动过滤 EROLABS 等广告卡片
            var link = card.querySelector('a.video-link[href*="watch?v="]') ||
                card.querySelector('a[href*="watch?v="]');
            if (!link) continue;
            var videoId = extractVideoId(link.getAttribute('href'));
            if (!videoId) continue;

            var titleEl = card.querySelector('.title');
            var title = (card.getAttribute('title') || (titleEl && titleEl.textContent) || ('video_' + videoId)).trim();

            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'gm-dl-btn';
            btn.setAttribute('data-state', 'idle');
            btn.textContent = '⬇';
            btn.title = '下载最高画质：' + title;
            bindCardButton(btn, videoId, title);

            card.appendChild(btn);
        }
    }

    function bindCardButton(btn, videoId, title) {
        btn.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();
            enqueueDownload({ videoId: videoId, title: title, btn: btn });
        });
    }

    /** 是否还有没被处理的卡片（避免站点广告频繁变动时反复全量扫描） */
    function hasPendingCards() {
        var cards = document.querySelectorAll(CARD_SELECTOR);
        for (var i = 0; i < cards.length; i++) {
            if (!cards[i].querySelector('.gm-dl-btn')) return true;
        }
        return false;
    }

    /** 站点会在部分列表页懒加载内容，这里做一次轻量监听补齐 */
    function observeListCards() {
        if (typeof MutationObserver !== 'function') return;
        if (window.__gmDlObserverInstalled) return;   // 防止重复注入时叠加多个监听器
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

    function setupListPage() {
        scanListCards();
        observeListCards();
    }

    /* =====================================================================
     * 八、入口：按页面类型分发
     * ===================================================================== */
    function bootstrap() {
        var path = location.pathname;

        if (path === '/watch') {
            injectStyles();
            setupWatchPage();
            return;
        }
        if (path === '/download') {
            injectStyles();
            setupDownloadPage();
            return;
        }
        if (document.querySelector(CARD_SELECTOR)) {
            // 搜索结果页 / 首页 / 标签页等所有卡片列表
            injectStyles();
            setupListPage();
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootstrap);
    } else {
        bootstrap();
    }
})();

