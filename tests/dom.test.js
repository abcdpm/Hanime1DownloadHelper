/**
 * DOM 集成测试（jsdom）
 * 用法：
 *   npm i jsdom            # 仅测试需要，运行用户脚本本身不需要
 *   node tests/dom.test.js
 *
 * 用 tests/fixtures 里脱敏后的固定样本构造 DOM，注入用户脚本并模拟点击，
 * 校验按钮注入位置、最高画质选择、批量队列与错误处理。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

let JSDOM;
try {
    // 允许通过 NODE_PATH 指向临时安装的 jsdom
    JSDOM = require('jsdom').JSDOM;
} catch (err) {
    console.log('\n[跳过] 未安装 jsdom，执行 `npm i jsdom` 后重跑：node tests/dom.test.js\n');
    process.exit(0);
}

const ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(ROOT, 'hanime1-download-helper.user.js');

const { readFixture } = require('./helpers/fixtures');

/** 测试里去掉人为的限流间隔与重试，避免测试变慢 */
function loadPatchedScript(retry) {
    const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
    const patched = source
        .replace('requestGap: [400, 900],', 'requestGap: [0, 0],')
        .replace('startGapSec: 1.5,', 'startGapSec: 0,')
        .replace('var LOCK_VERIFY_MS = 60;', 'var LOCK_VERIFY_MS = 0;')
        .replace('retry: 1,', 'retry: ' + retry + ',');
    assert.notStrictEqual(patched, source, '未能替换 CONFIG 中的 requestGap/retry');
    return patched;
}

const SCRIPT_SOURCE = loadPatchedScript(0);
const SCRIPT_SOURCE_RETRY = loadPatchedScript(1);
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

/**
 * 构造页面：不执行站点自带脚本（避免 Plyr/jQuery 噪声），只执行本用户脚本
 */
function createPage(sampleFile, url, options) {
    const opts = options || {};
    const dom = new JSDOM(readFixture(sampleFile), {
        url: url,
        runScripts: 'outside-only',
        pretendToBeVisual: true,
    });
    const window = dom.window;
    const downloads = [];
    const fetched = [];
    const opened = [];
    const anchorClicks = [];

    // jsdom 不实现 window.open / 导航，这里打桩便于断言
    window.open = function (url) { opened.push(String(url)); return null; };
    window.HTMLAnchorElement.prototype.click = function () {
        anchorClicks.push({ href: this.href, download: this.download });
    };

    if (!opts.noGM) {
        window.GM_download = function (config) {
            downloads.push(config);
            let failuresLeft = 0;
            if (opts.failDownloads > 0) {
                opts.failDownloads--;
                failuresLeft = 1;
            }
            if (failuresLeft > 0) {
                setTimeout(function () {
                    if (typeof config.onerror === 'function') config.onerror({ error: 'network' });
                }, 0);
                return { abort: function () { config.__aborted = true; } };
            }
            if (opts.autoComplete) {
                setTimeout(function () {
                    if (typeof config.onprogress === 'function') {
                        try { config.onprogress({ lengthComputable: true, loaded: 10, total: 100 }); } catch (e) { /* ignore */ }
                    }
                    if (typeof config.onload === 'function') config.onload();
                }, 0);
            }
            return { abort: function () { config.__aborted = true; } };
        };
    }

    const pushRequests = [];
    window.GM_xmlhttpRequest = function (config) {
        pushRequests.push(config);
        if (typeof opts.pushImpl === 'function') {
            opts.pushImpl(config, window);
            return;
        }
        setTimeout(function () {
            if (typeof config.onload === 'function') {
                config.onload({ status: 200, responseText: JSON.stringify({ ok: true, created: ['t1'], skipped: [] }) });
            }
        }, 0);
    };

    window.fetch = function (target) {
        const href = String(target);
        fetched.push(href);
        if (typeof opts.fetchImpl === 'function') return opts.fetchImpl(href, window);
        const matched = /v=(\d+)/.exec(href);
        const id = matched ? matched[1] : '0';
        const html = '<!DOCTYPE html><html><head>' +
            '<title>下載 [DetailTitle] 作品 ' + id + ' - H動漫/裏番/線上看 - Hanime1.me</title>' +
            '<meta property="og:title" content="下載 [DetailTitle] 作品 ' + id + ' - Hanime1.me">' +
            '</head><body><div class="mobile-padding"><h3>[DetailTitle] 作品 ' + id + '</h3>' +
            '<table class="download-table">' +
            '<tr><td><a data-url="https://vdownload.example.invalid/' + id + '-720p.mp4?secure=a==,4102444800">x</a></td></tr>' +
            '<tr><td><a data-url="https://vdownload.example.invalid/' + id + '-1080p.mp4?secure=b==,4102444800">x</a></td></tr>' +
            '</table></div></body></html>';
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(html) });
    };

    if (opts.pushSettings) {
        window.localStorage.setItem('hanime1-dl:settings:v1', JSON.stringify({
            pushEnabled: true,
            pushEndpoint: 'http://nas.local:10093',
            pushApiKey: 'k1',
            __v: 2,
        }));
    }

    if (typeof opts.mutate === 'function') opts.mutate(window.document, window);

    const evalTimes = opts.evalTimes || 1;
    for (let i = 0; i < evalTimes; i++) {
        window.eval(opts.retry ? SCRIPT_SOURCE_RETRY : SCRIPT_SOURCE);
    }

    return {
        dom: dom,
        window: window,
        document: window.document,
        downloads: downloads,
        fetched: fetched,
        opened: opened,
        anchorClicks: anchorClicks,
        pushRequests: pushRequests,
    };
}

function click(window, element) {
    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    element.dispatchEvent(event);
    return event;
}

let passed = 0;
const failures = [];

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            passed++;
            console.log('  \u2713 ' + name);
        }, (err) => {
            failures.push(name + ' -> ' + err.message);
            console.error('  \u2717 ' + name);
            console.error('    ' + (err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n    ') : err));
        });
}

async function run() {
    const WATCH_100001 = 'https://hanime1.me/watch?v=100001';
    const WATCH_100002 = 'https://hanime1.me/watch?v=100002';
    const WATCH_100499 = 'https://hanime1.me/watch?v=100499';
    const DOWNLOAD_100001 = 'https://hanime1.me/download?v=100001';
    const DOWNLOAD_100002 = 'https://hanime1.me/download?v=100002';
    const SEARCH_URL = 'https://hanime1.me/search?sort=%E6%9C%80%E6%96%B0%E4%B8%8A%E5%B8%82';

    /* ---------------------------------------------------------------- */
    console.log('\n[1] 播放页：新增「直链下载」按钮');

    await test('按钮注入在原生下载按钮右侧，且带样式', () => {
        const page = createPage('watch-100002.html', 'https://hanime1.me/watch?v=100002');
        const original = page.document.querySelector('#downloadBtn');
        const btn = page.document.querySelector('.gm-watch-btn');
        assert.ok(btn, '未注入 .gm-watch-btn');
        assert.strictEqual(original.nextElementSibling, btn, '按钮未紧跟在原生下载按钮之后');
        assert.strictEqual(btn.getAttribute('data-state'), 'idle');
        assert.ok(page.document.getElementById('gm-dl-style'), '未注入样式');
        assert.ok(btn.querySelector('.gm-watch-inner'), '缺少站内按钮结构');
        page.window.close();
    });

    await test('点击后直接下载 2160p，且不发起任何网络请求', async () => {
        const page = createPage('watch-100002.html', 'https://hanime1.me/watch?v=100002');
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();

        assert.strictEqual(page.downloads.length, 1, 'GM_download 调用次数不对');
        const call = page.downloads[0];
        assert.ok(/\/100002-2160p\.mp4\?secure=/.test(call.url), '下载地址不是 2160p：' + call.url);
        assert.strictEqual(call.name, '[SampleMaker] サンプル作品 B (Animation_Ver.2) 第1話 [2160p].mp4');
        assert.strictEqual(call.saveAs, false, "默认应后台静默下载（不弹保存框）");
        assert.strictEqual(page.fetched.length, 0, '播放页不应发起网络请求');
        page.window.close();
    });

    await test('进度与完成状态正确回写按钮', async () => {
        const page = createPage('watch-100002.html', 'https://hanime1.me/watch?v=100002');
        const btn = page.document.querySelector('.gm-watch-btn');
        const label = btn.querySelector('.gm-watch-label');

        click(page.window, btn);
        await flush();

        const call = page.downloads[0];
        call.onprogress({ lengthComputable: true, loaded: 50, total: 100 });
        assert.strictEqual(label.textContent, '50%');
        assert.strictEqual(btn.getAttribute('data-state'), 'downloading');

        call.onload();
        await flush();
        assert.strictEqual(label.textContent, '下载完成');
        assert.strictEqual(btn.getAttribute('data-state'), 'done');
        page.window.close();
    });

    await test('100001 播放页取 1080p（不是 DOM 里第一个 720p）', async () => {
        const page = createPage('watch-100001.html', 'https://hanime1.me/watch?v=100001');
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();
        assert.ok(/-1080p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        // 标题里没有作者时，用 #video-artist-name 补前缀
        assert.strictEqual(page.downloads[0].name, '[SampleMaker] サンプル作品 A [1080p].mp4');
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[2] 下载页：每行按钮 + 一键最高画质');

    await test('为每张下载表格追加行按钮，并各自插入最高画质栏', () => {
        const page = createPage('download-100002.html', 'https://hanime1.me/download?v=100002');
        const doc = page.document;
        const buttons = doc.querySelectorAll('.gm-direct-link');
        // 8 行按钮 + 主版本/v1 两个“一键最高画质”按钮
        assert.strictEqual(buttons.length, 10, '直链按钮数量不对');
        assert.strictEqual(buttons[0].textContent, '一键下载最高画质');

        const bars = doc.querySelectorAll('.gm-best-bar');
        assert.strictEqual(bars.length, 2, '每个版本应各有一个最高画质栏');
        assert.ok(/最高画质：2160p/.test(bars[0].textContent), bars[0].textContent);
        assert.ok(/变体 v1 最高画质：2160p/.test(bars[1].textContent), bars[1].textContent);

        const tables = doc.querySelectorAll('.download-table');
        assert.strictEqual(bars[0].nextElementSibling, tables[0], '最高画质栏应紧贴对应表格上方');
        assert.strictEqual(bars[1].nextElementSibling, tables[1], '变体表格同样应有最高画质栏');
        page.window.close();
    });

    await test('一键下载最高画质使用主版本 2160p', async () => {
        const page = createPage('download-100002.html', 'https://hanime1.me/download?v=100002');
        click(page.window, page.document.querySelector('.gm-best-bar .gm-direct-link'));
        await flush();
        assert.strictEqual(page.downloads.length, 1);
        assert.ok(/\/100002-2160p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        assert.strictEqual(page.downloads[0].name, '[SampleMaker] サンプル作品 B (Animation_Ver.2) [2160p].mp4');
        page.window.close();
    });

    await test('v1 变体行按该行画质下载，文件名带变体前缀', async () => {
        const page = createPage('download-100002.html', 'https://hanime1.me/download?v=100002');
        const links = Array.from(page.document.querySelectorAll('.download-table a[data-url]'));
        const target = links.filter((a) => /-v1-2160p\.mp4/.test(a.getAttribute('data-url')))[0];
        click(page.window, target.parentNode.querySelector('.gm-direct-link'));
        await flush();
        assert.ok(/-v1-2160p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        assert.ok(/\[v1-2160p\]\.mp4$/.test(page.downloads[0].name), page.downloads[0].name);
        page.window.close();
    });

    await test('480p 行按钮只下载 480p', async () => {
        const page = createPage('download-100001.html', 'https://hanime1.me/download?v=100001');
        const links = Array.from(page.document.querySelectorAll('.download-table a[data-url]'));
        const target = links.filter((a) => /-480p\.mp4/.test(a.getAttribute('data-url')))[0];
        click(page.window, target.parentNode.querySelector('.gm-direct-link'));
        await flush();
        assert.ok(/-480p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        page.window.close();
    });
    /* ---------------------------------------------------------------- */
    console.log('\n[3] 搜索页：卡片角标 + 串行队列');

    await test('每张视频卡片都有按钮，广告卡片没有', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const doc = page.document;
        const cards = Array.from(doc.querySelectorAll('.video-item-container'));
        const adCards = cards.filter((c) => c.querySelector('a[href*="ads.example.invalid"]'));

        assert.strictEqual(cards.length, 8, '样本卡片数量变了？');
        assert.strictEqual(adCards.length, 2, '样本广告卡片数量变了？');
        assert.strictEqual(doc.querySelectorAll('.gm-dl-btn').length, 6, '按钮数量应等于视频卡片数量');

        adCards.forEach((card) => {
            assert.strictEqual(card.querySelector('.gm-dl-btn'), null, '广告卡片不应有下载按钮');
        });
        page.window.close();
    });

    await test('封面下载按钮位于封面左上角，点击被 preventDefault', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const btn = page.document.querySelector('.gm-dl-btn');
        assert.ok(btn.closest('.thumb-container'), '下载按钮应位于封面图内');
        const event = click(page.window, btn);
        assert.strictEqual(event.defaultPrevented, true, '未阻止默认跳转');
        page.window.close();
    });

    await test('点击卡片按钮：先解析下载页，再下载 1080p', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, { autoComplete: true });
        const card = page.document.querySelectorAll('.video-item-container')[2];
        const btn = card.querySelector('.gm-dl-btn');
        const id = card.getAttribute('data-gm-video');

        click(page.window, btn);
        await waitFor(() => btn.getAttribute('data-state') === 'done', '卡片下载完成');

        assert.ok(page.fetched.length >= 1, '未发起解析请求');
        assert.ok(/\/download\?v=\d+/.test(page.fetched[0]), '应优先请求体积更小的下载页：' + page.fetched[0]);
        assert.strictEqual(page.downloads.length, 1);
        assert.ok(/-1080p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        assert.strictEqual(page.downloads[0].name, '[DetailTitle] 作品 ' + id + ' [1080p].mp4', '文件名应使用详情页标题');
        assert.strictEqual(btn.textContent, '\u2713');
        assert.strictEqual(page.downloads[0].saveAs, false, '批量下载不应弹保存框');
        page.window.close();
    });

    await test('连续点击两个卡片都会各自下载', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, { autoComplete: true });
        const buttons = page.document.querySelectorAll('.gm-dl-btn');
        click(page.window, buttons[0]);
        click(page.window, buttons[1]);
        await waitFor(() => page.downloads.length === 2, '两个任务都进入下载');
        assert.notStrictEqual(page.downloads[0].url, page.downloads[1].url, '两次下载串到了同一个地址');
        await waitFor(() => buttons[0].getAttribute('data-state') === 'done' &&
            buttons[1].getAttribute('data-state') === 'done', '两个任务都完成');
        page.window.close();
    });

    await test('解析失败时按钮变红并提示', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            fetchImpl: () => Promise.reject(new Error('网络错误')),
        });
        const btn = page.document.querySelector('.gm-dl-btn');
        click(page.window, btn);
        await waitFor(() => btn.getAttribute('data-state') === 'error', '按钮进入错误态');

        assert.strictEqual(btn.textContent, '!');
        const toast = page.document.querySelector('.gm-toast');
        assert.ok(toast, '未出现错误提示');
        assert.ok(/下载失败/.test(toast.textContent), toast.textContent);
        page.window.close();
    });

    await test('下载失败会自动重新解析直链后重试一次', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            retry: 1, failDownloads: 1, autoComplete: true,
        });
        const btn = page.document.querySelector('.gm-dl-btn');

        click(page.window, btn);
        await waitFor(() => btn.getAttribute('data-state') === 'done', '重试后完成');

        assert.strictEqual(page.downloads.length, 2, '应当重试一次');
        assert.strictEqual(page.fetched.length, 2, '重试时必须强制重新解析直链（第一次解析 + 重试解析）');
        assert.ok(/-1080p\.mp4/.test(page.downloads[1].url), page.downloads[1].url);
        page.window.close();
    });

    await test('首页 12 张卡片同样可用（列表页逻辑通用）', () => {
        const page = createPage('home.html', 'https://hanime1.me/', { autoComplete: true });
        const cards = page.document.querySelectorAll('.video-item-container');
        assert.strictEqual(cards.length, 12);
        assert.strictEqual(page.document.querySelectorAll('.gm-dl-btn').length, 12);
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[4] 播放页：异常与边界');

    await test('下载失败时按钮变红并弹出错误提示', async () => {
        const page = createPage('watch-100002.html', WATCH_100002);
        const btn = page.document.querySelector('.gm-watch-btn');
        click(page.window, btn);
        await flush();

        page.downloads[0].onerror({ error: 'network' });
        await flush();

        assert.strictEqual(btn.querySelector('.gm-watch-label').textContent, '下载失败');
        assert.strictEqual(btn.getAttribute('data-state'), 'error');
        assert.ok(page.document.querySelector('.gm-toast'), '未出现错误提示');
        page.window.close();
    });

    await test('下载中再次点击会 abort 并回到可重试状态', async () => {
        const page = createPage('watch-100002.html', WATCH_100002);
        const btn = page.document.querySelector('.gm-watch-btn');
        const label = btn.querySelector('.gm-watch-label');

        click(page.window, btn);
        await flush();
        assert.strictEqual(btn.getAttribute('data-state'), 'downloading');

        click(page.window, btn);                              // 第二次点击 = 取消
        assert.strictEqual(page.downloads[0].__aborted, true, '未调用 abort');
        assert.strictEqual(label.textContent, '已取消');

        page.downloads[0].onerror({ error: 'aborted' });       // 模拟 abort 后的回调
        await flush();
        assert.strictEqual(btn.getAttribute('data-state'), 'idle');
        assert.strictEqual(page.document.querySelector('.gm-toast'), null, '取消不应弹错误提示');
        page.window.close();
    });

    await test('切换版本变体后下载「当前变体」的最高画质', async () => {
        const page = createPage('watch-100002.html', WATCH_100002, {
            mutate: (doc) => {
                doc.querySelector('#player').innerHTML =
                    '<source src="https://vdownload.example.invalid/100002-v1-720p.mp4?secure=a==,1796007660" type="video/mp4" size="720">' +
                    '<source src="https://vdownload.example.invalid/100002-v1-2160p.mp4?secure=b==,1796007660" type="video/mp4" size="2160">';
            },
        });
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();

        assert.ok(/-v1-2160p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        assert.ok(/\[v1-2160p\]\.mp4$/.test(page.downloads[0].name), page.downloads[0].name);
        page.window.close();
    });

    await test('播放器 source 丢失时回退到网络解析', async () => {
        const page = createPage('watch-100002.html', WATCH_100002, {
            mutate: (doc) => { doc.querySelector('#player').innerHTML = ''; },
        });
        click(page.window, page.document.querySelector('.gm-watch-btn'));

        await waitFor(() => page.downloads.length === 1, '回退解析后开始下载');
        assert.ok(/\/download\?v=100002/.test(page.fetched[0]), page.fetched[0]);
        assert.ok(/-1080p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        page.window.close();
    });

    await test('原生下载按钮不存在时（未登录/改版）仍可注入并使用', async () => {
        const page = createPage('watch-100002.html', WATCH_100002, {
            mutate: (doc) => { doc.querySelector('#downloadBtn').remove(); },
        });
        const btn = page.document.querySelector('.gm-watch-btn');
        assert.ok(btn, '未注入按钮');
        assert.ok(page.document.querySelector('.video-buttons-wrapper').contains(btn), '按钮不在按钮栏里');

        click(page.window, btn);
        await flush();
        assert.ok(/2160p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);

        const event = new page.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
        btn.dispatchEvent(event);
        assert.ok(/\/download\?v=100002/.test(page.opened[0]), 'Ctrl 点击应打开原下载页：' + page.opened[0]);
        page.window.close();
    });

    await test('重复执行脚本不会重复注入播放页按钮', () => {
        const page = createPage('watch-100002.html', WATCH_100002, { evalTimes: 2 });
        assert.strictEqual(page.document.querySelectorAll('.gm-watch-btn').length, 1);
        assert.strictEqual(page.document.querySelectorAll('#gm-dl-style').length, 1);
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[5] 下载页：异常与边界');

    await test('重复执行脚本不会重复注入按钮与最高画质栏', () => {
        const page = createPage('download-100002.html', DOWNLOAD_100002, { evalTimes: 2 });
        assert.strictEqual(page.document.querySelectorAll('.gm-direct-link').length, 10);
        assert.strictEqual(page.document.querySelectorAll('.gm-best-bar').length, 2);
        page.window.close();
    });

    await test('直链已过期时点击会重新解析后再下载', async () => {
        const page = createPage('download-100001.html', DOWNLOAD_100001, {
            autoComplete: true,
            mutate: (doc) => {
                Array.from(doc.querySelectorAll('a[data-url]')).forEach((a) => {
                    a.setAttribute('data-url', a.getAttribute('data-url').replace(/,\d+$/, ',1000000000'));
                });
            },
        });
        const links = Array.from(page.document.querySelectorAll('.download-table a[data-url]'));
        const target = links.filter((a) => /-1080p\.mp4/.test(a.getAttribute('data-url')))[0];
        click(page.window, target.parentNode.querySelector('.gm-direct-link'));

        await waitFor(() => page.downloads.length === 1, '重新解析后开始下载');
        assert.strictEqual(page.fetched.length, 1, '过期直链必须重新解析');
        assert.ok(/\/download\?v=100001/.test(page.fetched[0]), page.fetched[0]);
        assert.ok(/-1080p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        page.window.close();
    });

    await test('URL 缺少 v 参数时行按钮仍可直接下载', async () => {
        const page = createPage('download-100001.html', 'https://hanime1.me/download');
        const links = Array.from(page.document.querySelectorAll('.download-table a[data-url]'));
        const target = links.filter((a) => /-1080p\.mp4/.test(a.getAttribute('data-url')))[0];
        click(page.window, target.parentNode.querySelector('.gm-direct-link'));
        await flush();

        assert.strictEqual(page.downloads.length, 1);
        assert.ok(/-1080p\.mp4/.test(page.downloads[0].url));
        assert.strictEqual(page.fetched.length, 0, '有新鲜直链时不应发请求');
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[6] 列表页：队列/取消/懒加载');

    await test('排队中再次点击可把任务移出队列', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            // 把并发设为 1，让第二个任务停在“排队”状态
            mutate: (doc, win) => {
                win.localStorage.setItem('hanime1-dl:settings:v1', JSON.stringify({ concurrency: 1, startGapSec: 0 }));
            },
        });
        const buttons = page.document.querySelectorAll('.gm-dl-btn');

        click(page.window, buttons[0]);
        click(page.window, buttons[1]);
        assert.strictEqual(buttons[1].getAttribute('data-state'), 'queued');

        click(page.window, buttons[1]);       // 第二次点击 = 出队
        await flush();
        assert.strictEqual(buttons[1].getAttribute('data-state'), 'idle');
        assert.strictEqual(buttons[1].textContent, '⬇');

        await waitFor(() => page.downloads.length === 1, '第一个任务开始下载');
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.strictEqual(page.downloads.length, 1, '被移出队列的任务不应开始下载');
        page.window.close();
    });

    await test('下载中再次点击会 abort 并静默回退', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const btn = page.document.querySelector('.gm-dl-btn');

        click(page.window, btn);
        await waitFor(() => btn.getAttribute('data-state') === 'downloading', '进入下载状态');

        click(page.window, btn);              // 取消
        assert.strictEqual(page.downloads[0].__aborted, true, '未调用 abort');

        page.downloads[0].onerror({ error: 'aborted' });
        await waitFor(() => btn.getAttribute('data-state') === 'idle', '取消后回到空闲');
        assert.strictEqual(page.document.querySelector('.gm-toast'), null, '取消不应弹错误提示');
        page.window.close();
    });

    await test('详情页取不到标题时回退到卡片标题', async () => {
        const pickVideoCard = (doc) => Array.from(doc.querySelectorAll('.video-item-container'))
            .filter((c) => c.querySelector('a[href*="watch?v="]'))[0];

        const page = createPage('search-latest-release.html', SEARCH_URL, {
            autoComplete: true,
            mutate: (doc) => { pickVideoCard(doc).removeAttribute('title'); },
            fetchImpl: () => Promise.resolve({
                ok: true,
                status: 200,
                text: () => Promise.resolve(
                    '<table class="download-table"><tr><td>' +
                    '<a data-url="https://vdownload.example.invalid/1-1080p.mp4?secure=b==,4102444800">x</a>' +
                    '</td></tr></table>'
                ),
            }),
        });
        const card = pickVideoCard(page.document);
        const expected = card.querySelector('.title').textContent.trim();

        click(page.window, card.querySelector('.gm-dl-btn'));
        await waitFor(() => card.querySelector('.gm-dl-btn').getAttribute('data-state') === 'done', '完成');
        assert.strictEqual(page.downloads[0].name.indexOf(expected.slice(0, 10)), 0, page.downloads[0].name);
        page.window.close();
    });

    await test('搜索页下载使用详情页标题（而非卡片标题）', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, { autoComplete: true });
        const card = videoCards(page.document)[0];
        const id = card.getAttribute('data-gm-video');
        const cardTitleText = card.getAttribute('title');

        click(page.window, card.querySelector('.gm-dl-btn'));
        await waitFor(() => page.downloads.length === 1, '开始下载');

        assert.strictEqual(page.downloads[0].name, '[DetailTitle] 作品 ' + id + ' [1080p].mp4');
        assert.notStrictEqual(page.downloads[0].name.indexOf(cardTitleText), 0, '不应再使用卡片标题');

        await waitFor(() => {
            const node = page.document.querySelector('.gm-notify-title');
            return node && node.textContent === '[DetailTitle] 作品 ' + id;
        }, '通知标题同步为详情页标题');
        page.window.close();
    });

    await test('动态插入的卡片会被 MutationObserver 补齐按钮', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const source = Array.from(page.document.querySelectorAll('.video-item-container'))
            .filter((c) => c.querySelector('a[href*="watch?v="]'))[0];

        const clone = source.cloneNode(true);
        Array.from(clone.querySelectorAll('.gm-dl-btn, .gm-dl-check-wrap, .gm-dl-badge')).forEach((node) => node.remove());
        clone.setAttribute('title', '动态插入的卡片');
        page.document.body.appendChild(clone);

        await waitFor(() => clone.querySelector('.gm-dl-btn'), '补齐按钮');
        assert.ok(clone.querySelector('.gm-dl-btn'));
        assert.ok(clone.querySelector('.gm-dl-check'), '同时应补齐勾选框');
        page.window.close();
    });

    await test('非 watch/download/列表页不注入任何东西', () => {
        const page = createPage('download-100001.html', 'https://hanime1.me/about');
        assert.strictEqual(page.document.querySelectorAll('.gm-dl-btn').length, 0);
        assert.strictEqual(page.document.querySelectorAll('.gm-direct-link').length, 0);
        assert.strictEqual(page.document.getElementById('gm-dl-style'), null);
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[7] 兜底：GM_download 不可用');

    await test('没有 GM_download 时退化为浏览器原生下载', async () => {
        const page = createPage('watch-100001.html', WATCH_100001, { noGM: true });
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();

        assert.strictEqual(page.anchorClicks.length, 1, '未触发原生下载');
        assert.ok(/-1080p\.mp4/.test(page.anchorClicks[0].href), page.anchorClicks[0].href);
        assert.ok(/\[1080p\]\.mp4$/.test(page.anchorClicks[0].download), page.anchorClicks[0].download);
        assert.strictEqual(page.document.querySelector('.gm-watch-label').textContent, '下载完成');
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[8] 批量勾选 / 已下载记录 / 底部工具条');

    const HISTORY_KEY = 'hanime1-dl:history:v1';
    const SETTINGS_KEY = 'hanime1-dl:settings:v1';

    function setChecked(window, checkbox, checked) {
        checkbox.setAttribute('aria-checked', checked ? 'true' : 'false');
        checkbox.dispatchEvent(new window.Event('change', { bubbles: true }));
    }

    function videoCards(document) {
        return Array.from(document.querySelectorAll('.video-item-container'))
            .filter((card) => card.querySelector('a[href*="watch?v="]'));
    }

    await test('勾选框覆盖在封面右上角，点击不跳转且能勾选', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const checks = page.document.querySelectorAll('.gm-dl-check');
        assert.strictEqual(checks.length, 6);

        const first = checks[0];
        assert.ok(first.closest('.thumb-container'), '勾选框应位于封面图内');
        assert.ok(first.parentNode.classList.contains('gm-dl-check-wrap'));

        const event = click(page.window, first);
        assert.strictEqual(event.defaultPrevented, true, '未阻止跳转');
        assert.strictEqual(first.getAttribute('aria-checked'), 'true', '点击应能勾选');
        assert.strictEqual(page.document.querySelector('.gm-dl-count').textContent, '已选 1');

        assert.ok(page.document.querySelector('.gm-dl-dock-left'), '缺少左下角工具条');
        assert.ok(page.document.querySelector('.gm-dl-dock-right'), '缺少右下角工具条');
        assert.ok(page.document.querySelector('.gm-dl-start'), '缺少开始下载按钮');
        page.window.close();
    });

    await test('已下载记录：卡片变灰、显示徽章、默认不勾选', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => {
                win.localStorage.setItem(HISTORY_KEY, JSON.stringify({
                    '100101': { title: 'サンプル作品 01', fileName: 'x.mp4', quality: 1080, at: 1 },
                }));
            },
        });
        const card = page.document.querySelector('[data-gm-video="100101"]');
        assert.ok(card, '未给卡片标记视频 ID');
        assert.ok(card.classList.contains('gm-dl-downloaded'), '已下载卡片未变灰');
        assert.strictEqual(card.querySelector('.gm-dl-badge').textContent, '已下载');
        assert.strictEqual(card.querySelector('.gm-dl-check').getAttribute('aria-checked'), 'false');
        page.window.close();
    });

    await test('封面控件布局：下载左上、勾选右上、已下载徽章左下', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => {
                win.localStorage.setItem(HISTORY_KEY, JSON.stringify({
                    '100101': { title: 'x', fileName: 'x.mp4', quality: 1080, at: 1 },
                }));
            },
        });
        const css = page.document.getElementById('gm-dl-style').textContent;
        assert.ok(/\.gm-dl-btn\{[^}]*top:6px;left:6px/.test(css), '下载按钮应在左上角');
        assert.ok(/\.gm-dl-check-wrap\{[^}]*top:6px;right:6px/.test(css), '勾选框应在右上角');
        assert.ok(/\.gm-dl-check\{[^}]*width:22px;height:22px/.test(css), '复选框应为 22px（比 18px 大一号）');
        assert.ok(/\.gm-dl-check\[aria-checked="true"\]::after\{[^}]*font-size:14px/.test(css), '勾号字号应同步放大到 14px');
        assert.ok(/\.gm-dl-badge\{[^}]*left:6px;bottom:8px/.test(css), '已下载徽章应在左下角并上移');
        assert.ok(/\.gm-thumb-ctl\{[^}]*pointer-events:none/.test(css), '浮层不应拦截封面点击');

        const card = page.document.querySelector('[data-gm-video="100101"]');
        const badge = card.querySelector('.gm-dl-badge');
        assert.ok(badge, '缺少已下载徽章');
        assert.ok(badge.closest('.thumb-container'), '徽章应位于封面图内（左下角）');
        assert.ok(badge.parentNode.classList.contains('gm-thumb-ctl'));
        page.window.close();
    });

    await test('全选未下载会跳过已下载，但仍可手动勾选', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => {
                win.localStorage.setItem(HISTORY_KEY, JSON.stringify({
                    '100101': { title: 'x', fileName: 'x.mp4', quality: 1080, at: 1 },
                }));
            },
        });
        page.document.querySelector('[data-act="select-undownloaded"]').click();

        assert.strictEqual(page.document.querySelectorAll('.gm-dl-check[aria-checked="true"]').length, 5, '应只选中 5 个未下载的');
        assert.strictEqual(page.document.querySelector('[data-gm-video="100101"] .gm-dl-check').getAttribute('aria-checked'), 'false');

        setChecked(page.window, page.document.querySelector('[data-gm-video="100101"] .gm-dl-check'), true);
        assert.strictEqual(page.document.querySelectorAll('.gm-dl-check[aria-checked="true"]').length, 6, '已下载的应允许手动勾选');
        page.window.close();
    });

    await test('取消全选会清空勾选并禁用开始按钮', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        page.document.querySelector('[data-act="select-undownloaded"]').click();
        assert.strictEqual(page.document.querySelectorAll('.gm-dl-check[aria-checked="true"]').length, 6);
        assert.strictEqual(page.document.querySelector('.gm-dl-start').disabled, false);

        page.document.querySelector('[data-act="clear"]').click();
        assert.strictEqual(page.document.querySelectorAll('.gm-dl-check[aria-checked="true"]').length, 0);
        assert.strictEqual(page.document.querySelector('.gm-dl-start').disabled, true);
        assert.strictEqual(page.document.querySelector('.gm-dl-count').textContent, '已选 0');
        page.window.close();
    });

    await test('开始下载只下载勾选项目，完成后写入已下载记录', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, { autoComplete: true });
        const cards = videoCards(page.document);

        setChecked(page.window, cards[0].querySelector('.gm-dl-check'), true);
        setChecked(page.window, cards[1].querySelector('.gm-dl-check'), true);
        assert.ok(/本地下载 \(2\)/.test(page.document.querySelector('.gm-dl-start').textContent));

        page.document.querySelector('.gm-dl-start').click();
        await waitFor(() => page.downloads.length === 2, '两个勾选任务进入下载');
        await waitFor(() => page.document.querySelectorAll('.gm-dl-downloaded').length >= 2, '卡片标记为已下载');

        const history = JSON.parse(page.window.localStorage.getItem(HISTORY_KEY) || '{}');
        assert.ok(history[cards[0].getAttribute('data-gm-video')], '未记录第一个视频');
        assert.ok(history[cards[1].getAttribute('data-gm-video')], '未记录第二个视频');
        assert.strictEqual(page.document.querySelectorAll('.gm-dl-check[aria-checked="true"]').length, 0, '开始下载后应清空勾选');
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[9] 通知栏 / 设置面板 / 静默下载');

    await test('下载时右上角出现通知，成功后标记完成', async () => {
        const page = createPage('watch-100001.html', WATCH_100001, { autoComplete: true });
        click(page.window, page.document.querySelector('.gm-watch-btn'));

        await waitFor(() => page.document.querySelector('.gm-notify-item'), '出现通知');
        const item = page.document.querySelector('.gm-notify-item');
        assert.ok(/サンプル作品 A/.test(item.querySelector('.gm-notify-title').textContent), item.textContent);

        await waitFor(() => item.getAttribute('data-state') === 'done', '通知变为完成');
        assert.ok(/已保存/.test(item.querySelector('.gm-notify-status').textContent), item.textContent);
        page.window.close();
    });

    await test('失败通知里点“重试”会重新下载', async () => {
        const page = createPage('watch-100001.html', WATCH_100001, { failDownloads: 1, autoComplete: true });
        click(page.window, page.document.querySelector('.gm-watch-btn'));

        await waitFor(() => {
            const node = page.document.querySelector('.gm-notify-item');
            return node && node.getAttribute('data-state') === 'error';
        }, '进入失败状态');

        const item = page.document.querySelector('.gm-notify-item');
        const retry = item.querySelector('.gm-notify-retry');
        assert.strictEqual(retry.hidden, false, '失败时应显示重试按钮');
        assert.ok(/失败/.test(item.querySelector('.gm-notify-status').textContent), item.textContent);

        retry.click();
        await waitFor(() => page.downloads.length === 2, '重试后再次调用下载');
        await waitFor(() => item.getAttribute('data-state') === 'done', '重试成功');
        page.window.close();
    });

    await test('设置面板可修改并发数并持久化到 localStorage', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        page.document.querySelector('.gm-dl-dock-right [data-act="settings"]').click();
        const modal = page.document.querySelector('.gm-dl-modal');
        assert.ok(modal, '未打开设置面板');
        assert.strictEqual(modal.querySelector('[name="titleSource"]').value, 'h3', '标题来源默认应为 #shareBtn-title');
        assert.strictEqual(modal.querySelectorAll('[name="titleSource"] option').length, 3);

        modal.querySelector('[name="concurrency"]').value = '3';
        modal.querySelector('[name="startGapSec"]').value = '2';
        modal.querySelector('[name="subDir"]').value = 'Hanime1';
        modal.querySelector('[name="saveAs"]').value = '1';
        modal.querySelector('[name="titleSource"]').value = 'og';
        modal.querySelector('.gm-dl-save').click();

        assert.strictEqual(page.document.querySelector('.gm-dl-modal'), null, '保存后应关闭面板');
        const saved = JSON.parse(page.window.localStorage.getItem(SETTINGS_KEY) || '{}');
        assert.strictEqual(saved.concurrency, 3);
        assert.strictEqual(saved.startGapSec, 2);
        assert.strictEqual(saved.subDir, 'Hanime1');
        assert.strictEqual(saved.saveAs, true);
        assert.strictEqual(saved.titleSource, 'og');

        page.document.querySelector('.gm-dl-dock-right [data-act="settings"]').click();
        assert.strictEqual(page.document.querySelector('[name="concurrency"]').value, '3', '再次打开应回显');
        assert.strictEqual(page.document.querySelector('[name="titleSource"]').value, 'og', '标题来源应回显');
        page.window.close();
    });

    await test('默认用 #shareBtn-title 作为文件名', async () => {
        const page = createPage('watch-100002.html', WATCH_100002);
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();
        assert.strictEqual(
            page.downloads[0].name,
            '[SampleMaker] サンプル作品 B (Animation_Ver.2) 第1話 [2160p].mp4'
        );
        page.window.close();
    });

    await test('设置 titleSource=og 时改用 og:title', async () => {
        const page = createPage('watch-100002.html', WATCH_100002, {
            mutate: (doc, win) => {
                win.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ titleSource: 'og', __v: 2 }));
            },
        });
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();
        assert.strictEqual(
            page.downloads[0].name,
            '[SampleMaker] サンプル作品 B (Animation_Ver.2) [2160p].mp4'
        );
        page.window.close();
    });

    await test('设置 titleSource=title 时改用 <title>', async () => {
        const page = createPage('watch-100002.html', WATCH_100002, {
            mutate: (doc, win) => {
                win.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ titleSource: 'title', __v: 2 }));
            },
        });
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();
        assert.strictEqual(
            page.downloads[0].name,
            '[SampleBrand] [SampleMaker] サンプル作品 B (Animation_Ver.2) [2160p].mp4'
        );
        page.window.close();
    });

    await test('标题来源配置对下载页同样生效', async () => {
        const page = createPage('download-100002.html', DOWNLOAD_100002, {
            mutate: (doc, win) => {
                win.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ titleSource: 'title', __v: 2 }));
            },
        });
        click(page.window, page.document.querySelector('.gm-best-bar .gm-direct-link'));
        await flush();
        assert.strictEqual(
            page.downloads[0].name,
            '[SampleBrand] [SampleMaker] サンプル作品 B (Animation_Ver.2) [2160p].mp4'
        );
        page.window.close();
    });

    await test('旧设置（无 __v）会自动迁移到默认标题来源 h3', async () => {
        const page = createPage('watch-100002.html', WATCH_100002, {
            mutate: (doc, win) => {
                // v4.1 及以前保存的设置：没有 __v，titleSource 为 title
                win.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ concurrency: 4, titleSource: 'title' }));
            },
        });
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();

        assert.strictEqual(
            page.downloads[0].name,
            '[SampleMaker] サンプル作品 B (Animation_Ver.2) 第1話 [2160p].mp4',
            '迁移后应使用 #shareBtn-title'
        );

        const saved = JSON.parse(page.window.localStorage.getItem(SETTINGS_KEY) || '{}');
        assert.strictEqual(saved.titleSource, 'h3', '迁移后应写回 h3');
        assert.strictEqual(saved.__v, 2, '应写入设置版本号');
        assert.strictEqual(saved.concurrency, 4, '其他设置应保留');
        page.window.close();
    });

    await test('新版本设置（__v=2）不会被再次迁移', async () => {
        const page = createPage('watch-100002.html', WATCH_100002, {
            mutate: (doc, win) => {
                win.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ titleSource: 'og', __v: 2 }));
            },
        });
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();

        assert.strictEqual(
            page.downloads[0].name,
            '[SampleMaker] サンプル作品 B (Animation_Ver.2) [2160p].mp4',
            '已有 __v=2 时应尊重用户选择'
        );
        page.window.close();
    });

    await test('设置里的保存子目录会体现在下载文件名中', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            autoComplete: true,
            mutate: (doc, win) => {
                win.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ subDir: 'Hanime1', concurrency: 2 }));
            },
        });
        click(page.window, page.document.querySelector('.gm-dl-btn'));
        await waitFor(() => page.downloads.length === 1, '开始下载');
        assert.ok(page.downloads[0].name.indexOf('Hanime1/') === 0, page.downloads[0].name);
        page.window.close();
    });

    await test('开启“每次询问保存位置”后 saveAs=true', async () => {
        const page = createPage('watch-100001.html', WATCH_100001, {
            mutate: (doc, win) => {
                win.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ saveAs: true }));
            },
        });
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();
        assert.strictEqual(page.downloads[0].saveAs, true);
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[10] 标题补全 / 多标签页协作');

    function dispatchStorage(window, key, newValue) {
        let event;
        try {
            event = new window.StorageEvent('storage', { key: key, newValue: newValue });
        } catch (err) {
            event = new window.Event('storage');
            event.key = key;
            event.newValue = newValue;
        }
        window.dispatchEvent(event);
    }

    await test('409499 场景：标题缺作者时补 [lmsk]，且不追加质量标签', async () => {
        const page = createPage('watch-100499.html', WATCH_100499);
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();

        assert.ok(/\/100499-2160p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        assert.strictEqual(page.downloads[0].name, '[lmsk] Claret&Promeia01 1440p.mp4');
        page.window.close();
    });

    await test('标题已含作者时不会重复加前缀', async () => {
        const page = createPage('watch-100002.html', WATCH_100002);
        click(page.window, page.document.querySelector('.gm-watch-btn'));
        await flush();
        assert.strictEqual(
            page.downloads[0].name,
            '[SampleMaker] サンプル作品 B (Animation_Ver.2) 第1話 [2160p].mp4'
        );
        page.window.close();
    });

    await test('其他标签页正在下载同一视频时会跳过', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => {
                win.localStorage.setItem('hanime1-dl:lock:100101', JSON.stringify({
                    tab: 'other-tab', token: 'other', at: Date.now(),
                }));
            },
        });
        const btn = page.document.querySelector('.gm-dl-btn');
        click(page.window, btn);

        await waitFor(() => {
            const item = page.document.querySelector('.gm-notify-item');
            return item && item.getAttribute('data-state') === 'skipped';
        }, '进入跳过状态');

        assert.strictEqual(page.downloads.length, 0, '不应发起下载');
        assert.ok(/其他标签页正在下载/.test(page.document.querySelector('.gm-notify-status').textContent));
        assert.strictEqual(btn.getAttribute('data-state'), 'idle');
        assert.ok(page.window.localStorage.getItem('hanime1-dl:lock:100101'), '不应释放别人的锁');
        page.window.close();
    });

    await test('下载会写入跨标签页锁，完成后释放', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const btn = page.document.querySelector('.gm-dl-btn');
        click(page.window, btn);

        await waitFor(() => page.downloads.length === 1, '开始下载');
        const lock = JSON.parse(page.window.localStorage.getItem('hanime1-dl:lock:100101') || 'null');
        assert.ok(lock, '下载期间应持有锁');
        assert.ok(lock.token, '锁应带 token');

        page.downloads[0].onload();
        await waitFor(() => btn.getAttribute('data-state') === 'done', '下载完成');
        await waitFor(() => page.window.localStorage.getItem('hanime1-dl:lock:100101') === null, '完成后应释放锁');
        page.window.close();
    });

    await test('下载记录会与其它标签页的记录合并，不互相覆盖', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            autoComplete: true,
            mutate: (doc, win) => {
                win.localStorage.setItem('hanime1-dl:history:v1', JSON.stringify({
                    '100199': { title: '其他标签页', fileName: 'other.mp4', quality: 1080, at: 1 },
                }));
            },
        });
        click(page.window, page.document.querySelector('.gm-dl-btn'));
        await waitFor(() => page.document.querySelector('.gm-dl-btn').getAttribute('data-state') === 'done', '下载完成');

        const history = JSON.parse(page.window.localStorage.getItem('hanime1-dl:history:v1'));
        assert.ok(history['100199'], '不应覆盖其他标签页的记录');
        assert.ok(history['100101'], '应写入本次记录');
        page.window.close();
    });

    await test('其它标签页写入下载记录后，本页卡片自动变灰', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const card = page.document.querySelector('[data-gm-video="100101"]');
        assert.ok(!card.classList.contains('gm-dl-downloaded'));

        dispatchStorage(page.window, 'hanime1-dl:history:v1', JSON.stringify({
            '100101': { title: 'x', fileName: 'x.mp4', quality: 1080, at: 1 },
        }));

        assert.ok(card.classList.contains('gm-dl-downloaded'), '未同步为已下载');
        assert.strictEqual(card.querySelector('.gm-dl-badge').textContent, '已下载');
        page.window.close();
    });

    await test('其它标签页修改设置后，本页设置面板同步', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        dispatchStorage(page.window, 'hanime1-dl:settings:v1', JSON.stringify({
            concurrency: 2, startGapSec: 3, titleSource: 'h3',
        }));
        page.document.querySelector('.gm-dl-dock-right [data-act="settings"]').click();

        const modal = page.document.querySelector('.gm-dl-modal');
        assert.strictEqual(modal.querySelector('[name="concurrency"]').value, '2');
        assert.strictEqual(modal.querySelector('[name="startGapSec"]').value, '3');
        assert.strictEqual(modal.querySelector('[name="titleSource"]').value, 'h3');
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[11] 推送到 NAS');

    await test('未配置推送时隐藏播放页/列表页的推送入口', () => {
        const watch = createPage('watch-100002.html', WATCH_100002);
        const pushBtn = watch.document.querySelector('.gm-push-btn');
        assert.ok(pushBtn, '应注入推送按钮（未配置时隐藏）');
        assert.strictEqual(pushBtn.hidden, true);

        const list = createPage('search-latest-release.html', SEARCH_URL);
        const dockPush = list.document.querySelector('.gm-dl-dock-right [data-act="push"]');
        assert.ok(dockPush, '列表页应有推送按钮');
        assert.strictEqual(dockPush.hidden, true);
        watch.window.close();
        list.window.close();
    });

    await test('播放页推送：POST 直链 + 详情页标题到 NAS', async () => {
        const page = createPage('watch-100002.html', WATCH_100002, { pushSettings: true });
        const pushBtn = page.document.querySelector('.gm-push-btn');
        assert.strictEqual(pushBtn.hidden, false, '配置后应显示推送按钮');

        click(page.window, pushBtn);
        await waitFor(() => page.pushRequests.length === 1, '发起推送请求');

        const req = page.pushRequests[0];
        assert.strictEqual(req.method, 'POST');
        assert.strictEqual(req.url, 'http://nas.local:10093/api/tasks');
        assert.strictEqual(req.headers['X-API-Key'], 'k1');
        assert.strictEqual(req.headers['Content-Type'], 'application/json');

        const body = JSON.parse(req.data);
        assert.strictEqual(body.url, 'https://vdownload.example.invalid/100002-2160p.mp4?secure=fixture-token-2160,4102444800');
        assert.strictEqual(body.quality, 2160);
        assert.strictEqual(body.title, '[SampleMaker] サンプル作品 B (Animation/Ver.2) 第1話');
        assert.strictEqual(body.fileName, '[SampleMaker] サンプル作品 B (Animation_Ver.2) 第1話 [2160p].mp4');
        assert.strictEqual(body.source, 'hanime1-userscript');

        await waitFor(() => pushBtn.getAttribute('data-state') === 'done', '推送完成');
        assert.strictEqual(pushBtn.querySelector('.gm-push-label').textContent, '已推送');
        assert.strictEqual(page.downloads.length, 0, '推送不应触发本地下载');
        page.window.close();
    });

    await test('列表页批量推送：逐个解析直链并使用详情页标题', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, { pushSettings: true });
        const cards = videoCards(page.document);
        setChecked(page.window, cards[0].querySelector('.gm-dl-check'), true);
        setChecked(page.window, cards[1].querySelector('.gm-dl-check'), true);

        page.document.querySelector('.gm-dl-dock-right [data-act="push"]').click();
        await waitFor(() => page.pushRequests.length === 2, '两个任务都推送');

        const first = JSON.parse(page.pushRequests[0].data);
        assert.strictEqual(first.title, '[DetailTitle] 作品 100101');
        assert.strictEqual(first.fileName, '[DetailTitle] 作品 100101 [1080p].mp4');
        assert.ok(/100101-1080p\.mp4/.test(first.url), first.url);
        assert.strictEqual(page.document.querySelectorAll('.gm-dl-check[aria-checked="true"]').length, 0, '推送后应清空勾选');
        page.window.close();
    });

    await test('推送失败时按钮变红并提示', async () => {
        const page = createPage('watch-100001.html', WATCH_100001, {
            pushSettings: true,
            pushImpl: (config) => setTimeout(() => {
                config.onload({ status: 500, responseText: '{"error":"boom"}' });
            }, 0),
        });
        const pushBtn = page.document.querySelector('.gm-push-btn');
        click(page.window, pushBtn);

        await waitFor(() => pushBtn.getAttribute('data-state') === 'error', '推送失败状态');
        assert.strictEqual(pushBtn.querySelector('.gm-push-label').textContent, '推送失败');
        const toast = page.document.querySelector('.gm-toast');
        assert.ok(toast && /推送失败/.test(toast.textContent), '应提示失败原因');
        page.window.close();
    });

    await test('设置面板可保存推送配置并立即显示入口', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const dockPush = page.document.querySelector('.gm-dl-dock-right [data-act="push"]');
        assert.strictEqual(dockPush.hidden, true);

        page.document.querySelector('.gm-dl-dock-right [data-act="settings"]').click();
        const modal = page.document.querySelector('.gm-dl-modal');
        modal.querySelector('[name="pushEnabled"]').value = '1';
        modal.querySelector('[name="pushEndpoint"]').value = '192.168.1.10:10093/';
        modal.querySelector('[name="pushApiKey"]').value = 'k9';
        modal.querySelector('.gm-dl-save').click();

        const saved = JSON.parse(page.window.localStorage.getItem(SETTINGS_KEY) || '{}');
        assert.strictEqual(saved.pushEnabled, true);
        assert.strictEqual(saved.pushEndpoint, 'http://192.168.1.10:10093');
        assert.strictEqual(saved.pushApiKey, 'k9');
        assert.strictEqual(dockPush.hidden, false, '保存后应显示推送按钮');
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    await test('右下角「设置」文字按钮在播放页/下载页/列表页都存在', () => {
        const cases = [
            ['watch-100001.html', WATCH_100001],
            ['download-100001.html', DOWNLOAD_100001],
            ['search-latest-release.html', SEARCH_URL],
        ];
        cases.forEach(([fixture, url]) => {
            const page = createPage(fixture, url);
            const dock = page.document.querySelector('.gm-dl-dock-right');
            const btn = dock && dock.querySelector('[data-act="settings"]');
            assert.ok(btn, '缺少右下角「设置」按钮：' + url);
            assert.strictEqual(btn.textContent, '设置', '设置按钮应为文字形式');
            assert.strictEqual(page.document.querySelector('.gm-dl-fab'), null, '不应再有圆形浮动按钮');
            btn.click();
            assert.ok(page.document.querySelector('.gm-dl-modal'), '点击后应打开设置面板：' + url);
            page.window.close();
        });
    });

    await test('列表页右下角：本地下载 / 推送到下载服务 / 设置 并排', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const right = page.document.querySelector('.gm-dl-dock-right');
        const start = right.querySelector('[data-act="start"]');
        const push = right.querySelector('[data-act="push"]');
        const settings = right.querySelector('[data-act="settings"]');

        assert.strictEqual(start.textContent, '本地下载 (0)');
        assert.strictEqual(push.textContent, '推送到下载服务 (0)');
        assert.strictEqual(settings.textContent, '设置');
        assert.ok(/gm-dl-push/.test(push.className), '推送按钮应使用绿色样式类');
        assert.strictEqual(right.querySelectorAll('button').length, 3, '右下角应只有三个按钮');
        assert.strictEqual(page.document.querySelectorAll('.gm-dl-fab').length, 0);
        page.window.close();
    });

    await test('设置面板包含全部设置项并持久化新增项', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        page.document.querySelector('.gm-dl-dock-right [data-act="settings"]').click();
        const modal = page.document.querySelector('.gm-dl-modal');

        ['concurrency', 'startGapSec', 'saveAs', 'subDir', 'maxQuality', 'titleSource', 'retry',
            'cacheTTL', 'requestGapMin', 'requestGapMax', 'historyLimit',
            'pushEnabled', 'pushEndpoint', 'pushApiKey'].forEach((name) => {
            assert.ok(modal.querySelector('[name="' + name + '"]'), '缺少设置项：' + name);
        });
        assert.ok(modal.querySelector('.gm-dl-clear'), '缺少「清空已下载记录」');
        assert.strictEqual(modal.querySelectorAll('.gm-dl-group').length, 3, '设置应分为 3 组');

        assert.strictEqual(modal.querySelector('[name="cacheTTL"]').value, '10', '默认直链缓存 10 分钟');
        assert.strictEqual(modal.querySelector('[name="historyLimit"]').value, '2000', '默认记录上限 2000');

        modal.querySelector('[name="cacheTTL"]').value = '30';
        modal.querySelector('[name="requestGapMin"]').value = '900';
        modal.querySelector('[name="requestGapMax"]').value = '300';   // 倒序应自动交换
        modal.querySelector('[name="historyLimit"]').value = '500';
        modal.querySelector('.gm-dl-save').click();

        const saved = JSON.parse(page.window.localStorage.getItem(SETTINGS_KEY) || '{}');
        assert.strictEqual(saved.cacheTTL, 30 * 60000, '缓存分钟应换算为毫秒');
        assert.deepStrictEqual(saved.requestGap, [300, 900], '间隔应被校正为升序');
        assert.strictEqual(saved.historyLimit, 500);

        page.document.querySelector('.gm-dl-dock-right [data-act="settings"]').click();
        const again = page.document.querySelector('.gm-dl-modal');
        assert.strictEqual(again.querySelector('[name="cacheTTL"]').value, '30', '应回显分钟数');
        assert.strictEqual(again.querySelector('[name="requestGapMin"]').value, '300');
        assert.strictEqual(again.querySelector('[name="requestGapMax"]').value, '900');
        assert.strictEqual(again.querySelector('[name="historyLimit"]').value, '500');
        page.window.close();
    });

    await test('恢复默认只重置表单，保存后才写入', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => {
                win.localStorage.setItem(SETTINGS_KEY, JSON.stringify({
                    concurrency: 2, cacheTTL: 60 * 60000, historyLimit: 300, __v: 2,
                }));
            },
        });
        page.document.querySelector('.gm-dl-dock-right [data-act="settings"]').click();
        const modal = page.document.querySelector('.gm-dl-modal');
        assert.strictEqual(modal.querySelector('[name="cacheTTL"]').value, '60');

        modal.querySelector('.gm-dl-reset').click();
        assert.strictEqual(modal.querySelector('[name="cacheTTL"]').value, '10', '恢复默认应回到 10 分钟');
        assert.strictEqual(modal.querySelector('[name="historyLimit"]').value, '2000');
        assert.strictEqual(modal.querySelector('[name="concurrency"]').value, '6');

        let stored = JSON.parse(page.window.localStorage.getItem(SETTINGS_KEY) || '{}');
        assert.strictEqual(stored.cacheTTL, 60 * 60000, '未点保存前不应改写存储');

        modal.querySelector('.gm-dl-save').click();
        stored = JSON.parse(page.window.localStorage.getItem(SETTINGS_KEY) || '{}');
        assert.strictEqual(stored.cacheTTL, 10 * 60000, '保存后写入默认值');
        assert.strictEqual(stored.historyLimit, 2000);

        page.document.querySelector('.gm-dl-dock-right [data-act="settings"]').click();
        const reopened = page.document.querySelector('.gm-dl-modal');
        reopened.querySelector('.gm-dl-cancel').click();
        assert.strictEqual(page.document.querySelector('.gm-dl-modal'), null, '关闭按钮应关闭面板');
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[12] 下载服务双向同步');

    await test('同步服务端「已下载」记录到本地并让卡片变灰', async () => {
        const calls = [];
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            pushSettings: true,
            pushImpl: (config) => {
                calls.push({ method: config.method, url: config.url });
                if (/\/api\/sync$/.test(config.url)) {
                    setTimeout(() => config.onload({
                        status: 200,
                        responseText: JSON.stringify({
                            ok: true,
                            downloaded: [{
                                videoId: '100101',
                                title: 'サンプル作品 01',
                                fileName: 'サンプル作品 01 [1080p].mp4',
                                at: '2026-01-01T00:00:00.000Z',
                                source: 'nas',
                            }],
                        }),
                    }), 0);
                    return;
                }
                setTimeout(() => config.onload({ status: 200, responseText: '{"ok":true}' }), 0);
            },
        });

        await waitFor(() => {
            const card = page.document.querySelector('[data-gm-video="100101"]');
            return card && card.classList.contains('gm-dl-downloaded');
        }, '服务端已下载记录应同步为已下载');

        const history = JSON.parse(page.window.localStorage.getItem(HISTORY_KEY) || '{}');
        assert.ok(history['100101'], '本地记录应补上该视频');
        assert.strictEqual(history['100101'].source, 'nas');
        assert.strictEqual(history['100101'].fileName, 'サンプル作品 01 [1080p].mp4');
        assert.ok(calls.some((c) => /\/api\/sync$/.test(c.url)), '应请求 /api/sync');
        assert.strictEqual(
            page.document.querySelector('[data-gm-video="100101"] .gm-dl-badge').textContent,
            '已下载'
        );
        page.window.close();
    });

    await test('其它标签页持有同步锁时本页不重复请求', async () => {
        const calls = [];
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            pushSettings: true,
            mutate: (doc, win) => {
                win.localStorage.setItem('hanime1-dl:sync:v1', JSON.stringify({ tab: 'other-tab', at: Date.now() }));
            },
            pushImpl: (config) => {
                calls.push(config.url);
                setTimeout(() => config.onload({ status: 200, responseText: '{"ok":true,"downloaded":[]}' }), 0);
            },
        });

        await new Promise((resolve) => setTimeout(resolve, 2200));
        assert.strictEqual(calls.length, 0, '别的标签页持有锁时不应发请求：' + JSON.stringify(calls));
        page.window.close();
    });

    await test('本地下载记录会回传下载服务（双向同步）', async () => {
        const puts = [];
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            pushSettings: true,
            autoComplete: true,
            pushImpl: (config) => {
                if (config.method === 'PUT' && /\/api\/state$/.test(config.url)) {
                    puts.push(JSON.parse(config.data || '{}'));
                    setTimeout(() => config.onload({ status: 200, responseText: '{"ok":true,"added":1}' }), 0);
                    return;
                }
                setTimeout(() => config.onload({ status: 200, responseText: '{"ok":true,"downloaded":[]}' }), 0);
            },
        });

        const card = videoCards(page.document)[0];
        const id = card.getAttribute('data-gm-video');
        card.querySelector('.gm-dl-btn').click();
        await waitFor(() => page.downloads.length === 1, '开始本地下载');

        await waitFor(() => puts.length > 0, '应回传 PUT /api/state');
        const payload = puts[0].downloaded || {};
        assert.ok(payload[id], '回传记录应包含刚下载的视频：' + JSON.stringify(payload));
        assert.ok(payload[id].fileName, '回传记录应带文件名');
        assert.ok(payload[id].at, '回传记录应带时间');
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[13] 勾选状态记忆（跨刷新 / 多标签页）');

    const CHECKS_KEY = 'hanime1-dl:checked:v1';

    await test('勾选写入 localStorage，刷新页面后恢复', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const card = videoCards(page.document)[0];
        const id = card.getAttribute('data-gm-video');
        click(page.window, card.querySelector('.gm-dl-check'));

        const stored = JSON.parse(page.window.localStorage.getItem(CHECKS_KEY) || '{}');
        assert.ok(stored[id] && stored[id].on === true, '应写入勾选记录：' + JSON.stringify(stored));
        assert.ok(stored[id].at > 0, '应带时间戳');
        page.window.close();

        const reloaded = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => win.localStorage.setItem(CHECKS_KEY, JSON.stringify(stored)),
        });
        const restored = reloaded.document.querySelector('[data-gm-video="' + id + '"]');
        assert.strictEqual(restored.querySelector('.gm-dl-check').getAttribute('aria-checked'), 'true', '刷新后应恢复勾选');
        assert.strictEqual(reloaded.document.querySelector('.gm-dl-count').textContent, '已选 1');
        const start = reloaded.document.querySelector('.gm-dl-start');
        assert.strictEqual(start.textContent, '本地下载 (1)');
        assert.strictEqual(start.disabled, false, '恢复勾选后按钮应可用');
        assert.strictEqual(
            reloaded.document.querySelector('.gm-dl-dock-right [data-act="push"]').textContent,
            '推送到下载服务 (1)'
        );
        reloaded.window.close();
    });

    await test('取消勾选写入墓碑，刷新后不恢复', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const card = videoCards(page.document)[0];
        const id = card.getAttribute('data-gm-video');
        const check = card.querySelector('.gm-dl-check');

        click(page.window, check);
        click(page.window, check);
        assert.strictEqual(check.getAttribute('aria-checked'), 'false', '两次点击应取消勾选');

        const stored = JSON.parse(page.window.localStorage.getItem(CHECKS_KEY) || '{}');
        assert.strictEqual(stored[id].on, false, '应写入取消墓碑，而不是删掉条目');
        assert.ok(stored[id].at > 0);
        page.window.close();

        const reloaded = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => win.localStorage.setItem(CHECKS_KEY, JSON.stringify(stored)),
        });
        const restored = reloaded.document.querySelector('[data-gm-video="' + id + '"]');
        assert.strictEqual(restored.querySelector('.gm-dl-check').getAttribute('aria-checked'), 'false', '刷新后不应恢复勾选');
        assert.strictEqual(reloaded.document.querySelector('.gm-dl-count').textContent, '已选 0');
        reloaded.window.close();
    });

    await test('多标签页：写入时合并而非覆盖其它标签页的勾选', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => {
                win.localStorage.setItem(CHECKS_KEY, JSON.stringify({
                    '999001': { on: true, at: Date.now() - 5000 },
                }));
            },
        });
        const card = videoCards(page.document)[0];
        const id = card.getAttribute('data-gm-video');
        click(page.window, card.querySelector('.gm-dl-check'));

        const stored = JSON.parse(page.window.localStorage.getItem(CHECKS_KEY) || '{}');
        assert.strictEqual(stored[id].on, true, '本页勾选应写入');
        assert.strictEqual(stored['999001'].on, true, '不得抹掉其它标签页的勾选');
        page.window.close();
    });

    await test('其它标签页改动勾选后本页 storage 事件立即同步', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const cards = videoCards(page.document);
        const id0 = cards[0].getAttribute('data-gm-video');
        const id1 = cards[1].getAttribute('data-gm-video');

        const next = {};
        next[id0] = { on: true, at: Date.now() };
        next[id1] = { on: false, at: Date.now() };
        page.window.dispatchEvent(new page.window.StorageEvent('storage', {
            key: CHECKS_KEY,
            newValue: JSON.stringify(next),
        }));

        assert.strictEqual(cards[0].querySelector('.gm-dl-check').getAttribute('aria-checked'), 'true', '其它标签页勾选应同步');
        assert.strictEqual(cards[1].querySelector('.gm-dl-check').getAttribute('aria-checked'), 'false');
        assert.strictEqual(page.document.querySelector('.gm-dl-count').textContent, '已选 1');
        page.window.close();
    });

    await test('已下载的卡片不恢复勾选，并把存储里的勾选改成取消', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => {
                win.localStorage.setItem(HISTORY_KEY, JSON.stringify({
                    '100101': { title: 'x', fileName: 'x.mp4', quality: 1080, at: 1 },
                }));
                win.localStorage.setItem(CHECKS_KEY, JSON.stringify({
                    '100101': { on: true, at: 100 },
                    '100102': { on: true, at: 100 },
                }));
            },
        });

        const done = page.document.querySelector('[data-gm-video="100101"]');
        assert.strictEqual(done.querySelector('.gm-dl-check').getAttribute('aria-checked'), 'false', '已下载卡片不恢复勾选');
        const other = page.document.querySelector('[data-gm-video="100102"]');
        assert.strictEqual(other.querySelector('.gm-dl-check').getAttribute('aria-checked'), 'true', '未下载的应恢复');

        const stored = JSON.parse(page.window.localStorage.getItem(CHECKS_KEY) || '{}');
        assert.strictEqual(stored['100101'].on, false, '应补写取消墓碑');
        assert.strictEqual(stored['100102'].on, true, '未下载的不受影响');
        page.window.close();
    });

    await test('本地下载完成后自动取消勾选，刷新不复活', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, { autoComplete: true });
        const card = videoCards(page.document)[0];
        const id = card.getAttribute('data-gm-video');
        click(page.window, card.querySelector('.gm-dl-check'));
        assert.strictEqual(card.querySelector('.gm-dl-check').getAttribute('aria-checked'), 'true');

        card.querySelector('.gm-dl-btn').click();
        await waitFor(() => card.classList.contains('gm-dl-downloaded'), '下载完成并标记已下载');
        assert.strictEqual(card.querySelector('.gm-dl-check').getAttribute('aria-checked'), 'false', '完成后应取消勾选');

        const stored = JSON.parse(page.window.localStorage.getItem(CHECKS_KEY) || '{}');
        assert.strictEqual(stored[id].on, false, '应写入取消墓碑');
        page.window.close();
    });

    await test('全选未下载与取消全选都会持久化勾选状态', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            mutate: (doc, win) => {
                win.localStorage.setItem(HISTORY_KEY, JSON.stringify({
                    '100101': { title: 'x', fileName: 'x.mp4', quality: 1080, at: 1 },
                }));
            },
        });

        click(page.window, page.document.querySelector('[data-act="select-undownloaded"]'));
        let stored = JSON.parse(page.window.localStorage.getItem(CHECKS_KEY) || '{}');
        assert.notStrictEqual(stored['100101'] && stored['100101'].on, true, '已下载的不能被全选勾上');
        const others = Object.keys(stored).filter((id) => id !== '100101');
        assert.ok(others.length >= 2, '未下载卡片应写入勾选：' + JSON.stringify(stored));
        assert.ok(others.every((id) => stored[id].on === true), '所有未下载卡片应为勾选状态');

        click(page.window, page.document.querySelector('[data-act="clear"]'));
        stored = JSON.parse(page.window.localStorage.getItem(CHECKS_KEY) || '{}');
        assert.ok(others.every((id) => stored[id].on === false), '取消全选应写入取消墓碑');
        page.window.close();
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[14] 过期直链（HTTP 410）自动修复');

    await test('同步到 410 失败任务时自动解析新直链并回填 /api/tasks/:id/renew', async () => {
        const renewals = [];
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            pushSettings: true,
            pushImpl: (config) => {
                if (/\/api\/sync$/.test(config.url)) {
                    setTimeout(() => config.onload({
                        status: 200,
                        responseText: JSON.stringify({
                            ok: true,
                            downloaded: [],
                            failed: [{ id: 'task410', videoId: '100101', title: '过期任务', error: 'HTTP 410', updatedAt: 't1' }],
                        }),
                    }), 0);
                    return;
                }
                if (/\/api\/tasks\/task410\/renew$/.test(config.url)) {
                    renewals.push(JSON.parse(config.data || '{}'));
                    setTimeout(() => config.onload({ status: 200, responseText: '{"ok":true}' }), 0);
                    return;
                }
                setTimeout(() => config.onload({ status: 200, responseText: '{"ok":true}' }), 0);
            },
        });

        await waitFor(() => renewals.length > 0, '应回填新直链到 /renew');
        const body = renewals[0];
        assert.ok(/100101-1080p\.mp4/.test(body.url), '应使用重新解析出的最高画质直链：' + body.url);
        assert.strictEqual(body.quality, 1080);
        assert.ok(/\[1080p\]\.mp4$/.test(body.fileName), '文件名应带画质：' + body.fileName);
        page.window.close();
    });

    await test('非 410 类失败任务不触发自动修复', async () => {
        const calls = [];
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            pushSettings: true,
            pushImpl: (config) => {
                calls.push({ method: config.method, url: config.url });
                if (/\/api\/sync$/.test(config.url)) {
                    setTimeout(() => config.onload({
                        status: 200,
                        responseText: JSON.stringify({
                            ok: true,
                            downloaded: [],
                            failed: [{ id: 'task2', videoId: '100102', title: '超时', error: '连接超时', updatedAt: 't1' }],
                        }),
                    }), 0);
                    return;
                }
                setTimeout(() => config.onload({ status: 200, responseText: '{"ok":true}' }), 0);
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 2200));
        assert.strictEqual(calls.some((c) => /\/renew$/.test(c.url)), false, '非 410 失败不应触发 renew');
        page.window.close();
    });

    await test('服务端标记 needsBrowserResolve 时即使非 410 文案也自动回填 renew', async () => {
        const renewals = [];
        const page = createPage('search-latest-release.html', SEARCH_URL, {
            pushSettings: true,
            pushImpl: (config) => {
                if (/\/api\/sync$/.test(config.url)) {
                    setTimeout(() => config.onload({
                        status: 200,
                        responseText: JSON.stringify({
                            ok: true,
                            downloaded: [],
                            failed: [{
                                id: 'task403',
                                videoId: '100102',
                                title: '被拦任务',
                                error: '直链已过期（NAS 重新解析被站点 403 拦截，请打开 hanime1.me 页面由油猴自动刷新）',
                                needsBrowserResolve: true,
                                resolveError: '403',
                                updatedAt: 't2',
                            }],
                        }),
                    }), 0);
                    return;
                }
                if (/\/api\/tasks\/task403\/renew$/.test(config.url)) {
                    renewals.push(JSON.parse(config.data || '{}'));
                    setTimeout(() => config.onload({ status: 200, responseText: '{"ok":true}' }), 0);
                    return;
                }
                setTimeout(() => config.onload({ status: 200, responseText: '{"ok":true}' }), 0);
            },
        });

        await waitFor(() => renewals.length > 0, 'needsBrowserResolve 应触发 renew');
        assert.ok(/100102-1080p\.mp4/.test(renewals[0].url), '应回填浏览器解析的新直链：' + renewals[0].url);
        page.window.close();
    });

    console.log('\n===== ' + passed + ' passed, ' + failures.length + ' failed =====');
    if (failures.length) {
        failures.forEach((f) => console.error('FAIL: ' + f));
        process.exit(1);
    }
}

function waitFor(predicate, message) {
    const limit = 3000;
    return new Promise((resolve, reject) => {
        const started = Date.now();
        (function tick() {
            if (predicate()) return resolve();
            if (Date.now() - started > limit) return reject(new Error('等待超时：' + (message || '')));
            setTimeout(tick, 10);
        })();
    });
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});


