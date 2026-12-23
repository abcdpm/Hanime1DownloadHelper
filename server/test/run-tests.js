'use strict';
/**
 * 服务端回归测试：node server/test/run-tests.js
 * 覆盖：配置/超时策略、工具函数、API Key、任务存储、视频处理参数、队列重试与取消、HTTP API 端到端
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const SRC = path.join(__dirname, '..', 'src');
const { Config, DEFAULTS, computeTimeoutMs } = require(path.join(SRC, 'config'));
const { Logger } = require(path.join(SRC, 'logger'));
const { KeyStore, safeEqual } = require(path.join(SRC, 'keys'));
const { TaskStore } = require(path.join(SRC, 'store'));
const { Processor, uniquePath } = require(path.join(SRC, 'processor'));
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

        const { bootstrap } = require('../server');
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

