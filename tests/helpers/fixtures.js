/**
 * 测试样本读取器
 * 回归测试依赖 Sample/ 下保存的真实页面快照；
 * 缺少样本时给出明确报错，避免测试“静默通过”。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SAMPLE_DIR = path.resolve(__dirname, '..', '..', 'Sample');

function readSample(file) {
    const target = path.join(SAMPLE_DIR, file);
    if (!fs.existsSync(target)) {
        throw new Error(
            '缺少测试样本：' + target + '\n' +
            '回归测试依赖 Sample/ 下的真实页面快照（注意 .gitignore 当前忽略了 Sample/，' +
            '提交仓库时请一并提供这些快照）。'
        );
    }
    return fs.readFileSync(target, 'utf8');
}

module.exports = { SAMPLE_DIR, readSample };
