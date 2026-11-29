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

    window.fetch = function (target) {
        const href = String(target);
        fetched.push(href);
        if (typeof opts.fetchImpl === 'function') return opts.fetchImpl(href, window);
        const matched = /v=(\d+)/.exec(href);
        const id = matched ? matched[1] : '0';
        const html = '<table class="download-table">' +
            '<tr><td><a data-url="https://vdownload.example.invalid/' + id + '-720p.mp4?secure=a==,1796007660">x</a></td></tr>' +
            '<tr><td><a data-url="https://vdownload.example.invalid/' + id + '-1080p.mp4?secure=b==,1796007660">x</a></td></tr>' +
            '</table>';
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(html) });
    };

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
        assert.strictEqual(call.name, '[SampleMaker] サンプル作品 B (Animation_Ver.2) [2160p].mp4');
        assert.strictEqual(call.saveAs, true);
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

    await test('按钮不在 <a> 内，点击被 preventDefault', () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const btn = page.document.querySelector('.gm-dl-btn');
        assert.strictEqual(btn.closest('a'), null, '按钮不应嵌在链接里');
        const event = click(page.window, btn);
        assert.strictEqual(event.defaultPrevented, true, '未阻止默认跳转');
        page.window.close();
    });

    await test('点击卡片按钮：先解析下载页，再下载 1080p', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL, { autoComplete: true });
        const card = page.document.querySelectorAll('.video-item-container')[2];
        const btn = card.querySelector('.gm-dl-btn');
        const title = card.getAttribute('title');

        click(page.window, btn);
        await waitFor(() => btn.getAttribute('data-state') === 'done', '卡片下载完成');

        assert.ok(page.fetched.length >= 1, '未发起解析请求');
        assert.ok(/\/download\?v=\d+/.test(page.fetched[0]), '应优先请求体积更小的下载页：' + page.fetched[0]);
        assert.strictEqual(page.downloads.length, 1);
        assert.ok(/-1080p\.mp4/.test(page.downloads[0].url), page.downloads[0].url);
        assert.ok(page.downloads[0].name.indexOf(title.slice(0, 10)) === 0, '文件名未使用卡片标题：' + page.downloads[0].name);
        assert.strictEqual(btn.textContent, '\u2713');
        assert.strictEqual(page.downloads[0].saveAs, false, '批量下载不应弹保存框');
        page.window.close();
    });

    await test('连续点击两个卡片时按队列串行下载', async () => {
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
        const page = createPage('search-latest-release.html', SEARCH_URL);   // 不自动完成，第一个任务一直占着队列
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

    await test('卡片没有 title 属性时回退到 .title 文本作为文件名', async () => {
        const pickVideoCard = (doc) => Array.from(doc.querySelectorAll('.video-item-container'))
            .filter((c) => c.querySelector('a[href*="watch?v="]'))[0];

        const page = createPage('search-latest-release.html', SEARCH_URL, {
            autoComplete: true,
            mutate: (doc) => { pickVideoCard(doc).removeAttribute('title'); },
        });
        const card = pickVideoCard(page.document);
        const expected = card.querySelector('.title').textContent.trim();

        click(page.window, card.querySelector('.gm-dl-btn'));
        await waitFor(() => card.querySelector('.gm-dl-btn').getAttribute('data-state') === 'done', '完成');
        assert.strictEqual(page.downloads[0].name.indexOf(expected.slice(0, 10)), 0, page.downloads[0].name);
        page.window.close();
    });

    await test('动态插入的卡片会被 MutationObserver 补齐按钮', async () => {
        const page = createPage('search-latest-release.html', SEARCH_URL);
        const source = Array.from(page.document.querySelectorAll('.video-item-container'))
            .filter((c) => c.querySelector('a[href*="watch?v="]'))[0];

        const clone = source.cloneNode(true);
        Array.from(clone.querySelectorAll('.gm-dl-btn')).forEach((b) => b.remove());
        clone.setAttribute('title', '动态插入的卡片');
        page.document.body.appendChild(clone);

        await waitFor(() => clone.querySelector('.gm-dl-btn'), '补齐按钮');
        assert.ok(clone.querySelector('.gm-dl-btn'));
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


