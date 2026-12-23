/* Hanime1 NAS 下载服务 · 管理页脚本 */
'use strict';

const KEY_STORE = 'hanime1-nas:key';
const HIDE_DONE_KEY = 'hanime1-nas:hideDone';
const USERSCRIPT_FALLBACK = 'https://github.com/abcdpm/Hanime1DownloadHelper/raw/refs/heads/main/hanime1-download-helper.user.js';
const USERSCRIPT_MIRROR_FALLBACK = 'https://cdn.jsdelivr.net/gh/abcdpm/Hanime1DownloadHelper@main/hanime1-download-helper.user.js';
const state = {
    tasks: [], filter: '', hideDone: localStorage.getItem(HIDE_DONE_KEY) === '1', hidden: 0,
    userscriptUrl: USERSCRIPT_FALLBACK, userscriptMirrorUrl: USERSCRIPT_MIRROR_FALLBACK,
};

function $(id) { return document.getElementById(id); }
function apiKey() { return localStorage.getItem(KEY_STORE) || ''; }

/** 右上角通知栏（toast）：自动消失，点击可关闭；不打断操作、无确认弹窗 */
function notify(message, type, ms) {
    let box = $('toasts');
    if (!box) {
        box = document.createElement('div');
        box.id = 'toasts';
        box.className = 'toasts';
        document.body.appendChild(box);
    }
    const item = document.createElement('div');
    item.className = 'toast';
    item.setAttribute('data-type', type || 'info');
    item.textContent = String(message == null ? '' : message);
    item.title = '点击关闭';
    item.onclick = () => item.remove();
    box.appendChild(item);
    while (box.children.length > 5) box.firstChild.remove();
    setTimeout(() => item.remove(), ms || 4500);
    return item;
}

/** 复制文本：优先 Clipboard API，不可用（或非安全上下文）时退回 prompt */
function copyText(text, okMsg) {
    const value = String(text == null ? '' : text);
    if (!value) return;
    const done = () => notify(okMsg || '已复制', 'success', 2500);
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(done, () => {
            window.prompt('请手动复制：', value);
        });
    } else {
        window.prompt('请手动复制：', value);
    }
}

async function api(path, options) {
    const opts = options || {};
    const headers = Object.assign({ 'X-API-Key': apiKey() }, opts.headers || {});
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
}

function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = v / 1024;
    let i = 0;
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
    return value.toFixed(value >= 100 ? 0 : 1) + ' ' + units[i];
}

const STATUS_TEXT = {
    queued: '排队', downloading: '下载中', processing: '处理中',
    done: '完成', error: '失败', cancelled: '已取消',
};

function el(tag, attrs, children) {
    const node = document.createElement(tag);
    Object.keys(attrs || {}).forEach((k) => {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach((child) => node.appendChild(child));
    return node;
}

function renderTasks() {
    const tbody = $('tasks');
    tbody.textContent = '';
    const list = state.tasks;
    if (!list.length) {
        const empty = state.hideDone && state.hidden
            ? '没有符合条件的任务（已隐藏 ' + state.hidden + ' 个已完成）'
            : '暂无任务';
        tbody.appendChild(el('tr', {}, [el('td', { colspan: '5', class: 'muted', text: empty })]));
        return;
    }
    list.forEach((task) => {
        const errText = task.error
            ? (task.error + (task.needsBrowserResolve ? '（待浏览器刷新直链）' : ''))
            : '';
        const titleCell = el('td', { class: 'title' }, [
            el('div', { text: task.title || task.videoId || task.id }),
            el('div', { class: 'muted', text: task.fileName || '' }),
            errText ? el('div', { class: 'muted', text: errText }) : null,
        ].filter(Boolean));

        const status = el('span', { class: 'status ' + task.status, text: STATUS_TEXT[task.status] || task.status });
        const percent = task.status === 'done' ? 100 : (task.percent || 0);
        const fill = document.createElement('i');
        fill.style.width = percent + '%';
        const progressCell = el('td', {}, [el('div', { class: 'bar' }, [fill]), el('div', { class: 'muted', text: percent + '%' })]);

        const size = task.totalBytes ? fmtBytes(task.totalBytes) : (task.bytes ? fmtBytes(task.bytes) : '-');
        const actions = el('td');
        if (['queued', 'downloading', 'processing'].indexOf(task.status) !== -1) {
            const btn = el('button', { text: '取消', class: 'danger' });
            btn.onclick = () => act('/api/tasks/' + task.id, 'DELETE');
            actions.appendChild(btn);
        } else {
            const retry = el('button', { text: '重试' });
            retry.onclick = () => retryTask(task, retry);
            const remove = el('button', { text: '删除', class: 'danger', style: 'margin-left:6px' });
            remove.onclick = () => act('/api/tasks/' + task.id + '?remove=1', 'DELETE');
            actions.appendChild(retry);
            actions.appendChild(remove);
        }

        tbody.appendChild(el('tr', {}, [
            titleCell,
            el('td', {}, [status]),
            progressCell,
            el('td', { class: 'muted', text: size }),
            actions,
        ]));
    });
}

/** 单任务重试：toast 反馈结果（无需确认） */
async function retryTask(task, btn) {
    if (btn) btn.disabled = true;
    try {
        const res = await api('/api/tasks/' + encodeURIComponent(task.id) + '/retry', { method: 'POST' });
        if (res.ok) {
            notify((res.refreshed ? '已重新解析新直链并重新下载：' : '已重试：') + (task.title || task.videoId || task.id), 'success');
        } else if (res.blocked || res.needsBrowserResolve) {
            notify(res.error || '直链已过期，且服务端被站点 403 拦截：请打开 hanime1.me 页面由油猴自动刷新', 'warn', 7000);
        } else {
            notify(res.error || '重试未生效', 'error');
        }
    } catch (err) {
        notify(err.message, 'error');
    } finally {
        if (btn) btn.disabled = false;
        await refresh();
    }
}

async function act(path, method) {
    try {
        await api(path, { method });
        await refresh();
    } catch (err) {
        notify(err.message, 'error');
    }
}

const FIELDS = [
    ['concurrency', '同时下载数'],
    ['retry', '失败重试次数'],
    ['minTimeoutMs', '超时下限(ms)'],
    ['timeoutPerMbMs', '每 MB 追加(ms)'],
    ['stallTimeoutMs', '卡死判定(ms)'],
    ['trimStartSec', '片头裁剪(秒)'],
    ['trimEndSec', '片尾裁剪(秒)'],
    ['process', 'ffmpeg 处理'],
];

function renderConfig(cfg) {
    const box = $('configFields');
    if (!box) return;
    box.textContent = '';
    FIELDS.forEach(([key, label]) => {
        if (key === 'process') {
            const select = document.createElement('select');
            select.innerHTML = '<option value="true">开启</option><option value="false">关闭</option>';
            select.value = String(cfg[key] !== false);
            select.dataset.key = key;
            box.appendChild(el('label', { class: 'field' }, [document.createTextNode(label), select]));
            return;
        }
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.value = cfg[key];
        input.dataset.key = key;
        box.appendChild(el('label', { class: 'field' }, [document.createTextNode(label), input]));
    });
}

async function saveConfig() {
    const patch = {};
    document.querySelectorAll('#configFields [data-key]').forEach((input) => {
        patch[input.dataset.key] = input.value;
    });
    try {
        await api('/api/config', { method: 'PUT', body: JSON.stringify(patch) });
        notify('配置已保存', 'success');
        await refresh();
    } catch (err) {
        notify(err.message, 'error');
    }
}

/** 有「被 403 拦住的过期直链」任务时展示提示条（不需要二次确认） */
function renderBrowserHint() {
    const box = $('browserHint');
    if (!box) return;
    const count = state.tasks.filter((t) => t && t.status === 'error' && t.needsBrowserResolve).length;
    if (!count) {
        box.classList.add('hidden');
        box.textContent = '';
        return;
    }
    box.classList.remove('hidden');
    box.textContent = '⚠ ' + count + ' 个失败任务的直链已过期，且 NAS 直连被站点 403 拦截：'
        + '请确认油猴脚本 ≥ 5.4.0 且已开启「自动同步记录」，打开 hanime1.me 任意页面，约 20 秒内自动回填新直链并重新下载'
        + '（也可在播放页重新点击「推送到下载服务」）。';
}

function renderInstallConfig(cfg) {
    const next = cfg || {};
    if (next.userscriptUrl) state.userscriptUrl = String(next.userscriptUrl);
    if (next.userscriptMirrorUrl) state.userscriptMirrorUrl = String(next.userscriptMirrorUrl);
    const github = $('installScriptGithub');
    const mirror = $('installScriptMirror');
    if (github) github.href = state.userscriptUrl;
    if (mirror) mirror.href = state.userscriptMirrorUrl;
}

function openInstall() {
    const modal = $('installModal');
    if (!modal) return;
    renderInstallConfig(null);
    const endpoint = $('installEndpoint');
    if (endpoint) endpoint.textContent = location.origin;
    const keyEl = $('installKey');
    if (keyEl) keyEl.textContent = apiKey() || '（未填写：保存页头 API Key 后自动显示，或见 data/api-key.txt）';
    modal.classList.remove('hidden');
    const close = $('installClose');
    if (close && close.focus) close.focus();
}

function closeInstall() {
    const modal = $('installModal');
    if (modal) modal.classList.add('hidden');
}

function bindInstallModal() {
    const modal = $('installModal');
    if (!modal) return;
    const guide = $('installGuide');
    if (guide) guide.onclick = openInstall;
    const close = $('installClose');
    if (close) close.onclick = closeInstall;
    modal.addEventListener('click', (event) => {
        if (event.target === modal) closeInstall();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !modal.classList.contains('hidden')) closeInstall();
    });
    const copyScript = $('installCopyScript');
    if (copyScript) copyScript.onclick = () => copyText(state.userscriptUrl, '已复制脚本安装地址');
    const copyEndpoint = $('installCopyEndpoint');
    if (copyEndpoint) copyEndpoint.onclick = () => copyText(location.origin, '已复制 NAS 地址');
    const copyKey = $('installCopyKey');
    if (copyKey) copyKey.onclick = () => {
        if (!apiKey()) return notify('还没有填 API Key：先在页头填入并保存，或查看容器 data/api-key.txt', 'warn', 6000);
        copyText(apiKey(), '已复制 API Key');
        return undefined;
    };
}

async function refresh() {
    try {
        const health = await fetch('/api/health').then((r) => r.json());
        $('version').textContent = 'v' + health.version;
        $('health').textContent = '运行中';
        $('stats').textContent = '共 ' + health.stats.total + ' · 完成 ' + health.stats.done +
            ' · 失败 ' + health.stats.error + ' · 并发 ' + health.concurrency;

        const params = new URLSearchParams();
        if (state.filter) params.set('status', state.filter);
        if (state.hideDone) params.set('exclude', 'done');
        params.set('limit', '500');
        const query = '?' + params.toString();
        const [tasksRes, configRes, logsRes] = await Promise.all([
            api('/api/tasks' + query),
            api('/api/config'),
            api('/api/logs?limit=80'),
        ]);
        state.tasks = tasksRes.tasks || [];
        state.hidden = Number(tasksRes.hidden) || 0;
        renderTasks();
        renderToggle();
        renderBrowserHint();
        renderInstallConfig(configRes.config || {});
        renderConfig(configRes.config || {});
        const logsEl = $('logs');
        if (logsEl) {
            logsEl.textContent = (logsRes.logs || []).map((item) =>
                '[' + item.at + '] ' + item.level.toUpperCase() + ' ' + item.message).join('\n') || '-';
        }
    } catch (err) {
        $('health').textContent = err.message;
    }
}

function renderToggle() {
    const btn = $('toggleDone');
    if (!btn) return;
    btn.setAttribute('aria-pressed', state.hideDone ? 'true' : 'false');
    btn.className = state.hideDone ? 'primary' : '';
    btn.textContent = state.hideDone
        ? ('显示已完成' + (state.hidden ? '（已隐藏 ' + state.hidden + ' 个）' : ''))
        : '隐藏已完成';
}

function init() {
    $('key').value = apiKey();
    $('saveKey').onclick = () => {
        localStorage.setItem(KEY_STORE, $('key').value.trim());
        notify('API Key 已保存到本浏览器', 'success', 2500);
        refresh();
    };
    $('refresh').onclick = refresh;
    $('filter').onchange = (event) => {
        state.filter = event.target.value;
        refresh();
    };
    $('retryFailed').onclick = async () => {
        const btn = $('retryFailed');
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = '重试中…';
        try {
            const res = await api('/api/tasks/retry-failed', { method: 'POST' });
            const parts = [];
            if (res.refreshed) parts.push('自动换新链 ' + res.refreshed + ' 个');
            if (res.queued) parts.push('已重新入队 ' + res.queued + ' 个');
            if (res.blocked) parts.push(res.blocked + ' 个被站点 403 拦截（需浏览器自动刷新）');
            let msg = '失败任务 ' + (res.total || 0) + ' 个：' + (parts.join('，') || '没有可重试的任务');
            if (res.total > res.processed) msg += '；本次处理 ' + res.processed + ' / ' + res.total;
            notify(msg, res.blocked && !res.queued ? 'warn' : (res.queued ? 'success' : 'info'), 7000);
            await refresh();
        } catch (err) {
            notify(err.message, 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = label;
        }
    };
    $('toggleDone').onclick = () => {
        state.hideDone = !state.hideDone;
        localStorage.setItem(HIDE_DONE_KEY, state.hideDone ? '1' : '0');
        renderToggle();
        refresh();
    };
    $('saveConfig').onclick = saveConfig;
    bindInstallModal();
    renderToggle();
    renderInstallConfig(null);
    refresh();
    setInterval(refresh, 3000);
}

document.addEventListener('DOMContentLoaded', init);
