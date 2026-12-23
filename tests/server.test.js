'use strict';
/**
 * 服务端回归测试：node tests/server.test.js
 * 覆盖：配置/超时策略、工具函数、API Key、任务存储、视频处理参数、队列重试与取消、HTTP API 端到端
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const SRC = path.join(__dirname, '..', 'server', 'src');
const { Config, DEFAULTS, computeTimeoutMs } = require(path.join(SRC, 'config'));
const { Logger } = require(path.join(SRC, 'logger'));
const { KeyStore, safeEqual } = require(path.join(SRC, 'keys'));
const { TaskStore } = require(path.join(SRC, 'store'));
const { Processor, uniquePath } = require(path.join(SRC, 'processor'));
const { Resolver, parseCandidatesFromHtml, pickBest, isUrlFresh, toCandidate } = require(path.join(SRC, 'resolver'));
const { QueueManager } = require(path.join(SRC, 'queue'));
const { LocalStateStore } = require(path.join(SRC, 'state'));
const util = require(path.join(SRC, 'util'));
const { buildTaskRecord } = require(path.join(SRC, 'api'));

const MB = 1024 * 1024;
let passed = 0;
const failures = [];

function tmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'hf-'));
}

function quietLogger() {
    return { info() { }, warn() { }, error() { }, list() { return []; } };
}

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (err) {
        failures.push(name + ' -> ' + err.message);
        console.error('  \u2717 ' + name);
        console.error('    ' + (err.stack || err).toString().split('\n').slice(0, 3).join('\n    '));
    }
}

function waitFor(predicate, message, timeoutMs) {
    const limit = timeoutMs || 10000;
    return new Promise((resolve, reject) => {
        const started = Date.now();
        (function tick() {
            let value;
            try { value = predicate(); } catch (err) { return reject(err); }
            if (value) return resolve(value);
            if (Date.now() - started > limit) return reject(new Error('等待超时：' + (message || '')));
            setTimeout(tick, 30);
        })();
    });
}

async function run() {
    /* ---------------------------------------------------------------- */
    console.log('\n[1] 配置与超时策略（重点：10 分钟以上视频）');

    await test('默认值：并发 2、超时下限 10 分钟', () => {
        const dir = tmpDir('cfg-');
        const cfg = new Config(dir);
        assert.strictEqual(cfg.get('concurrency'), 2);
        assert.strictEqual(cfg.get('minTimeoutMs'), 10 * 60 * 1000);
        assert.strictEqual(cfg.get('stallTimeoutMs'), 90 * 1000);
    });

    await test('环境变量优先于默认值', () => {
        const dir = tmpDir('cfg-');
        process.env.HF_CONCURRENCY = '5';
        process.env.HF_TRIM_START_SEC = '12';
        const cfg = new Config(dir);
        delete process.env.HF_CONCURRENCY;
        delete process.env.HF_TRIM_START_SEC;
        assert.strictEqual(cfg.get('concurrency'), 5);
        assert.strictEqual(cfg.get('trimStartSec'), 12);
    });

    await test('无 Content-Length 时至少给 10 分钟', () => {
        assert.strictEqual(computeTimeoutMs(0, DEFAULTS), 10 * 60 * 1000);
    });

    await test('大文件按体积放宽超时（不会被 10 分钟误杀）', () => {
        const oneGB = 1024 * MB;
        const timeout = computeTimeoutMs(oneGB, DEFAULTS);
        assert.ok(timeout > 10 * 60 * 1000, '应大于 10 分钟：' + timeout);
        assert.strictEqual(timeout, 1024 * DEFAULTS.timeoutPerMbMs);
    });

    await test('超时有上限，不会无限增长', () => {
        const huge = 1024 * 1024 * MB; // 1PB
        assert.strictEqual(computeTimeoutMs(huge, DEFAULTS), DEFAULTS.maxTimeoutMs);
    });

    await test('非法配置被夹到合理范围', () => {
        const dir = tmpDir('cfg-');
        const cfg = new Config(dir);
        cfg.data.concurrency = 99;
        cfg.data.retry = -3;
        cfg.data.port = 0;          // 测试用随机端口需要允许 0
        cfg.data.minTimeoutMs = 1;
        cfg.normalize();
        assert.strictEqual(cfg.get('concurrency'), 8);
        assert.strictEqual(cfg.get('retry'), 0);
        assert.strictEqual(cfg.get('port'), 0);
        assert.strictEqual(cfg.get('minTimeoutMs'), 30 * 1000);
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[2] 工具函数');

    await test('safeFileName 去掉非法字符并兜底', () => {
        assert.strictEqual(util.safeFileName('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
        assert.strictEqual(util.safeFileName('   '), 'hanime1_video.mp4');
        assert.ok(util.safeFileName('あ'.repeat(500)).length <= 120);
    });

    await test('ensureMp4 补扩展名', () => {
        assert.strictEqual(util.ensureMp4('标题 [1080p]'), '标题 [1080p].mp4');
        assert.strictEqual(util.ensureMp4('a.MP4'), 'a.MP4');
        assert.strictEqual(util.ensureMp4(''), 'hanime1_video.mp4');
    });

    await test('formatBytes 可读化', () => {
        assert.strictEqual(util.formatBytes(512), '512 B');
        assert.strictEqual(util.formatBytes(2048), '2.0 KB');
        assert.strictEqual(util.formatBytes(5 * MB), '5.0 MB');
    });

    await test('buildFileName 标题含分辨率时不再追加画质', () => {
        assert.strictEqual(util.buildFileName('[lmsk] Claret&Promeia01 1440p', 2160), '[lmsk] Claret&Promeia01 1440p.mp4');
        assert.strictEqual(util.buildFileName('普通标题', 1080), '普通标题 [1080p].mp4');
        assert.strictEqual(util.buildFileName('普通标题', 0), '普通标题.mp4');
    });

    await test('推送未带 fileName 时服务端按规则生成文件名', () => {
        const withRes = buildTaskRecord({ title: '[lmsk] Claret&Promeia01 1440p', quality: 2160, url: 'http://x/a.mp4' });
        assert.strictEqual(withRes.fileName, '[lmsk] Claret&Promeia01 1440p.mp4');

        const plain = buildTaskRecord({ title: '普通标题', quality: 1080, url: 'http://x/a.mp4' });
        assert.strictEqual(plain.fileName, '普通标题 [1080p].mp4');

        assert.throws(() => buildTaskRecord({ title: 'x' }), /直链地址不合法/);
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[3] API Key');

    await test('首次启动自动生成并写入文件', () => {
        const dir = tmpDir('key-');
        const keys = new KeyStore({ dataDir: dir, logger: quietLogger() });
        const initial = keys.ensureInitialKey();
        assert.ok(initial && initial.length >= 32);
        assert.strictEqual(fs.readFileSync(path.join(dir, 'api-key.txt'), 'utf8').trim(), initial);
        assert.strictEqual(keys.verify(initial), true);
        assert.strictEqual(keys.verify('wrong-key'), false);
        assert.strictEqual(keys.verify(''), false);
    });

    await test('预设 Key 优先，且常量时间比较', () => {
        const dir = tmpDir('key-');
        const keys = new KeyStore({ dataDir: dir, logger: quietLogger(), apiKey: 'preset-123' });
        assert.strictEqual(keys.ensureInitialKey(), null);
        assert.strictEqual(keys.verify('preset-123'), true);
        assert.strictEqual(safeEqual('abc', 'abc'), true);
        assert.strictEqual(safeEqual('abc', 'abd'), false);
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[4] 任务存储');

    await test('增删改查与状态过滤', () => {
        const dir = tmpDir('store-');
        const store = new TaskStore({ dataDir: dir, maxTasks: 50, logger: quietLogger() });
        const a = store.add({ id: 'a', title: 'A', url: 'http://x/a.mp4' });
        store.add({ id: 'b', title: 'B', url: 'http://x/b.mp4' });
        assert.strictEqual(store.list().length, 2);

        store.update('a', { status: 'done', fileName: 'A.mp4' });
        assert.strictEqual(store.get('a').status, 'done');
        assert.strictEqual(store.list({ status: 'done' }).length, 1);
        assert.strictEqual(store.list({ status: 'queued' }).length, 1);
        assert.strictEqual(store.remove('b'), true);
        assert.strictEqual(store.get('b'), null);
        assert.strictEqual(a.url, 'http://x/a.mp4');
    });

    await test('store.list 支持 exclude 排除状态（先过滤再截断）', () => {
        const dir = tmpDir('store-');
        const store = new TaskStore({ dataDir: dir, maxTasks: 50, logger: quietLogger() });
        store.add({ id: 'd1', title: 'D1', url: 'http://x/d1.mp4' });
        store.add({ id: 'd2', title: 'D2', url: 'http://x/d2.mp4' });
        store.add({ id: 'e1', title: 'E1', url: 'http://x/e1.mp4' });
        store.add({ id: 'q1', title: 'Q1', url: 'http://x/q1.mp4' });
        store.update('d1', { status: 'done' });
        store.update('d2', { status: 'done' });
        store.update('e1', { status: 'error' });
        store.update('q1', { status: 'queued' });

        const visible = store.list({ exclude: ['done'], limit: 100 });
        assert.deepStrictEqual(visible.map((t) => t.id).sort(), ['e1', 'q1'], '应排除已完成任务');
        assert.strictEqual(store.count({}), 4);
        assert.strictEqual(store.count({ exclude: ['done'] }), 2);

        // exclude 也支持逗号分隔字符串
        assert.deepStrictEqual(store.list({ exclude: 'done,error', limit: 100 }).map((t) => t.id), ['q1']);

        // 先排除再截断：limit=1 时也要拿到非 done 的任务
        const limited = store.list({ exclude: ['done'], limit: 1 });
        assert.strictEqual(limited.length, 1);
        assert.notStrictEqual(limited[0].status, 'done', '截断应发生在排除之后');
    });

    await test('重启恢复：下载中任务回到排队', () => {
        const dir = tmpDir('store-');
        const store = new TaskStore({ dataDir: dir, maxTasks: 50, logger: quietLogger() });
        store.add({ id: 'a', title: 'A', url: 'http://x/a.mp4' });
        store.update('a', { status: 'downloading', percent: 30 });
        const count = store.recoverInterrupted();
        assert.strictEqual(count, 1);
        assert.strictEqual(store.get('a').status, 'queued');
        assert.strictEqual(store.get('a').percent, 0);
    });

    await test('超出 maxTasks 时优先淘汰已结束任务', () => {
        const dir = tmpDir('store-');
        const store = new TaskStore({ dataDir: dir, maxTasks: 20, logger: quietLogger() });
        for (let i = 0; i < 30; i++) {
            store.add({ id: 't' + i, title: 'T' + i, url: 'http://x/' + i + '.mp4' });
            if (i < 10) store.update('t' + i, { status: 'done' });
        }
        assert.ok(store.list({ limit: 100 }).length <= 20, '应被裁剪到 20 条');
        assert.strictEqual(store.get('t0'), null, '最早的已结束任务应被淘汰');
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[5] 视频处理');

    await test('ffmpeg 参数：清元数据 + faststart', () => {
        const dir = tmpDir('proc-');
        const processor = new Processor(new Config(dir), quietLogger());
        const args = processor.buildFfmpegArgs('in.mp4', 'out.mp4', {});
        assert.ok(args.indexOf('-map_metadata') !== -1 && args[args.indexOf('-map_metadata') + 1] === '-1');
        assert.ok(args.indexOf('-map_chapters') !== -1);
        assert.ok(args.indexOf('+faststart') !== -1);
        assert.strictEqual(args[args.length - 1], 'out.mp4');
    });

    await test('ffmpeg 参数：片头/片尾广告裁剪', () => {
        const dir = tmpDir('proc-');
        const processor = new Processor(new Config(dir), quietLogger());
        const args = processor.buildFfmpegArgs('in.mp4', 'out.mp4', {
            trimStartSec: 10, trimEndSec: 15, durationSec: 100,
        });
        assert.strictEqual(args[args.indexOf('-ss') + 1], '10');
        assert.strictEqual(args[args.indexOf('-t') + 1], '75');
    });

    await test('uniquePath 冲突时追加序号', () => {
        const dir = tmpDir('proc-');
        fs.writeFileSync(path.join(dir, 'a.mp4'), 'x');
        const second = uniquePath(dir, 'a.mp4');
        assert.strictEqual(path.basename(second), 'a (2).mp4');
    });

    await test('touchNow 把文件时间改为当前时间', () => {
        const dir = tmpDir('proc-');
        const file = path.join(dir, 'a.mp4');
        fs.writeFileSync(file, 'x');
        const old = new Date(Date.now() - 86400000);
        fs.utimesSync(file, old, old);
        const processor = new Processor(new Config(dir), quietLogger());
        assert.strictEqual(processor.touchNow(file), true);
        const diff = Math.abs(fs.statSync(file).mtimeMs - Date.now());
        assert.ok(diff < 5000, 'mtime 应接近当前时间，实际差 ' + diff + 'ms');
    });


    /* ---------------------------------------------------------------- */
    console.log('\n[5.5] 直链重新解析（过期 410 的旧任务重试用）');

    await test('resolver 解析：候选解析 / 画质选择 / 过期与 m3u8 偏好', () => {
        const html =
            '<a data-url="https://cdn.example.invalid/1-720p.mp4?secure=a==,4102444800">720</a>' +
            '<a data-url="https://cdn.example.invalid/1-1080p.mp4?secure=b==,4102444800">1080</a>' +
            '<a data-url="https://cdn.example.invalid/1-v1-2160p.mp4?secure=c==,4102444800">v1</a>' +
            '<a data-url="https://cdn.example.invalid/1-2160p.m3u8?secure=d==,4102444800">m3u8</a>' +
            '<a data-url="https://cdn.example.invalid/1-2160p.mp4?secure=e==,1000000000">expired</a>' +
            '<video><source src="https://cdn.example.invalid/1-480p.mp4?secure=f==,4102444800" size="480"></video>';

        const list = parseCandidatesFromHtml(html);
        assert.ok(list.length >= 6, '应解析出全部候选：' + list.length);

        const fresh = list.filter((c) => isUrlFresh(c));
        assert.strictEqual(fresh.some((c) => /secure=e==/.test(c.url)), false, '过期候选应被过滤');
        assert.ok(list.some((c) => /secure=e==/.test(c.url)), '解析阶段应保留过期候选（供上层过滤）');

        const best = pickBest(fresh, {});
        assert.ok(/-1080p\.mp4/.test(best.url), '应选主版本最高画质 mp4（排除变体/m3u8）：' + best.url);
        assert.strictEqual(best.quality, 1080);

        assert.strictEqual(pickBest(fresh, { preferQuality: 720 }).quality, 720, 'preferQuality 应优先同画质');
        assert.strictEqual(pickBest(fresh, { maxQuality: 720 }).quality, 720, 'maxQuality 应封顶');

        assert.strictEqual(isUrlFresh('https://x/1-1080p.mp4?secure=a==,1000000000'), false, '过期签名应判为不新鲜');
        assert.strictEqual(isUrlFresh('https://x/1-1080p.mp4'), true, '无 secure 时间戳按有效处理');

        const c = toCandidate('https://x/1-v2-2160p.mp4?secure=abc==%2C4102444800');
        assert.strictEqual(c.variant, 'v2');
        assert.strictEqual(c.quality, 2160);
        assert.strictEqual(c.expiresAt, 4102444800000);
    });

    await test('默认配置包含管理页「安装油猴脚本」引导 URL', () => {
        assert.ok(/^https:\/\/github\.com\/abcdpm\/Hanime1DownloadHelper\/.*hanime1-download-helper\.user\.js$/.test(DEFAULTS.userscriptUrl),
            '默认 GitHub 安装地址不对：' + DEFAULTS.userscriptUrl);
        assert.ok(/^https:\/\/cdn\.jsdelivr\.net\/gh\/abcdpm\/Hanime1DownloadHelper@main\//.test(DEFAULTS.userscriptMirrorUrl),
            '默认 jsDelivr 备用地址不对：' + DEFAULTS.userscriptMirrorUrl);
    });

    await test('resolver.resolve：下载页优先、回退播放页、人机验证报错、可关闭', async () => {
        const site = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            if (u.pathname === '/download' && u.searchParams.get('v') === '1') {
                res.end('<a data-url="https://cdn.example.invalid/1-1080p.mp4?secure=a==,4102444800">1080</a>');
            } else if (u.pathname === '/download' && u.searchParams.get('v') === '2') {
                res.end('<html><body><div id="challenge-platform">Just a moment... cf-browser-verification</div></body></html>');
            } else if (u.pathname === '/download' && u.searchParams.get('v') === '3') {
                res.end('<html><body>请登录后查看</body></html>');
            } else if (u.pathname === '/watch' && u.searchParams.get('v') === '3') {
                res.end('<video><source src="https://cdn.example.invalid/3-720p.mp4?secure=z==,4102444800" size="720"></video>');
            } else if ((u.pathname === '/download' || u.pathname === '/watch') && u.searchParams.get('v') === '4') {
                res.statusCode = 403;
                res.end('Forbidden');
            } else {
                res.statusCode = 404;
                res.end('nope');
            }
        });
        await new Promise((r) => site.listen(0, '127.0.0.1', r));
        const base = 'http://127.0.0.1:' + site.address().port;

        try {
            const dir = tmpDir('resolver-');
            const config = new Config(dir);
            config.data.resolveBase = base;
            config.data.resolver = true;
            const resolver = new Resolver(config, quietLogger());

            const fresh = await resolver.resolve('1');
            assert.strictEqual(fresh.source, 'download-page');
            assert.strictEqual(fresh.quality, 1080);
            assert.ok(/-1080p\.mp4/.test(fresh.url));
            assert.strictEqual(fresh.referer, base + '/');

            const fallback = await resolver.resolve('3');
            assert.strictEqual(fallback.source, 'watch-page', '下载页无候选时应回退播放页');
            assert.strictEqual(fallback.quality, 720);

            await assert.rejects(() => resolver.resolve('2'), /人机验证/, 'Cloudflare 验证页应给出明确错误');

            const blockedErr = await resolver.resolve('4').catch((e) => e);
            assert.ok(blockedErr && blockedErr.blocked === true, '两页 403 应标记 blocked（供上层走浏览器刷新）');

            config.data.resolver = false;
            await assert.rejects(() => resolver.resolve('1'), /未开启/);
        } finally {
            await new Promise((r) => site.close(r));
        }
    });

    /* ---------------------------------------------------------------- */
    console.log('\n[6] 队列：成功 / 重试 / 失败 / 取消 / 并发');

    function fakeQueue(options) {
        const opts = options || {};
        const dir = tmpDir('queue-');
        const config = new Config(dir);
        config.data.concurrency = opts.concurrency || 2;
        config.data.retry = opts.retry || 0;
        config.data.retryDelayMs = 0;
        config.data.downloadDir = path.join(dir, 'downloads');
        config.normalize();
        const store = new TaskStore({ dataDir: dir, maxTasks: 50, logger: quietLogger() });
        const downloader = {
            calls: {},
            cancel() { return true; },
            async download(task) {
                downloader.calls[task.id] = (downloader.calls[task.id] || 0) + 1;
                if (opts.downloader) return opts.downloader(task, downloader);
                return { tempPath: path.join(dir, task.id + '.part'), bytes: 1000, totalBytes: 1000 };
            },
        };
        const processor = {
            async process(task) {
                return { filePath: path.join(dir, task.fileName), fileName: task.fileName, durationSec: 60, processed: true };
            },
        };
        const queue = new QueueManager({ store, config, logger: quietLogger(), downloader, processor });
        return { dir, config, store, downloader, processor, queue };
    }

    await test('LocalStateStore 合并本地记录（去重/裁剪/持久化）', () => {
        const dir = tmpDir('state-');
        const store = new LocalStateStore({ dataDir: dir, logger: quietLogger(), maxEntries: 2 });

        assert.strictEqual(store.mergeDownloaded({
            '100001': { title: 'A', fileName: 'A.mp4', at: '2026-01-01T00:00:00.000Z' },
        }), 1);
        assert.strictEqual(store.count(), 1);

        // 重复 id 不算新增，但字段会被更新
        assert.strictEqual(store.mergeDownloaded({
            '100001': { title: 'A2', fileName: 'A2.mp4', at: '2026-01-02T00:00:00.000Z' },
        }), 0);
        assert.strictEqual(store.list()[0].title, 'A2');
        assert.strictEqual(store.list()[0].source, 'browser');

        // 超出 maxEntries 时淘汰最旧
        store.mergeDownloaded({ '100002': { title: 'B', at: '2026-01-03T00:00:00.000Z' } });
        store.mergeDownloaded({ '100003': { title: 'C', at: '2026-01-04T00:00:00.000Z' } });
        assert.strictEqual(store.count(), 2);
        assert.deepStrictEqual(store.list().map((item) => item.videoId).sort(), ['100002', '100003']);

        // 空 id 被忽略
        assert.strictEqual(store.mergeDownloaded({ '': { title: 'x' } }), 0);

        store.flush();
        const reloaded = new LocalStateStore({ dataDir: dir, logger: quietLogger() });
        assert.strictEqual(reloaded.count(), 2, '应能从 state.json 恢复');
    });

    await test('成功流程写入 done + 文件名', async () => {
        const ctx = fakeQueue();
        const task = ctx.store.add({ id: 'a', title: 'A', url: 'http://x/a.mp4', fileName: 'A [1080p].mp4' });
        ctx.queue.start();
        ctx.queue.enqueue(task);
        await waitFor(() => ctx.store.get('a').status === 'done', '任务完成');
        assert.strictEqual(ctx.store.get('a').fileName, 'A [1080p].mp4');
        assert.strictEqual(ctx.store.get('a').processed, true);
        await ctx.queue.stop();
    });

    await test('首次失败后重试成功', async () => {
        const ctx = fakeQueue({
            retry: 1,
            downloader: async (task, downloader) => {
                if (downloader.calls[task.id] === 1) throw new Error('网络错误');
                return { tempPath: '/tmp/x.part', bytes: 10, totalBytes: 10 };
            },
        });
        const task = ctx.store.add({ id: 'b', title: 'B', url: 'http://x/b.mp4', fileName: 'B.mp4' });
        ctx.queue.start();
        ctx.queue.enqueue(task);
        await waitFor(() => ctx.store.get('b').status === 'done', '重试后完成');
        assert.strictEqual(ctx.store.get('b').attempts, 2);
        await ctx.queue.stop();
    });

    await test('重试次数用尽后标记失败', async () => {
        const ctx = fakeQueue({
            retry: 1,
            downloader: async () => { throw new Error('一直失败'); },
        });
        const task = ctx.store.add({ id: 'c', title: 'C', url: 'http://x/c.mp4' });
        ctx.queue.start();
        ctx.queue.enqueue(task);
        await waitFor(() => ctx.store.get('c').status === 'error', '任务失败');
        assert.ok(/一直失败/.test(ctx.store.get('c').error));
        await ctx.queue.stop();
    });

    await test('取消排队任务立即生效', async () => {
        const ctx = fakeQueue({ concurrency: 1 });
        const first = ctx.store.add({ id: 'd1', title: 'D1', url: 'http://x/1.mp4' });
        const second = ctx.store.add({ id: 'd2', title: 'D2', url: 'http://x/2.mp4' });
        ctx.queue.start();
        ctx.queue.enqueue(first);
        ctx.queue.enqueue(second);
        assert.strictEqual(ctx.queue.cancel('d2'), true);
        assert.strictEqual(ctx.store.get('d2').status, 'cancelled');
        await ctx.queue.stop();
    });

    await test('并发不超过配置值', async () => {
        const ctx = fakeQueue({
            concurrency: 2,
            downloader: async () => {
                ctx.running = (ctx.running || 0) + 1;
                ctx.peak = Math.max(ctx.peak || 0, ctx.running);
                await new Promise((r) => setTimeout(r, 40));
                ctx.running--;
                return { tempPath: '/tmp/x.part', bytes: 1, totalBytes: 1 };
            },
        });
        ctx.queue.start();
        for (let i = 0; i < 5; i++) {
            ctx.queue.enqueue(ctx.store.add({
                id: 'e' + i, title: 'E' + i, url: 'http://x/e' + i + '.mp4', fileName: 'e' + i + '.mp4',
            }));
        }
        await waitFor(() => ctx.store.list({ status: 'done' }).length === 5, '全部完成');
        assert.ok(ctx.peak <= 2, '峰值并发应 ≤ 2，实际 ' + ctx.peak);
        await ctx.queue.stop();
    });


    /* ---------------------------------------------------------------- */
    console.log('\n[7] HTTP API 端到端');

    async function waitTask(base, id, auth, timeoutMs) {
        const started = Date.now();
        while (Date.now() - started < (timeoutMs || 15000)) {
            const res = await fetch(base + '/api/tasks/' + id, { headers: auth }).then((r) => r.json());
            if (res.task && ['done', 'error', 'cancelled'].indexOf(res.task.status) !== -1) return res.task;
            await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('任务等待超时');
    }

    await test('推送 → 下载 → 保存 → 文件时间重置（端到端）', async () => {
        const dataDir = tmpDir('api-data-');
        const dlDir = tmpDir('api-dl-');
        const video = Buffer.alloc(200 * 1024, 7);

        const videoServer = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': video.length });
            res.end(video);
        });
        await new Promise((r) => videoServer.listen(0, '127.0.0.1', r));
        const videoPort = videoServer.address().port;

        process.env.HF_DATA_DIR = dataDir;
        process.env.HF_DOWNLOAD_DIR = dlDir;
        process.env.HF_API_KEY = 'test-key';
        process.env.HF_PORT = '0';
        process.env.HF_PROCESS = 'false';
        process.env.HF_CONCURRENCY = '2';
        process.env.HF_RETRY = '0';
        process.env.HF_USERSCRIPT_URL = 'https://example.invalid/custom.user.js';
        process.env.HF_USERSCRIPT_MIRROR_URL = 'https://example.invalid/custom-mirror.user.js';

        const { bootstrap } = require('../server/server');
        const svc = bootstrap();
        if (!svc.server.listening) await new Promise((r) => svc.server.once('listening', r));
        const port = svc.server.address().port;
        const base = 'http://127.0.0.1:' + port;
        const auth = { 'X-API-Key': 'test-key', 'Content-Type': 'application/json' };

        try {
            const home = await fetch(base + '/');
            assert.strictEqual(home.status, 200);
            const pageHtml = await home.text();
            assert.ok(/Hanime1 NAS 下载服务/.test(pageHtml), '管理页应可访问');
            assert.ok(/id="toggleDone"/.test(pageHtml), '管理页应有「隐藏已完成」按钮');
            assert.ok(/隐藏已完成/.test(pageHtml));

            const appJs = await fetch(base + '/app.js');
            assert.strictEqual(appJs.status, 200);
            const appText = await appJs.text();
            assert.ok(/管理页脚本/.test(appText), '前端脚本应可访问');
            assert.ok(/exclude/.test(appText) && /toggleDone/.test(appText), '前端应带「隐藏已完成」逻辑');
            assert.ok(/retryFailed/.test(appText) && /retry-failed/.test(appText), '前端应带「重试失败任务」逻辑');

            // ---- 管理页「安装油猴脚本」引导：按钮/弹窗 + 可配置 URL ----
            assert.ok(/id="installGuide"/.test(pageHtml), '管理页应有「安装油猴脚本」按钮');
            assert.ok(/id="installModal"/.test(pageHtml), '管理页应有安装引导弹窗');
            assert.ok(/id="installScriptGithub"/.test(pageHtml) && /id="installScriptMirror"/.test(pageHtml), '弹窗应有两条安装链接');
            assert.ok(/bindInstallModal/.test(appText) && /userscriptUrl/.test(appText), '前端应绑定安装引导与 userscriptUrl');
            assert.ok(!/\balert\(/.test(appText), '前端不应再用 alert 弹窗（改用 toast 通知栏）');
            assert.ok(/function notify\(/.test(appText) && /id="toasts"/.test(pageHtml), '应有 toast 通知栏');
            assert.ok(/id="browserHint"/.test(pageHtml) && /renderBrowserHint/.test(appText), '应有「需浏览器刷新直链」提示条');

            const cfgRes = await fetch(base + '/api/config', { headers: auth }).then((r) => r.json());
            assert.strictEqual(cfgRes.config.userscriptUrl, 'https://example.invalid/custom.user.js', 'HF_USERSCRIPT_URL 应生效');
            assert.strictEqual(cfgRes.config.userscriptMirrorUrl, 'https://example.invalid/custom-mirror.user.js');

            // ---- favicon 标签页图标 ----
            assert.ok(/rel="icon"/.test(pageHtml), 'index.html 应声明 favicon');
            const faviconSvg = await fetch(base + '/favicon.svg');
            assert.strictEqual(faviconSvg.status, 200);
            assert.ok(/image\/svg\+xml/.test(faviconSvg.headers.get('content-type') || ''), 'favicon.svg 应为 svg');
            assert.ok(/<svg/.test(await faviconSvg.text()), 'favicon.svg 内容不对');
            const faviconIco = await fetch(base + '/favicon.ico');
            assert.strictEqual(faviconIco.status, 200);
            assert.ok(/image\/(x-icon|vnd\.microsoft\.icon)/.test(faviconIco.headers.get('content-type') || ''));
            assert.ok((await faviconIco.arrayBuffer()).byteLength > 0, 'favicon.ico 不应为空');

            const health = await fetch(base + '/api/health').then((r) => r.json());
            assert.strictEqual(health.ok, true);
            assert.ok(health.version);

            const unauthorized = await fetch(base + '/api/tasks');
            assert.strictEqual(unauthorized.status, 401);

            const title = '[lmsk] Claret&Promeia01 1440p';
            const fileName = title + '.mp4';
            const created = await fetch(base + '/api/tasks', {
                method: 'POST',
                headers: auth,
                body: JSON.stringify({
                    videoId: '409499',
                    title: title,
                    fileName: fileName,
                    quality: 2160,
                    url: 'http://127.0.0.1:' + videoPort + '/v.mp4',
                }),
            }).then((r) => r.json());
            assert.strictEqual(created.created.length, 1, JSON.stringify(created));

            const id = created.created[0];
            const task = await waitTask(base, id, auth);
            assert.strictEqual(task.status, 'done', task.error);
            assert.strictEqual(task.fileName, fileName);

            const saved = path.join(dlDir, fileName);
            assert.ok(fs.existsSync(saved), '文件应保存到下载目录：' + saved);
            assert.strictEqual(fs.statSync(saved).size, video.length);
            const diff = Math.abs(fs.statSync(saved).mtimeMs - Date.now());
            assert.ok(diff < 10000, '文件时间应重置为当前时间，差 ' + diff + 'ms');

            // 重复推送同一 URL 会被跳过
            const duplicate = await fetch(base + '/api/tasks', {
                method: 'POST',
                headers: auth,
                body: JSON.stringify({ title: title, url: 'http://127.0.0.1:' + videoPort + '/v.mp4' }),
            }).then((r) => r.json());
            assert.strictEqual(duplicate.created.length, 0);
            assert.strictEqual(duplicate.skipped.length, 1);

            // 配置读写
            const updated = await fetch(base + '/api/config', {
                method: 'PUT', headers: auth, body: JSON.stringify({ concurrency: '4' }),
            }).then((r) => r.json());
            assert.strictEqual(updated.config.concurrency, 4);

            // ---- 同步接口：服务端已完成任务（供油猴脚本回填「已下载」） ----
            const sync = await fetch(base + '/api/sync', { headers: auth }).then((r) => r.json());
            assert.strictEqual(sync.ok, true);
            const remote = sync.downloaded.find((item) => item.videoId === '409499');
            assert.ok(remote, '同步应包含已完成任务：' + JSON.stringify(sync.downloaded));
            assert.strictEqual(remote.source, 'nas');
            assert.strictEqual(remote.fileName, fileName);
            assert.ok(Array.isArray(sync.downloading), '应返回下载中列表');

            // ---- 双向同步：浏览器上传本地记录后也可在 /api/sync 中取回 ----
            const uploaded = await fetch(base + '/api/state', {
                method: 'PUT',
                headers: auth,
                body: JSON.stringify({
                    downloaded: {
                        '123456': { title: '本地下载测试', fileName: '本地下载测试.mp4', at: '2026-01-02T03:04:05.000Z' },
                    },
                }),
            }).then((r) => r.json());
            assert.strictEqual(uploaded.ok, true);
            assert.strictEqual(uploaded.added, 1);

            const merged = await fetch(base + '/api/sync', { headers: auth }).then((r) => r.json());
            const local = merged.downloaded.find((item) => item.videoId === '123456');
            assert.ok(local, '同步应包含浏览器上传的本地记录');
            assert.strictEqual(local.source, 'browser');
            assert.strictEqual(local.title, '本地下载测试');

            // 幂等：重复上传同一条只更新不新增
            const again = await fetch(base + '/api/state', {
                method: 'PUT',
                headers: auth,
                body: JSON.stringify({ downloaded: { '123456': { title: '本地下载测试' } } }),
            }).then((r) => r.json());
            assert.strictEqual(again.added, 0);
            assert.strictEqual(again.total, 1);

            // 鉴权：同步接口同样需要 API Key
            assert.strictEqual((await fetch(base + '/api/sync')).status, 401);
            assert.strictEqual((await fetch(base + '/api/state', {
                method: 'PUT', body: JSON.stringify({ downloaded: {} }),
            })).status, 401);

            // ---- 任务列表：exclude=done 隐藏已完成 + hidden 计数 ----
            const allList = await fetch(base + '/api/tasks', { headers: auth }).then((r) => r.json());
            assert.strictEqual(allList.hidden, 0, '不带 exclude 时 hidden 应为 0');
            assert.ok(allList.tasks.some((t) => t.status === 'done'), '默认应返回已完成任务');

            const noDone = await fetch(base + '/api/tasks?exclude=done&limit=500', { headers: auth }).then((r) => r.json());
            assert.strictEqual(noDone.tasks.some((t) => t.status === 'done'), false, 'exclude=done 不应返回已完成任务');
            assert.ok(noDone.hidden >= 1, 'hidden 应统计被隐藏的已完成数：' + noDone.hidden);
            assert.strictEqual(noDone.stats.done, allList.stats.done, 'stats 仍应为全量统计');
            assert.strictEqual(noDone.limit, 500, 'limit 参数应生效');

            const badExclude = await fetch(base + '/api/tasks?exclude=notastatus', { headers: auth }).then((r) => r.json());
            assert.strictEqual(badExclude.hidden, 0, '非法 exclude 值应被忽略');
            assert.ok(badExclude.tasks.some((t) => t.status === 'done'), '非法 exclude 不应过滤任何任务');

            // 删除任务记录
            await fetch(base + '/api/tasks/' + id + '?remove=1', { method: 'DELETE', headers: auth });
            const gone = await fetch(base + '/api/tasks/' + id, { headers: auth });
            assert.strictEqual(gone.status, 404);
        } finally {
            await svc.queue.stop();
            await new Promise((r) => svc.server.close(r));
            await new Promise((r) => videoServer.close(r));
            [
                'HF_DATA_DIR', 'HF_DOWNLOAD_DIR', 'HF_API_KEY', 'HF_PORT',
                'HF_PROCESS', 'HF_CONCURRENCY', 'HF_RETRY',
                'HF_USERSCRIPT_URL', 'HF_USERSCRIPT_MIRROR_URL',
            ].forEach((key) => { delete process.env[key]; });
        }
    });

    await test('过期直链 410：retry / renew / retry-failed 自动重新解析并下载成功（端到端）', async () => {
        const dataDir = tmpDir('retry-data-');
        const dlDir = tmpDir('retry-dl-');
        const video = Buffer.alloc(64 * 1024, 5);

        // 假「下载 CDN」：/gone.mp4 模拟已过期（410），其它路径可下载
        const cdn = http.createServer((req, res) => {
            if (/\/gone\.mp4/.test(req.url)) {
                res.writeHead(410, { 'Content-Type': 'text/plain' });
                res.end('Gone');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': video.length });
            res.end(video);
        });
        await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
        const cdnBase = 'http://127.0.0.1:' + cdn.address().port;

        // 假 hanime1 站点（供 resolver 抓取）
        const site = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            const vid = u.searchParams.get('v');
            if (u.pathname === '/download' && vid === '777001') {
                res.end('<a data-url="' + cdnBase + '/777001-2160p.mp4?secure=e==,1000000000">过期</a>' +
                    '<a data-url="' + cdnBase + '/777001-1080p.mp4?secure=a==,4102444800">1080</a>');
            } else if (u.pathname === '/download' && vid === '777002') {
                res.end('<a data-url="' + cdnBase + '/777002-720p.mp4?secure=b==,4102444800">720</a>');
            } else {
                res.statusCode = 404;
                res.end('nope');
            }
        });
        await new Promise((r) => site.listen(0, '127.0.0.1', r));
        const siteBase = 'http://127.0.0.1:' + site.address().port;

        process.env.HF_DATA_DIR = dataDir;
        process.env.HF_DOWNLOAD_DIR = dlDir;
        process.env.HF_API_KEY = 'retry-key';
        process.env.HF_PORT = '0';
        process.env.HF_PROCESS = 'false';
        process.env.HF_CONCURRENCY = '1';
        process.env.HF_RETRY = '0';
        process.env.HF_RESOLVER = 'true';
        process.env.HF_RESOLVE_BASE = siteBase;

        const { bootstrap } = require('../server/server');
        const svc = bootstrap();
        if (!svc.server.listening) await new Promise((r) => svc.server.once('listening', r));
        const base = 'http://127.0.0.1:' + svc.server.address().port;
        const auth = { 'X-API-Key': 'retry-key', 'Content-Type': 'application/json' };

        try {
            // 1) 模拟历史任务：直链已过期 → 下载 410 → error
            const created = await fetch(base + '/api/tasks', {
                method: 'POST',
                headers: auth,
                body: JSON.stringify({
                    videoId: '777001', title: '过期任务', quality: 1080,
                    url: cdnBase + '/gone.mp4', fileName: '过期任务 [1080p].mp4',
                }),
            }).then((r) => r.json());
            const taskId = created.created[0];
            let task = await waitTask(base, taskId, auth);
            assert.strictEqual(task.status, 'error');
            assert.ok(/HTTP 410/.test(task.error), '应因 410 失败：' + task.error);

            // 2) /api/sync 带上失败任务（油猴据此自动修复）
            const sync = await fetch(base + '/api/sync', { headers: auth }).then((r) => r.json());
            const failedItem = sync.failed.find((f) => f.id === taskId);
            assert.ok(failedItem, 'sync.failed 应包含失败任务');
            assert.strictEqual(failedItem.videoId, '777001');
            assert.ok(/HTTP 410/.test(failedItem.error));

            // 3) 单任务 retry：自动重新解析（跳过过期 2160p，取 1080p）→ 下载成功
            const retried = await fetch(base + '/api/tasks/' + taskId + '/retry', {
                method: 'POST', headers: auth,
            }).then((r) => r.json());
            assert.strictEqual(retried.ok, true);
            assert.strictEqual(retried.refreshed, true, '应重新解析到新直链');
            task = await waitTask(base, taskId, auth);
            assert.strictEqual(task.status, 'done', '重试后应下载成功：' + task.error);
            assert.ok(/777001-1080p\.mp4/.test(task.url), '应改用重新解析出的直链：' + task.url);
            assert.strictEqual(task.resolvedFrom, 'download-page');
            assert.ok(fs.existsSync(path.join(dlDir, '过期任务 [1080p].mp4')), '文件应落盘');

            // 4) 批量重试：POST /api/tasks/retry-failed
            const created2 = await fetch(base + '/api/tasks', {
                method: 'POST',
                headers: auth,
                body: JSON.stringify({ videoId: '777002', title: '批量过期', quality: 720, url: cdnBase + '/gone.mp4' }),
            }).then((r) => r.json());
            const taskId2 = created2.created[0];
            assert.strictEqual((await waitTask(base, taskId2, auth)).status, 'error');

            const bulk = await fetch(base + '/api/tasks/retry-failed', { method: 'POST', headers: auth }).then((r) => r.json());
            assert.strictEqual(bulk.ok, true);
            assert.strictEqual(bulk.total, 1);
            assert.strictEqual(bulk.queued, 1);
            assert.strictEqual(bulk.refreshed, 1);
            const done2 = await waitTask(base, taskId2, auth);
            assert.strictEqual(done2.status, 'done', '批量重试应成功：' + done2.error);
            assert.ok(/777002-720p\.mp4/.test(done2.url));

            // 5) renew：浏览器回填新直链（油猴自动修复链路）
            const created3 = await fetch(base + '/api/tasks', {
                method: 'POST',
                headers: auth,
                body: JSON.stringify({ videoId: '777003', title: '浏览器回填', quality: 2160, url: cdnBase + '/gone.mp4' }),
            }).then((r) => r.json());
            const taskId3 = created3.created[0];
            assert.strictEqual((await waitTask(base, taskId3, auth)).status, 'error');

            const badRenew = await fetch(base + '/api/tasks/' + taskId3 + '/renew', {
                method: 'POST', headers: auth, body: JSON.stringify({ url: 'ftp://bad/x.mp4' }),
            });
            assert.strictEqual(badRenew.status, 400, '非法直链应 400');
            assert.strictEqual((await fetch(base + '/api/tasks/notfound/renew', {
                method: 'POST', headers: auth, body: JSON.stringify({ url: cdnBase + '/x.mp4' }),
            })).status, 404);

            const renewed = await fetch(base + '/api/tasks/' + taskId3 + '/renew', {
                method: 'POST',
                headers: auth,
                body: JSON.stringify({
                    url: cdnBase + '/777003-720p.mp4?secure=a==,4102444800',
                    quality: 720,
                    fileName: '浏览器回填 [720p].mp4',
                }),
            }).then((r) => r.json());
            assert.strictEqual(renewed.ok, true);
            const done3 = await waitTask(base, taskId3, auth);
            assert.strictEqual(done3.status, 'done', 'renew 后应下载成功：' + done3.error);
            assert.strictEqual(done3.resolvedFrom, 'userscript');
            assert.strictEqual(done3.fileName, '浏览器回填 [720p].mp4');

            // 列表按钮调用的批量接口：此时已无失败任务
            const none = await fetch(base + '/api/tasks/retry-failed', { method: 'POST', headers: auth }).then((r) => r.json());
            assert.strictEqual(none.total, 0);
            assert.strictEqual(none.queued, 0);
        } finally {
            await svc.queue.stop();
            await new Promise((r) => svc.server.close(r));
            await new Promise((r) => cdn.close(r));
            await new Promise((r) => site.close(r));
            [
                'HF_DATA_DIR', 'HF_DOWNLOAD_DIR', 'HF_API_KEY', 'HF_PORT',
                'HF_PROCESS', 'HF_CONCURRENCY', 'HF_RETRY', 'HF_RESOLVER', 'HF_RESOLVE_BASE',
            ].forEach((key) => { delete process.env[key]; });
        }
    });

    await test('站点 403 拦截：retry/retry-failed 不再用旧链白试，标记 needsBrowserResolve + 冷却 + renew 修复', async () => {
        const dataDir = tmpDir('block-data-');
        const dlDir = tmpDir('block-dl-');
        const video = Buffer.alloc(32 * 1024, 9);

        const cdn = http.createServer((req, res) => {
            if (/\/gone\.mp4/.test(req.url)) {
                res.writeHead(410, { 'Content-Type': 'text/plain' });
                res.end('Gone');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': video.length });
            res.end(video);
        });
        await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
        const cdnBase = 'http://127.0.0.1:' + cdn.address().port;

        let siteHits = 0;
        const site = http.createServer((req, res) => {
            siteHits++;
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            res.end('Forbidden');
        });
        await new Promise((r) => site.listen(0, '127.0.0.1', r));
        const siteBase = 'http://127.0.0.1:' + site.address().port;

        process.env.HF_DATA_DIR = dataDir;
        process.env.HF_DOWNLOAD_DIR = dlDir;
        process.env.HF_API_KEY = 'block-key';
        process.env.HF_PORT = '0';
        process.env.HF_PROCESS = 'false';
        process.env.HF_CONCURRENCY = '1';
        process.env.HF_RETRY = '0';
        process.env.HF_RESOLVER = 'true';
        process.env.HF_RESOLVE_BASE = siteBase;
        delete process.env.HF_USERSCRIPT_URL;
        delete process.env.HF_USERSCRIPT_MIRROR_URL;

        const { bootstrap } = require('../server/server');
        const svc = bootstrap();
        if (!svc.server.listening) await new Promise((r) => svc.server.once('listening', r));
        const base = 'http://127.0.0.1:' + svc.server.address().port;
        const auth = { 'X-API-Key': 'block-key', 'Content-Type': 'application/json' };

        try {
            // 1) 过期任务 → 下载 410 → error
            const created = await fetch(base + '/api/tasks', {
                method: 'POST', headers: auth,
                body: JSON.stringify({ videoId: '888001', title: '被拦任务', quality: 1080, url: cdnBase + '/gone.mp4' }),
            }).then((r) => r.json());
            const id = created.created[0];
            assert.strictEqual((await waitTask(base, id, auth)).status, 'error');

            // 2) 单任务 retry：resolver 两页 403 → blocked + needsBrowserResolve，且不入队
            const r1 = await fetch(base + '/api/tasks/' + id + '/retry', { method: 'POST', headers: auth }).then((r) => r.json());
            assert.strictEqual(r1.ok, false, '被拦时不应入队');
            assert.strictEqual(r1.blocked, true);
            assert.strictEqual(r1.needsBrowserResolve, true);
            assert.ok(/403/.test(r1.error || ''), '应给出浏览器刷新提示：' + r1.error);
            const afterRetry = await fetch(base + '/api/tasks/' + id, { headers: auth }).then((r) => r.json());
            assert.strictEqual(afterRetry.task.status, 'error', '任务应保持失败等待浏览器刷新');
            assert.strictEqual(afterRetry.task.needsBrowserResolve, true, '任务应标记 needsBrowserResolve');
            assert.ok(siteHits >= 2, '首次解析应访问两页（403）：' + siteHits);

            // 3) 冷却：紧接着再次 retry / retry-failed 不再请求站点
            const hitsBefore = siteHits;
            const r2 = await fetch(base + '/api/tasks/' + id + '/retry', { method: 'POST', headers: auth }).then((r) => r.json());
            assert.strictEqual(r2.blocked, true);
            const bulk = await fetch(base + '/api/tasks/retry-failed', { method: 'POST', headers: auth }).then((r) => r.json());
            assert.strictEqual(bulk.total, 1);
            assert.strictEqual(bulk.blocked, 1, '批量应统计被拦数');
            assert.strictEqual(bulk.queued, 0, '被拦且过期的任务不应入队');
            assert.strictEqual(siteHits, hitsBefore, '冷却期内不应再请求站点：' + siteHits + ' vs ' + hitsBefore);

            // 4) /api/sync 的 failed 带 needsBrowserResolve（油猴据此在浏览器内重新解析）
            const sync = await fetch(base + '/api/sync', { headers: auth }).then((r) => r.json());
            const item = sync.failed.find((f) => f.id === id);
            assert.ok(item && item.needsBrowserResolve === true, 'sync.failed 应带 needsBrowserResolve');
            assert.ok(/403/.test(item.resolveError || ''), '应带 resolveError 便于排查');

            // 5) 油猴回填 renew 后清理标记并成功下载
            const renewed = await fetch(base + '/api/tasks/' + id + '/renew', {
                method: 'POST', headers: auth,
                body: JSON.stringify({ url: cdnBase + '/888001-1080p.mp4?secure=a==,4102444800', quality: 1080 }),
            }).then((r) => r.json());
            assert.strictEqual(renewed.ok, true);
            const done = await waitTask(base, id, auth);
            assert.strictEqual(done.status, 'done', 'renew 后应成功：' + done.error);
            assert.strictEqual(done.resolvedFrom, 'userscript');
            assert.strictEqual(done.needsBrowserResolve, false);
        } finally {
            await svc.queue.stop();
            await new Promise((r) => svc.server.close(r));
            await new Promise((r) => cdn.close(r));
            await new Promise((r) => site.close(r));
            [
                'HF_DATA_DIR', 'HF_DOWNLOAD_DIR', 'HF_API_KEY', 'HF_PORT',
                'HF_PROCESS', 'HF_CONCURRENCY', 'HF_RETRY', 'HF_RESOLVER', 'HF_RESOLVE_BASE',
            ].forEach((key) => { delete process.env[key]; });
        }
    });

    /* ---------------------------------------------------------------- */
    console.log('\n===== ' + passed + ' passed, ' + failures.length + ' failed =====');
    if (failures.length) {
        failures.forEach((f) => console.error('FAIL: ' + f));
        process.exit(1);
    }
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});

