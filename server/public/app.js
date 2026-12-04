/* Hanime1 NAS 下载服务 · 管理页脚本 */
'use strict';

const KEY_STORE = 'hanime1-nas:key';
const state = { tasks: [], filter: '' };

function $(id) { return document.getElementById(id); }
function apiKey() { return localStorage.getItem(KEY_STORE) || ''; }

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
        tbody.appendChild(el('tr', {}, [el('td', { colspan: '5', class: 'muted', text: '暂无任务' })]));
        return;
    }
    list.forEach((task) => {
        const titleCell = el('td', { class: 'title' }, [
            el('div', { text: task.title || task.videoId || task.id }),
            el('div', { class: 'muted', text: task.fileName || '' }),
            task.error ? el('div', { class: 'muted', text: task.error }) : null,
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
            retry.onclick = () => act('/api/tasks/' + task.id + '/retry', 'POST');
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

async function act(path, method) {
    try {
        await api(path, { method });
        await refresh();
    } catch (err) {
        alert(err.message);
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
        await refresh();
    } catch (err) {
        alert(err.message);
    }
}

async function refresh() {
    try {
        const health = await fetch('/api/health').then((r) => r.json());
        $('version').textContent = 'v' + health.version;
        $('health').textContent = '运行中';
        $('stats').textContent = '共 ' + health.stats.total + ' · 完成 ' + health.stats.done +
            ' · 失败 ' + health.stats.error + ' · 并发 ' + health.concurrency;

        const query = state.filter ? ('?status=' + encodeURIComponent(state.filter)) : '';
        const [tasksRes, configRes, logsRes] = await Promise.all([
            api('/api/tasks' + query),
            api('/api/config'),
            api('/api/logs?limit=80'),
        ]);
        state.tasks = tasksRes.tasks || [];
        renderTasks();
        renderConfig(configRes.config || {});
        $('logs').textContent = (logsRes.logs || []).map((item) =>
            '[' + item.at + '] ' + item.level.toUpperCase() + ' ' + item.message).join('\n') || '-';
    } catch (err) {
        $('health').textContent = err.message;
    }
}

function init() {
    $('key').value = apiKey();
    $('saveKey').onclick = () => {
        localStorage.setItem(KEY_STORE, $('key').value.trim());
        refresh();
    };
    $('refresh').onclick = refresh;
    $('filter').onchange = (event) => {
        state.filter = event.target.value;
        refresh();
    };
    $('saveConfig').onclick = saveConfig;
    refresh();
    setInterval(refresh, 3000);
}

document.addEventListener('DOMContentLoaded', init);

