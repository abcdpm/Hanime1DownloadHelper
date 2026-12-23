#!/usr/bin/env node
'use strict';
/**
 * Hanime1 NAS 下载服务
 * 油猴脚本推送直链 → 服务端下载 → ffmpeg 处理（去元数据广告 / 可选裁剪）→ 文件时间改为当前时间
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const { Config } = require('./src/config');
const { Logger } = require('./src/logger');
const { KeyStore } = require('./src/keys');
const { TaskStore } = require('./src/store');
const { Downloader } = require('./src/downloader');
const { Processor } = require('./src/processor');
const { QueueManager } = require('./src/queue');
const { LocalStateStore } = require('./src/state');
const { Resolver } = require('./src/resolver');
const { createHandler } = require('./src/api');

const VERSION = require('./package.json').version;

function bootstrap(overrides) {
    const opts = overrides || {};
    const config = new Config(process.env.HF_DATA_DIR || (opts.dataDir || null));

    // 容器内用环境变量固定 /app/data 与 /app/downloads；本地直接跑则用脚本同级目录
    if (!process.env.HF_DATA_DIR) config.data.dataDir = opts.dataDir || path.join(__dirname, 'data');
    if (!process.env.HF_DOWNLOAD_DIR) config.data.downloadDir = opts.downloadDir || path.join(__dirname, 'downloads');
    config.normalize();

    fs.mkdirSync(config.get('dataDir'), { recursive: true });
    fs.mkdirSync(config.get('downloadDir'), { recursive: true });

    const logger = new Logger(config.get('logLimit'));
    const keys = new KeyStore({
        dataDir: config.get('dataDir'),
        logger,
        apiKey: config.get('apiKey'),
    });
    const initialKey = keys.ensureInitialKey();
    if (initialKey) {
        logger.warn('========== 首次启动已自动生成 API Key ==========');
        logger.warn('API Key: ' + initialKey);
        logger.warn('已写入: ' + path.join(config.get('dataDir'), 'api-key.txt') + '（油猴脚本设置里填入此项）');
        logger.warn('================================================');
    }

    const store = new TaskStore({
        dataDir: config.get('dataDir'),
        maxTasks: config.get('maxTasks'),
        logger,
    });
    const recovered = store.recoverInterrupted();
    if (recovered > 0) logger.info('已恢复 ' + recovered + ' 个中断的下载任务');

    const downloader = new Downloader(config, logger);
    const processor = new Processor(config, logger);
    const resolver = new Resolver(config, logger);
    const queue = new QueueManager({ store, config, logger, downloader, processor, resolver });
    queue.start();

    const state = new LocalStateStore({ dataDir: config.get('dataDir'), logger });

    const handler = createHandler({ config, store, queue, logger, keys, processor, state });
    const server = http.createServer((req, res) => {
        Promise.resolve(handler(req, res)).catch((err) => {
            logger.error('未捕获请求异常: ' + err.message);
            try { res.writeHead(500); res.end('Internal Server Error'); } catch (e) { /* ignore */ }
        });
    });

    const host = config.get('host');
    const port = config.get('port');
    server.listen(port, host, () => {
        logger.info('Hanime1 下载服务已启动 v' + VERSION + ' → http://' + host + ':' + port);
        logger.info('下载目录: ' + config.get('downloadDir') + ' | 数据目录: ' + config.get('dataDir'));
        logger.info('并发 ' + config.get('concurrency') +
            ' | 超时下限 ' + Math.round(config.get('minTimeoutMs') / 60000) + ' 分钟' +
            ' | 每 MB 追加 ' + config.get('timeoutPerMbMs') + 'ms' +
            ' | 卡死判定 ' + Math.round(config.get('stallTimeoutMs') / 1000) + 's');
        logger.info('视频处理(ffmpeg): ' + (config.get('process') ? '开启' : '关闭') +
            ' | 片头裁剪 ' + config.get('trimStartSec') + 's | 片尾裁剪 ' + config.get('trimEndSec') + 's');
    });

    let closing = false;
    async function shutdown(signal) {
        if (closing) return;
        closing = true;
        logger.info('收到 ' + signal + '，正在退出...');
        server.close();
        await queue.stop();
        store.flush();
        state.flush();
        setTimeout(() => process.exit(0), 200);
    }
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));

    return { server, config, store, queue, logger, keys, downloader, processor, state, resolver };
}

if (require.main === module) bootstrap();

module.exports = { bootstrap, VERSION };
