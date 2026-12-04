'use strict';
/**
 * 视频处理：
 *  1) ffmpeg 重封装为 mp4（-c copy，不重编码，速度快、画质无损）
 *  2) 清除全部元数据/章节（参考 .bat 的 -Title= -Description= -Comment= 等广告字段）
 *  3) 可选裁掉片头/片尾广告（HF_TRIM_START_SEC / HF_TRIM_END_SEC）
 *  4) 文件时间重置为「当前系统时间」（参考 .bat 的 -AllDates=now）
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { ensureMp4, safeFileName } = require('./util');

function runProcess(bin, args, timeoutMs) {
    return new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let done = false;
        const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const timer = setTimeout(() => {
            if (done) return;
            done = true;
            try { child.kill('SIGKILL'); } catch (err) { /* ignore */ }
            resolve({ code: -1, stdout, stderr: stderr + '\n(处理超时)', timedOut: true });
        }, timeoutMs || 10 * 60 * 1000);

        child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
        child.on('error', (err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({ code: -2, stdout, stderr: stderr + '\n' + err.message, missing: true });
        });
        child.on('close', (code) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
    });
}

function uniquePath(dir, fileName) {
    const ext = path.extname(fileName);
    const base = fileName.slice(0, fileName.length - ext.length);
    let candidate = path.join(dir, fileName);
    let i = 2;
    while (fs.existsSync(candidate)) {
        candidate = path.join(dir, base + ' (' + i + ')' + ext);
        i++;
    }
    return candidate;
}

function moveFile(from, to) {
    try {
        fs.renameSync(from, to);
    } catch (err) {
        fs.copyFileSync(from, to);
        try { fs.unlinkSync(from); } catch (e) { /* ignore */ }
    }
}

class Processor {
    constructor(config, logger) {
        this.config = config;
        this.logger = logger;
        this.ffmpegReady = null;
    }

    async ffmpegAvailable() {
        if (this.ffmpegReady !== null) return this.ffmpegReady;
        const bin = this.config.get('ffmpeg');
        const res = await runProcess(bin, ['-version'], 15000);
        this.ffmpegReady = res.code === 0;
        if (!this.ffmpegReady) {
            this.logger.warn('未检测到 ffmpeg（' + bin + '），将跳过重封装/广告裁剪（仍会重置文件时间）');
        }
        return this.ffmpegReady;
    }

    async probeDuration(file) {
        const bin = this.config.get('ffprobe');
        const res = await runProcess(bin, [
            '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
        ], 20000);
        if (res.code !== 0) return 0;
        const seconds = parseFloat(String(res.stdout).trim());
        return Number.isFinite(seconds) ? seconds : 0;
    }

    /** 重置文件访问/修改时间为当前系统时间（创建时间 Linux 不支持修改） */
    touchNow(file) {
        const now = new Date();
        try {
            fs.utimesSync(file, now, now);
            return true;
        } catch (err) {
            return false;
        }
    }

    buildFfmpegArgs(input, output, options) {
        const opts = options || {};
        const trimStart = Math.max(0, opts.trimStartSec || 0);
        const trimEnd = Math.max(0, opts.trimEndSec || 0);
        const durationSec = Number(opts.durationSec) || 0;

        const args = ['-y', '-hide_banner', '-loglevel', 'error'];
        if (trimStart > 0) args.push('-ss', String(trimStart));
        args.push('-i', input);

        if (trimEnd > 0 && durationSec > 0) {
            const keep = durationSec - trimStart - trimEnd;
            if (keep > 1) args.push('-t', String(Math.round(keep * 1000) / 1000));
        }

        args.push(
            '-map', '0:v?', '-map', '0:a?',
            '-c', 'copy',
            '-map_metadata', '-1',      // 清空元数据（含广告 Title/Description/Comment）
            '-map_chapters', '-1',
            '-movflags', '+faststart',
            '-f', 'mp4',
            output
        );
        return args;
    }

    /**
     * @returns {Promise<{filePath:string, fileName:string, durationSec:number, processed:boolean, note?:string}>}
     */
    async process(task, tempPath) {
        const cfg = this.config.data;
        const tmpDir = path.join(cfg.downloadDir, '.tmp');
        fs.mkdirSync(tmpDir, { recursive: true });

        const desired = ensureMp4(safeFileName(task.fileName || task.title || 'hanime1_video'));
        const processedPath = path.join(tmpDir, task.id + '.mp4');

        let outPath = tempPath;
        let durationSec = 0;
        let processed = false;
        let note = '';

        if (cfg.process !== false && await this.ffmpegAvailable()) {
            durationSec = await this.probeDuration(tempPath);
            const args = this.buildFfmpegArgs(tempPath, processedPath, {
                trimStartSec: cfg.trimStartSec,
                trimEndSec: cfg.trimEndSec,
                durationSec,
            });
            const timeoutMs = Math.max(10 * 60 * 1000, Math.round(durationSec * 2000));
            const res = await runProcess(cfg.ffmpeg, args, timeoutMs);

            if (res.code === 0 && fs.existsSync(processedPath) && fs.statSync(processedPath).size > 0) {
                outPath = processedPath;
                processed = true;
                if (cfg.trimStartSec > 0 || cfg.trimEndSec > 0) note = '已裁剪片头/片尾广告';
                if (!cfg.keepTmp && tempPath !== outPath) {
                    try { fs.unlinkSync(tempPath); } catch (e) { /* ignore */ }
                }
            } else {
                note = 'ffmpeg 处理失败，保留原始文件';
                this.logger.warn('ffmpeg 处理失败（' + task.id + '）：' + String(res.stderr).slice(0, 300));
            }
        }

        const finalPath = uniquePath(cfg.downloadDir, desired);
        moveFile(outPath, finalPath);
        this.touchNow(finalPath);

        return {
            filePath: finalPath,
            fileName: path.basename(finalPath),
            durationSec: Math.round(durationSec),
            processed,
            note,
        };
    }
}

module.exports = { Processor, runProcess, uniquePath };

