/**
 * 解析层单元测试
 * 用法：node tests/parser.test.js
 *
 * 说明：直接从 hanime1-download-helper.user.js 的 GM-TEST 区块抽取纯函数，
 * 再用 tests/fixtures 里脱敏后的固定样本做断言，保证“测试的代码 == 上线的代码”。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(ROOT, 'hanime1-download-helper.user.js');

const { readFixture } = require('./helpers/fixtures');

function loadParsers() {
    const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
    const begin = source.indexOf('// ==GM-TEST-BEGIN==');
    const end = source.indexOf('// ==GM-TEST-END==');
    assert(begin >= 0 && end > begin, '未在用户脚本中找到 GM-TEST 区块标记');

    const block = source.slice(begin, end);
    // eslint-disable-next-line no-new-func
    return new Function(block + `
        return {
            toCandidate: toCandidate,
            parseCandidatesFromHtml: parseCandidatesFromHtml,
            pickBest: pickBest,
            sanitizeFilename: sanitizeFilename,
            buildFileName: buildFileName,
            isUrlFresh: isUrlFresh,
            extractVideoId: extractVideoId,
            stripSiteSuffix: stripSiteSuffix,
            pickTitle: pickTitle,
            hasResolution: hasResolution,
            mergeArtist: mergeArtist,
            htmlToText: htmlToText,
            parseTitleFromHtml: parseTitleFromHtml,
            buildResolvedTitle: buildResolvedTitle,
            normalizePushEndpoint: normalizePushEndpoint,
            buildPushPayload: buildPushPayload,
            formatPercent: formatPercent,
            progressValue: progressValue,
            normalizeSettings: normalizeSettings,
            mergeSyncedHistory: mergeSyncedHistory,
            mergeCheckedState: mergeCheckedState,
            isCheckedEntry: isCheckedEntry,
            addHistoryEntry: addHistoryEntry
        };
    `)();
}

const P = loadParsers();

let passed = 0;
const failures = [];

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (err) {
        failures.push(name + ' -> ' + err.message);
        console.error('  \u2717 ' + name);
        console.error('    ' + err.message);
    }
}

/* ------------------------------------------------------------------ */
console.log('\n[1] 直链解析：下载页');

const download100001 = P.parseCandidatesFromHtml(readFixture('download-100001.html'));
const download100002 = P.parseCandidatesFromHtml(readFixture('download-100002.html'));

test('100001 解析出 3 个画质', () => {
    assert.deepStrictEqual(download100001.map((c) => c.quality).sort((a, b) => a - b), [480, 720, 1080]);
});

test('100001 最高画质为 1080p（主版本）', () => {
    const best = P.pickBest(download100001);
    assert.strictEqual(best.quality, 1080);
    assert.strictEqual(best.variant, 'main');
    assert.ok(/-1080p\.mp4/.test(best.url), best.url);
});

test('100002 同时存在主版本与 v1 变体', () => {
    const variants = new Set(download100002.map((c) => c.variant));
    assert.ok(variants.has('main'));
    assert.ok(variants.has('v1'));
});

test('100002 最高画质为 2160p，且不会误取 v1 变体', () => {
    const best = P.pickBest(download100002);
    assert.strictEqual(best.quality, 2160);
    assert.strictEqual(best.variant, 'main');
    assert.ok(/\/100002-2160p\.mp4/.test(best.url), best.url);
});

test('maxQuality=1080 时 100002 封顶到 1080p', () => {
    const best = P.pickBest(download100002, { maxQuality: 1080 });
    assert.strictEqual(best.quality, 1080);
});

test('preferMain=false 时允许选择任意变体', () => {
    const onlyVariants = download100002.filter((c) => c.variant === 'v1');
    const best = P.pickBest(onlyVariants, { preferMain: false });
    assert.strictEqual(best.variant, 'v1');
    assert.strictEqual(best.quality, 2160);
});

/* ------------------------------------------------------------------ */
console.log('\n[2] 直链解析：播放页 <source>');

const watch100001 = P.parseCandidatesFromHtml(readFixture('watch-100001.html'));
const watch100002 = P.parseCandidatesFromHtml(readFixture('watch-100002.html'));

test('播放页 100001 画质集合为 720/480/1080', () => {
    assert.deepStrictEqual(watch100001.map((c) => c.quality).sort((a, b) => a - b), [480, 720, 1080]);
});

test('播放页 <source> 顺序是 720→480→1080（不是从高到低）', () => {
    assert.strictEqual(watch100001[0].quality, 720);
    assert.strictEqual(watch100001[1].quality, 480);
});

test('播放页 100001 最高画质取 1080p（不能拿第一个 source）', () => {
    assert.strictEqual(P.pickBest(watch100001).quality, 1080);
});

test('播放页 100002 最高画质取 2160p', () => {
    assert.strictEqual(P.pickBest(watch100002).quality, 2160);
});

test('下载页与播放页给出的最高画质一致', () => {
    assert.strictEqual(P.pickBest(download100001).quality, P.pickBest(watch100001).quality);
    assert.strictEqual(P.pickBest(download100002).quality, P.pickBest(watch100002).quality);
});

test('搜索页没有任何直链，必须按 ID 逐条解析', () => {
    assert.strictEqual(P.parseCandidatesFromHtml(readFixture('search-latest-release.html')).length, 0);
    assert.strictEqual(P.parseCandidatesFromHtml(readFixture('search-latest-upload.html')).length, 0);
});

test('<source> 属性顺序颠倒 / 只有 data-src 时也能解析', () => {
    const html = '<video id="player"><source size="1080" type="video/mp4" ' +
        'data-src="https://vdownload.example.invalid/1-1080p.mp4?secure=x==,1796007660"></video>';
    const list = P.parseCandidatesFromHtml(html);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].quality, 1080);
});

/* ------------------------------------------------------------------ */
console.log('\n[3] 直链元信息');

test('解析画质 / 版本 / 过期时间', () => {
    const c = P.toCandidate('https://vdownload.example.invalid/100002-v1-2160p.mp4?secure=nrt71q==,1796007660');
    assert.strictEqual(c.quality, 2160);
    assert.strictEqual(c.variant, 'v1');
    assert.strictEqual(c.expiresAt, 1796007660000);
});

test('过期约 24 小时的直链在样本时间点仍是新鲜的', () => {
    const c = P.toCandidate('https://vdownload.example.invalid/100001-1080p.mp4?secure=uVu==,1796007660');
    assert.strictEqual(P.isUrlFresh(c, Date.UTC(2026, 10, 29, 15, 0, 0)), true);
});

test('已过期的直链判定为不新鲜', () => {
    const c = P.toCandidate('https://vdownload.example.invalid/100001-1080p.mp4?secure=uVu==,1796007660');
    assert.strictEqual(P.isUrlFresh(c, Date.UTC(2026, 11, 1, 0, 0, 0)), false);
});

test('无签名直链默认视为新鲜', () => {
    assert.strictEqual(P.isUrlFresh(P.toCandidate('https://x/y-720p.mp4')), true);
});

test('从各种链接中提取视频 ID', () => {
    assert.strictEqual(P.extractVideoId('https://hanime1.me/watch?v=100001'), '100001');
    assert.strictEqual(P.extractVideoId('/download?v=100002'), '100002');
    assert.strictEqual(P.extractVideoId('?v=123'), '123');
    assert.strictEqual(P.extractVideoId('https://hanime1.me/search?sort=x'), '');
});

/* ------------------------------------------------------------------ */
console.log('\n[4] 文件名与标题');

test('文件名带画质标记', () => {
    const c = P.toCandidate('https://vdownload.example.invalid/100001-1080p.mp4');
    assert.strictEqual(P.buildFileName('测试视频', c), '测试视频 [1080p].mp4');
});

test('变体文件名带变体前缀', () => {
    const c = P.toCandidate('https://vdownload.example.invalid/100002-v1-2160p.mp4');
    assert.strictEqual(P.buildFileName('测试视频', c), '测试视频 [v1-2160p].mp4');
});

test('标题已含分辨率时不再追加画质标签', () => {
    const c = P.toCandidate('https://vdownload.example.invalid/100499-2160p.mp4');
    assert.strictEqual(
        P.buildFileName('[lmsk] Claret&Promeia01 1440p', c),
        '[lmsk] Claret&Promeia01 1440p.mp4'
    );
});

test('标题已含分辨率时仅保留变体标签', () => {
    const c = P.toCandidate('https://vdownload.example.invalid/100499-v1-2160p.mp4');
    assert.strictEqual(
        P.buildFileName('[lmsk] Claret&Promeia01 1440p', c),
        '[lmsk] Claret&Promeia01 1440p [v1].mp4'
    );
});

test('hasResolution 识别常见分辨率写法', () => {
    assert.strictEqual(P.hasResolution('Claret&Promeia01 1440p'), true);
    assert.strictEqual(P.hasResolution('作品 1080P 完整版'), true);
    assert.strictEqual(P.hasResolution('作品 2160p'), true);
    assert.strictEqual(P.hasResolution('作品 4K'), true);
    assert.strictEqual(P.hasResolution('Promeia01'), false);
    assert.strictEqual(P.hasResolution('第1080話'), false);
    assert.strictEqual(P.hasResolution(''), false);
    assert.strictEqual(P.hasResolution(null), false);
});

test('mergeArtist 在标题缺少作者时补 [作者] 前缀', () => {
    assert.strictEqual(P.mergeArtist('Claret&Promeia01 1440p', 'lmsk'), '[lmsk] Claret&Promeia01 1440p');
    assert.strictEqual(P.mergeArtist('[lmsk] Claret&Promeia01 1440p', 'lmsk'), '[lmsk] Claret&Promeia01 1440p');
});

test('mergeArtist 不重复添加已包含的作者，并处理大小写/方括号', () => {
    assert.strictEqual(
        P.mergeArtist('[だぶりゅーP(doubleP)] テスト', 'だぶりゅーP(doubleP)'),
        '[だぶりゅーP(doubleP)] テスト'
    );
    assert.strictEqual(P.mergeArtist('LMSK 作品', 'lmsk'), 'LMSK 作品');
    assert.strictEqual(P.mergeArtist('作品', '[lmsk]'), '[lmsk] 作品');
    assert.strictEqual(P.mergeArtist('作品', ''), '作品');
    assert.strictEqual(P.mergeArtist('', 'lmsk'), '');
    assert.strictEqual(P.mergeArtist(null, 'lmsk'), '');
});

test('非法字符被替换，空标题有兜底', () => {
    assert.strictEqual(P.sanitizeFilename('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
    assert.strictEqual(P.sanitizeFilename('   '), 'Hanime1_Video');
    assert.strictEqual(P.sanitizeFilename(null), 'Hanime1_Video');
});

test('超长标题被截断到 120 字符以内', () => {
    assert.ok(P.sanitizeFilename('あ'.repeat(500)).length <= 120);
});

test('清理下载页标题后缀', () => {
    const title = P.stripSiteSuffix('下載 [SampleMaker] サンプル作品 A \u2661 - H動漫/裏番/線上看 - Hanime1.me');
    assert.strictEqual(title, '[SampleMaker] サンプル作品 A \u2661');
});

test('清理播放页标题后缀', () => {
    assert.strictEqual(P.stripSiteSuffix('サンプル作品 A - Hanime1.me'), 'サンプル作品 A');
});

test('不误伤标题中间的正常连字符', () => {
    assert.strictEqual(P.stripSiteSuffix('A-B サンプル作品 A'), 'A-B サンプル作品 A');
});

/* ------------------------------------------------------------------ */
console.log('\n[5] 元数据校验');

function readMeta() {
    const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
    const matched = source.match(/\/\/ ==UserScript==([\s\S]*?)\/\/ ==\/UserScript==/);
    assert.ok(matched, '未找到 UserScript 元数据块');
    return matched[1];
}

function metaValue(meta, key) {
    const matched = meta.match(new RegExp('@' + key + '\\s+(.+)'));
    return matched ? matched[1].trim() : '';
}

test('@match 覆盖全部站点页面', () => {
    assert.ok(/@match\s+https:\/\/hanime1\.me\/\*/.test(readMeta()), '缺少全站 @match');
});

test('声明 GM_download 与 @connect', () => {
    const meta = readMeta();
    assert.ok(/@grant\s+GM_download/.test(meta));
    assert.ok(/@connect\s+vdownload\.hembed\.com/.test(meta));
});

test('提供 GitHub raw 自动更新链接', () => {
    const meta = readMeta();
    const expected = 'https://github.com/abcdpm/Hanime1DownloadHelper/raw/refs/heads/main/hanime1-download-helper.user.js';
    assert.strictEqual(metaValue(meta, 'updateURL'), expected, '@updateURL 不正确');
    assert.strictEqual(metaValue(meta, 'downloadURL'), expected, '@downloadURL 不正确');
});

test('更新链接为 https 且指向 .user.js', () => {
    const meta = readMeta();
    ['updateURL', 'downloadURL'].forEach((key) => {
        const url = metaValue(meta, key);
        assert.ok(/^https:\/\//.test(url), key + ' 必须是 https：' + url);
        assert.ok(/\.user\.js$/.test(url), key + ' 必须指向 .user.js：' + url);
    });
});

test('提供仓库主页与问题反馈链接', () => {
    const meta = readMeta();
    assert.ok(/@homepageURL\s+https:\/\/github\.com\/abcdpm\/Hanime1DownloadHelper/.test(meta), '缺少 @homepageURL');
    assert.ok(/@supportURL\s+https:\/\/github\.com\/abcdpm\/Hanime1DownloadHelper/.test(meta), '缺少 @supportURL');
});

test('@name 保持稳定：不含括号，便于油猴覆盖更新', () => {
    const name = metaValue(readMeta(), 'name');
    assert.strictEqual(name, 'Hanime1 专用视频直链提取', '@name 被改动了：' + name);
    assert.ok(!/[（(【\[［]/.test(name), '@name 不应包含括号内容：' + name);
    assert.ok(!/[）)】\]］]/.test(name), '@name 不应包含括号内容：' + name);
});

test('@version 使用 x.y[.z] 格式', () => {
    assert.ok(/^\d+\.\d+(\.\d+)?$/.test(metaValue(readMeta(), 'version')), '@version 格式不正确');
});

/* ------------------------------------------------------------------ */
console.log('\n[6] 边界与防御性用例');

test('重复直链只保留一份', () => {
    const url = 'https://vdownload.example.invalid/1-720p.mp4?secure=x==,1796007660';
    const html = '<a data-url="' + url + '"></a><source src="' + url + '" size="720">';
    assert.strictEqual(P.parseCandidatesFromHtml(html).length, 1);
});

test('无法识别画质的地址被忽略', () => {
    const list = P.parseCandidatesFromHtml(
        '<a data-url="https://vdownload.example.invalid/1.mp4"></a>' +
        '<a data-url=""></a>' +
        '<a data-url="https://vdownload.example.invalid/image/x.jpg"></a>'
    );
    assert.strictEqual(list.length, 0);
});

test('m3u8 直链同样能识别画质', () => {
    const c = P.toCandidate('https://vdownload.example.invalid/1-1080p.m3u8?secure=x==,1796007660');
    assert.strictEqual(c.quality, 1080);
});

test('HTML 实体 &amp; 会被还原', () => {
    const list = P.parseCandidatesFromHtml(
        '<a data-url="https://vdownload.example.invalid/1-720p.mp4?secure=x==,1796007660&amp;foo=1"></a>'
    );
    assert.strictEqual(list.length, 1);
    assert.ok(list[0].url.indexOf('&foo=1') > 0, list[0].url);
});

test('URL 编码的逗号 %2C 也能解析过期时间', () => {
    const c = P.toCandidate('https://vdownload.example.invalid/1-720p.mp4?secure=x==%2C1796007660');
    assert.strictEqual(c.expiresAt, 1796007660000);
});

test('没有 secure 参数时过期时间为 0（视为长期有效）', () => {
    assert.strictEqual(P.toCandidate('https://vdownload.example.invalid/1-720p.mp4').expiresAt, 0);
});

test('pickBest 空输入返回 null', () => {
    assert.strictEqual(P.pickBest([]), null);
    assert.strictEqual(P.pickBest(null), null);
    assert.strictEqual(P.pickBest([{ url: 'x', quality: 0 }]), null);
});

test('pickBest 遇到并列最高画质不会报错', () => {
    const best = P.pickBest([
        { url: 'a-1080p.mp4', quality: 1080, variant: 'main' },
        { url: 'b-1080p.mp4', quality: 1080, variant: 'main' },
    ]);
    assert.strictEqual(best.quality, 1080);
});

test('maxQuality 高于所有可用画质时返回实际最高', () => {
    const best = P.pickBest([{ url: 'a-480p.mp4', quality: 480, variant: 'main' }], { maxQuality: 2160 });
    assert.strictEqual(best.quality, 480);
});

test('过期判断的 60 秒余量边界', () => {
    const c = { url: 'x', quality: 720, variant: 'main', expiresAt: 1000000 };
    assert.strictEqual(P.isUrlFresh(c, 1000000 - 60 * 1000), false, '正好 60 秒应判定为不新鲜');
    assert.strictEqual(P.isUrlFresh(c, 1000000 - 60 * 1000 - 1), true);
});

test('extractVideoId 能处理多参数与 hash', () => {
    assert.strictEqual(P.extractVideoId('?page=2&v=42#top'), '42');
    assert.strictEqual(P.extractVideoId('https://hanime1.me/watch?v=100001&t=1'), '100001');
});

test('文件名保留中文与表情，去掉首部点号', () => {
    assert.strictEqual(P.sanitizeFilename('../サンプル作品 A 🎬'), '_サンプル作品 A 🎬');
});

test('buildFileName 对空 candidate 有兜底', () => {
    assert.strictEqual(P.buildFileName('标题', null), '标题 [video].mp4');
});

test('标题清理只去掉开头的“下载”，不吞正文', () => {
    assert.strictEqual(P.stripSiteSuffix('下載 前綴 サンプル作品 A'), '前綴 サンプル作品 A');
});

test('formatPercent 处理未知总长与超界进度', () => {
    assert.strictEqual(P.formatPercent({ lengthComputable: true, loaded: 1, total: 100 }), '1%');
    assert.strictEqual(P.formatPercent({ lengthComputable: false, loaded: 1, total: 100 }), '');
    assert.strictEqual(P.formatPercent({ lengthComputable: true, total: 0, loaded: 1 }), '');
    assert.strictEqual(P.formatPercent({ lengthComputable: true, loaded: 200, total: 100 }), '100%');
    assert.strictEqual(P.formatPercent(null), '');
});

/* ------------------------------------------------------------------ */
console.log('\n[7] 标题选择 / 设置 / 下载记录');

test('按设置的来源取标题，未知来源回退到 #shareBtn-title', () => {
    const parts = { title: '<title> 标题', og: 'OG 标题', h3: 'H3 标题' };
    assert.strictEqual(P.pickTitle(parts, 'h3'), 'H3 标题');
    assert.strictEqual(P.pickTitle(parts, 'title'), '<title> 标题');
    assert.strictEqual(P.pickTitle(parts, 'og'), 'OG 标题');
    assert.strictEqual(P.pickTitle(parts, 'unknown'), 'H3 标题');
    assert.strictEqual(P.pickTitle(parts), 'H3 标题');
});

test('来源为空时按 h3→title→og 顺序回退', () => {
    assert.strictEqual(P.pickTitle({ title: 'T', og: 'OG', h3: '' }, 'h3'), 'T');
    assert.strictEqual(P.pickTitle({ title: '', og: 'OG', h3: '' }, 'h3'), 'OG');
    assert.strictEqual(P.pickTitle({ title: '', og: '', h3: 'H3' }, 'title'), 'H3');
    assert.strictEqual(P.pickTitle({ title: 'T', og: '', h3: '' }, 'og'), 'T');
    assert.strictEqual(P.pickTitle({}, 'h3'), '');
    assert.strictEqual(P.pickTitle(null, 'h3'), '');
});

test('normalizeSettings 使用默认值并做范围校正', () => {
    const defaults = { concurrency: 6, startGapSec: 1.5, saveAs: false, subDir: '', maxQuality: 0, retry: 1 };

    const filled = P.normalizeSettings(null, defaults);
    assert.strictEqual(filled.concurrency, 6);
    assert.strictEqual(filled.startGapSec, 1.5);
    assert.strictEqual(filled.saveAs, false);
    assert.strictEqual(filled.subDir, '');
    assert.strictEqual(filled.titleSource, 'h3', '默认标题来源应为 #shareBtn-title');

    const clamped = P.normalizeSettings({ concurrency: 99, startGapSec: -3, retry: 'x', subDir: '/Hanime1/' }, defaults);
    assert.strictEqual(clamped.concurrency, 16);
    assert.strictEqual(clamped.startGapSec, 0);
    assert.strictEqual(clamped.retry, 1);
    assert.strictEqual(clamped.subDir, 'Hanime1');

    const parsed = P.normalizeSettings({ concurrency: '3', startGapSec: '0.5', saveAs: 1, maxQuality: '1080' }, defaults);
    assert.strictEqual(parsed.concurrency, 3);
    assert.strictEqual(parsed.startGapSec, 0.5);
    assert.strictEqual(parsed.saveAs, true);
    assert.strictEqual(parsed.maxQuality, 1080);

    // 标题来源白名单
    assert.strictEqual(P.normalizeSettings({ titleSource: 'og' }, defaults).titleSource, 'og');
    assert.strictEqual(P.normalizeSettings({ titleSource: 'h3' }, defaults).titleSource, 'h3');
    assert.strictEqual(P.normalizeSettings({ titleSource: 'title' }, defaults).titleSource, 'title');
    assert.strictEqual(P.normalizeSettings({ titleSource: 'nope' }, defaults).titleSource, 'h3', '非法值应回退默认');
});

test('normalizeSettings 处理缓存时长/请求间隔/记录上限', () => {
    const defaults = {
        concurrency: 6, startGapSec: 1.5, saveAs: false, subDir: '', maxQuality: 0, retry: 1,
        cacheTTL: 10 * 60 * 1000, requestGap: [400, 900], historyLimit: 2000,
    };

    const filled = P.normalizeSettings(null, defaults);
    assert.strictEqual(filled.cacheTTL, 10 * 60 * 1000);
    assert.deepStrictEqual(filled.requestGap, [400, 900]);
    assert.strictEqual(filled.historyLimit, 2000);

    // 不传 defaults 时回退到内置默认值（CONFIG）
    const fallback = P.normalizeSettings({});
    assert.strictEqual(fallback.cacheTTL, 10 * 60 * 1000);
    assert.deepStrictEqual(fallback.requestGap, [400, 900]);
    assert.strictEqual(fallback.historyLimit, 2000);

    // 下限/上限校正
    const clamped = P.normalizeSettings({ cacheTTL: 1, requestGap: [99999, -5], historyLimit: 5 }, defaults);
    assert.strictEqual(clamped.cacheTTL, 60 * 1000, '缓存下限 1 分钟');
    assert.deepStrictEqual(clamped.requestGap, [0, 10000]);
    assert.strictEqual(clamped.historyLimit, 100, '记录下限 100 条');
    assert.strictEqual(
        P.normalizeSettings({ cacheTTL: 99999999 }, defaults).cacheTTL,
        24 * 60 * 60 * 1000,
        '缓存上限 24 小时'
    );

    // 间隔倒序自动交换，非法值回退默认
    assert.deepStrictEqual(P.normalizeSettings({ requestGap: ['900', '300'] }, defaults).requestGap, [300, 900]);
    assert.deepStrictEqual(P.normalizeSettings({ requestGap: 'x' }, defaults).requestGap, [400, 900]);
});

test('mergeSyncedHistory 合并服务端已下载记录（只增不改）', () => {
    const local = { '100001': { title: 'L', at: 5, source: 'local' } };
    const remote = [
        { videoId: '100001', title: 'R1', at: '2026-01-01T00:00:00.000Z', source: 'nas' },
        { videoId: '100002', title: 'R2', fileName: 'R2.mp4', at: '2026-01-02T00:00:00.000Z', source: 'nas' },
        { videoId: '', title: 'bad' },
        null,
    ];

    const merged = P.mergeSyncedHistory(local, remote, 999);
    assert.deepStrictEqual(merged.added, ['100002'], '只应补入缺失的记录');
    assert.strictEqual(merged.history['100001'].title, 'L', '已存在条目不应被覆盖');
    assert.strictEqual(merged.history['100002'].source, 'nas');
    assert.strictEqual(merged.history['100002'].fileName, 'R2.mp4');
    assert.strictEqual(merged.history['100002'].at, Date.parse('2026-01-02T00:00:00.000Z'));

    // 时间非法时回退到传入的 now
    assert.strictEqual(
        P.mergeSyncedHistory({}, [{ videoId: '100003', at: 'bad' }], 12345).history['100003'].at,
        12345
    );
    // 空输入
    assert.deepStrictEqual(P.mergeSyncedHistory(null, null, 1), { history: {}, added: [] });
});

test('mergeCheckedState：每个 ID 后写胜出（LWW）且同刻取消优先', () => {
    const base = {
        '100001': { on: true, at: 100 },
        '100002': { on: false, at: 100 },
        '100003': { on: true, at: 100 },
    };

    const merged = P.mergeCheckedState(base, {
        '100001': { on: false, at: 101 },   // 更新的取消
        '100002': { on: true, at: 99 },     // 更旧的勾选 → 忽略
        '100004': { on: true, at: 50 },     // 新 ID
        '100003': { on: false, at: 100 },   // 同刻：取消优先
    });

    assert.strictEqual(merged['100001'].on, false, '更新的取消应生效');
    assert.strictEqual(merged['100002'].on, false, '更旧的写入不应覆盖');
    assert.strictEqual(merged['100003'].on, false, '同一时刻取消优先');
    assert.strictEqual(merged['100004'].on, true, '新 ID 应写入');
    assert.strictEqual(base['100001'].on, true, '不得修改入参');
    assert.strictEqual(base['100004'], undefined, '不得修改入参');
});

test('mergeCheckedState：脏数据丢弃，且不设过期/上限（旧条目全部保留）', () => {
    const clean = P.mergeCheckedState({
        '': { on: true, at: 1 },
        '100001': null,
        '100002': { on: true, at: 'x' },
        '100003': { on: 1, at: '50' },
    }, null);
    assert.deepStrictEqual(Object.keys(clean), ['100003'], '非法条目应被丢弃');
    assert.strictEqual(clean['100003'].on, true, 'on 应归一为布尔');

    // 不设上限：3000 条合并后一条不掉
    const many = {};
    for (let i = 0; i < 3000; i++) many['id' + i] = { on: i % 2 === 0, at: 1000 + i };
    const out = P.mergeCheckedState(many, { id0: { on: false, at: 999999 } });
    assert.strictEqual(Object.keys(out).length, 3000, '不设上限：不得淘汰任何条目');
    assert.strictEqual(out.id0.on, false);
    assert.strictEqual(out.id1.on, false);
    assert.strictEqual(out.id2999.on, false);

    // 不设过期：很旧的勾选也不会被清掉
    const ancient = P.mergeCheckedState({ old: { on: true, at: 1 } }, { fresh: { on: true, at: Date.now() } });
    assert.strictEqual(ancient.old.on, true, '没有 TTL：旧勾选必须保留');
    assert.strictEqual(P.isCheckedEntry(ancient, 'old'), true);
    assert.strictEqual(P.isCheckedEntry(ancient, 'fresh'), true);
    assert.strictEqual(P.isCheckedEntry(ancient, 'nope'), false);
    assert.strictEqual(P.isCheckedEntry(null, 'old'), false);
});

test('addHistoryEntry 去重，重复下载更新为最新记录', () => {
    let history = P.addHistoryEntry({}, '100001', { title: 'A', at: 1 }, 10);
    history = P.addHistoryEntry(history, '100002', { title: 'B', at: 2 }, 10);
    assert.deepStrictEqual(Object.keys(history).sort(), ['100001', '100002']);

    history = P.addHistoryEntry(history, '100001', { title: 'A2', at: 3 }, 10);
    assert.deepStrictEqual(Object.keys(history).sort(), ['100001', '100002']);
    assert.strictEqual(history['100001'].title, 'A2');
});

test('addHistoryEntry 按时间戳保留最新 N 条', () => {
    let history = {};
    for (let i = 0; i < 5; i++) {
        history = P.addHistoryEntry(history, String(100000 + i), { title: 'x', at: i + 1 }, 3);
    }
    assert.strictEqual(Object.keys(history).length, 3);
    assert.ok(history['100004'], '应保留最新的记录');
    assert.strictEqual(history['100000'], undefined, '最旧的记录应被丢弃');
});

test('progressValue 处理未知长度与超界进度', () => {
    assert.strictEqual(P.progressValue({ lengthComputable: true, loaded: 5, total: 10 }), 50);
    assert.strictEqual(P.progressValue({ lengthComputable: false, loaded: 5, total: 10 }), -1);
    assert.strictEqual(P.progressValue({ lengthComputable: true, loaded: 30, total: 10 }), 100);
    assert.strictEqual(P.progressValue(null), -1);
});

test('fixture 中的直链签名都未过期（避免测试随时间失效）', () => {
    const files = [
        'watch-100001.html', 'watch-100002.html', 'watch-100499.html',
        'download-100001.html', 'download-100002.html',
    ];
    files.forEach((file) => {
        const list = P.parseCandidatesFromHtml(readFixture(file));
        assert.ok(list.length > 0, file + ' 未解析到直链');
        list.forEach((candidate) => {
            assert.ok(P.isUrlFresh(candidate, Date.now()), file + ' 中的直链已过期：' + candidate.url);
        });
    });
});

test('从下载页 HTML 解析标题（含品牌前缀）', () => {
    const parts = P.parseTitleFromHtml(readFixture('download-100002.html'));
    assert.strictEqual(parts.h3, '[SampleMaker] サンプル作品 B (Animation/Ver.2)');
    assert.strictEqual(parts.title, '[SampleBrand] [SampleMaker] サンプル作品 B (Animation/Ver.2)');
    assert.strictEqual(parts.artist, '');
});

test('从播放页 HTML 解析标题与作者，并解码 HTML 实体', () => {
    const parts = P.parseTitleFromHtml(readFixture('watch-100499.html'));
    assert.strictEqual(parts.h3, '[lmsk] Claret&Promeia01 1440p');
    assert.strictEqual(parts.artist, 'lmsk');
    assert.ok(parts.title.indexOf('[lmsk] Claret&Promeia01 1440p') === 0, parts.title);
});

test('parseTitleFromHtml 对缺失字段返回空串', () => {
    const parts = P.parseTitleFromHtml('<html><body><table class="download-table"></table></body></html>');
    assert.strictEqual(parts.title, '');
    assert.strictEqual(parts.og, '');
    assert.strictEqual(parts.h3, '');
    assert.strictEqual(parts.artist, '');
});

test('buildResolvedTitle 按来源取标题并补作者前缀', () => {
    const parts = { title: 'T', og: 'OG', h3: 'H3', artist: 'lmsk' };
    assert.strictEqual(P.buildResolvedTitle(parts, 'h3'), '[lmsk] H3');
    assert.strictEqual(P.buildResolvedTitle(parts, 'title'), '[lmsk] T');
    assert.strictEqual(P.buildResolvedTitle({ h3: '[lmsk] X', artist: 'lmsk' }, 'h3'), '[lmsk] X');
});

test('htmlToText 去标签并解码实体', () => {
    assert.strictEqual(P.htmlToText('<b>A&amp;B</b>&nbsp;<i>C</i>'), 'A&B C');
});

test('normalizePushEndpoint 补协议并去掉末尾斜杠', () => {
    assert.strictEqual(P.normalizePushEndpoint('192.168.1.10:10093'), 'http://192.168.1.10:10093');
    assert.strictEqual(P.normalizePushEndpoint('http://nas:10093///'), 'http://nas:10093');
    assert.strictEqual(P.normalizePushEndpoint('https://nas.example.com/base/'), 'https://nas.example.com/base');
    assert.strictEqual(P.normalizePushEndpoint('   '), '');
    assert.strictEqual(P.normalizePushEndpoint(null), '');
});

test('buildPushPayload 生成服务端需要的字段', () => {
    const candidate = P.toCandidate('https://vdownload.example.invalid/100499-2160p.mp4?secure=x==,4102444800');
    const payload = P.buildPushPayload({
        videoId: '100499',
        title: '[lmsk] Claret&Promeia01 1440p',
        candidate: candidate,
    });
    assert.strictEqual(payload.videoId, '100499');
    assert.strictEqual(payload.url, candidate.url);
    assert.strictEqual(payload.quality, 2160);
    assert.strictEqual(payload.title, '[lmsk] Claret&Promeia01 1440p');
    assert.strictEqual(payload.fileName, '[lmsk] Claret&Promeia01 1440p.mp4');
    assert.strictEqual(payload.referer, 'https://hanime1.me/');
    assert.strictEqual(payload.source, 'hanime1-userscript');
});

test('buildPushPayload 缺 candidate 时 url 为空、文件名退化为 [video]', () => {
    const payload = P.buildPushPayload({ videoId: '1', title: '标题' });
    assert.strictEqual(payload.url, '');
    assert.strictEqual(payload.quality, 0);
    assert.strictEqual(payload.fileName, '标题 [video].mp4');
});

test('normalizeSettings 处理推送配置', () => {
    const defaults = { pushEnabled: false, pushEndpoint: '', pushApiKey: '' };
    const on = P.normalizeSettings({ pushEnabled: 1, pushEndpoint: 'nas.local:10093/', pushApiKey: '  k1  ' }, defaults);
    assert.strictEqual(on.pushEnabled, true);
    assert.strictEqual(on.pushEndpoint, 'http://nas.local:10093');
    assert.strictEqual(on.pushApiKey, 'k1');

    const off = P.normalizeSettings(null, defaults);
    assert.strictEqual(off.pushEnabled, false);
    assert.strictEqual(off.pushEndpoint, '');
});

/* ------------------------------------------------------------------ */
console.log('\n===== ' + passed + ' passed, ' + failures.length + ' failed =====');
if (failures.length) {
    failures.forEach((f) => console.error('FAIL: ' + f));
    process.exit(1);
}

