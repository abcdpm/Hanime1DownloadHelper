'use strict';
/**
 * 管理页 UI 集成测试（jsdom）
 * 覆盖：toast 通知栏（不用 alert/confirm）、重试失败任务反馈、需浏览器刷新提示条、
 *       「安装油猴脚本」引导弹窗（可配置 URL / 服务地址 / API Key / 复制 / 关闭）
 * 用法：node tests/admin.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let JSDOM;
try {
    JSDOM = require('jsdom').JSDOM;
} catch (err) {
    console.log('\n[跳过] 未安装 jsdom，执行 `npm i` 后重跑：node tests/admin.test.js\n');
    process.exit(0);
}

const ROOT = path.resolve(__dirname, '..', 'server', 'public');
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms || 40));

function openAdmin(options) {
    const opts = options || {};
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
        .replace('<script src="app.js"></script>', '');
    const dom = new JSDOM(html, { url: 'http://nas.local:10093/', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    w.alert = () => { throw new Error('不应使用 alert 弹窗'); };
    w.confirm = () => { throw new Error('不应使用 confirm 二次确认'); };
    if (opts.apiKey) w.localStorage.setItem('hanime1-nas:key', opts.apiKey);

    const calls = [];
    let tasks = (opts.tasks || []).slice();
    const json = (obj) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(obj) });

    w.fetch = (url, init) => {
        const u = String(url);
        const method = (init && init.method) || 'GET';
        calls.push({ url: u, method });
        if (u.startsWith('/api/health')) {
            return json({ version: '1.3.0', stats: { total: tasks.length, done: 0, error: 0 }, concurrency: 2 });
        }
        if (u.startsWith('/api/tasks/retry-failed')) {
            return json(opts.retryFailedResponse || { ok: true, total: 0, processed: 0, queued: 0, refreshed: 0, blocked: 0, skipped: [] });
        }
        if (u.startsWith('/api/tasks')) {
            let list = tasks.slice();
            const status = /status=(\w+)/.exec(u);
            if (status) list = list.filter((t) => t.status === status[1]);
            if (u.includes('exclude=done')) list = list.filter((t) => t.status !== 'done');
            return json({ tasks: list, stats: { total: tasks.length, done: 0, error: 0 }, hidden: 0, limit: 500 });
        }
        if (u.startsWith('/api/config')) {
            return json({
                config: Object.assign({
                    userscriptUrl: 'https://example.invalid/custom.user.js',
                    userscriptMirrorUrl: 'https://example.invalid/mirror.user.js',
                    concurrency: 2, retry: 2, minTimeoutMs: 600000, timeoutPerMbMs: 1500, stallTimeoutMs: 90000,
                    trimStartSec: 0, trimEndSec: 0, process: true,
                }, opts.config || {}),
            });
        }
        if (u.startsWith('/api/logs')) return json({ logs: [] });
        return json({ ok: true });
    };

    w.eval(fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8'));
    w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
    return { dom, w, calls, setTasks(next) { tasks = next.slice(); } };
}

let passed = 0;
const failures = [];
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (err) {
        failures.push(name + ' -> ' + err.message);
        console.error('  \u2717 ' + name);
        console.error('    ' + (err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n    ') : err));
    }
}

(async () => {
    await test('「重试失败任务」点击后走 toast 通知栏（无 alert/确认）并展示 blocked 结果', async () => {
        const { dom, w, calls } = openAdmin({
            tasks: [{ id: 't1', status: 'error', title: '过期任务', error: 'HTTP 410', needsBrowserResolve: true }],
            retryFailedResponse: { ok: true, total: 1, processed: 1, queued: 0, refreshed: 0, blocked: 1, skipped: ['t1'] },
        });
        await tick();
        const btn = w.document.getElementById('retryFailed');
        btn.click();
        await tick(80);
        assert.ok(calls.some((c) => c.method === 'POST' && c.url.startsWith('/api/tasks/retry-failed')), '应调用批量重试接口');
        const toasts = Array.from(w.document.querySelectorAll('#toasts .toast'));
        assert.ok(toasts.length >= 1, '应出现 toast 通知');
        const text = toasts.map((t) => t.textContent).join(' | ');
        assert.ok(/1 个被站点 403 拦截/.test(text), 'toast 应提示被 403 拦截需浏览器刷新：' + text);
        assert.notStrictEqual(btn.disabled, true, '完成后按钮应恢复可用');
        assert.strictEqual(btn.textContent, '重试失败任务');
        dom.window.close();
    });

    await test('存在 needsBrowserResolve 失败任务时显示提示条，普通失败不显示', async () => {
        const { dom, w, setTasks } = openAdmin({
            tasks: [{ id: 't1', status: 'error', title: 'A', error: 'HTTP 410', needsBrowserResolve: true, resolveError: '403' }],
        });
        await tick();
        const hint = w.document.getElementById('browserHint');
        assert.ok(!hint.classList.contains('hidden'), '应展示提示条');
        assert.ok(/1 个失败任务/.test(hint.textContent) && /hanime1\.me/.test(hint.textContent), '提示条文案不对：' + hint.textContent);
        assert.ok(/5\.4\.0/.test(hint.textContent), '应提示油猴版本');

        setTasks([{ id: 't2', status: 'error', title: 'B', error: 'HTTP 500' }]);
        w.document.getElementById('filter').dispatchEvent(new w.Event('change'));
        await tick(80);
        assert.ok(hint.classList.contains('hidden'), '无需要浏览器刷新任务时提示条应隐藏');
        dom.window.close();
    });

    await test('「安装油猴脚本」弹窗：链接来自配置、显示服务地址与 API Key、可关闭', async () => {
        const { dom, w } = openAdmin({ apiKey: 'k-123' });
        await tick();
        const modal = w.document.getElementById('installModal');
        assert.ok(modal.classList.contains('hidden'), '初始应隐藏');
        w.document.getElementById('installGuide').click();
        assert.ok(!modal.classList.contains('hidden'), '点击后应打开弹窗');
        assert.strictEqual(w.document.getElementById('installScriptGithub').getAttribute('href'), 'https://example.invalid/custom.user.js');
        assert.strictEqual(w.document.getElementById('installScriptMirror').getAttribute('href'), 'https://example.invalid/mirror.user.js');
        assert.strictEqual(w.document.getElementById('installEndpoint').textContent, 'http://nas.local:10093');
        assert.strictEqual(w.document.getElementById('installKey').textContent, 'k-123');
        w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape' }));
        assert.ok(modal.classList.contains('hidden'), 'Esc 应关闭弹窗');
        w.document.getElementById('installGuide').click();
        assert.ok(!modal.classList.contains('hidden'));
        modal.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
        assert.ok(modal.classList.contains('hidden'), '点击遮罩应关闭弹窗');
        dom.window.close();
    });

    await test('安装弹窗复制按钮与「未填 Key」提示走 toast', async () => {
        const { dom, w } = openAdmin({});
        await tick();
        const prompts = [];
        w.prompt = (msg, val) => { prompts.push(val); return val; };
        w.document.getElementById('installGuide').click();
        assert.ok(/未填写/.test(w.document.getElementById('installKey').textContent), '未填 Key 应提示去页头填');
        w.document.getElementById('installCopyKey').click();
        let text = Array.from(w.document.querySelectorAll('#toasts .toast')).map((t) => t.textContent).join('|');
        assert.ok(/还没有填 API Key/.test(text), '未填 Key 时应有 warn toast：' + text);
        w.document.getElementById('installCopyEndpoint').click();
        assert.ok(prompts.includes('http://nas.local:10093'), '复制地址应回退 prompt（jsdom 无 clipboard）');
        dom.window.close();
    });

    console.log('\n===== ' + passed + ' passed, ' + failures.length + ' failed =====');
    if (failures.length) {
        failures.forEach((f) => console.error('FAIL: ' + f));
        process.exit(1);
    }
})();
