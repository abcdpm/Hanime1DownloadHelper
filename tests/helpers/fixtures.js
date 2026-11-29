/**
 * 测试样本读取器
 * 回归测试使用 tests/fixtures/ 下脱敏后的固定样本，不依赖 Sample/ 目录；
 * 缺少样本时给出明确报错，避免测试“静默通过”。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixtures');

function readFixture(file) {
    const target = path.join(FIXTURE_DIR, file);
    if (!fs.existsSync(target)) {
        throw new Error(
            '缺少测试样本：' + target + '\n' +
            '回归测试依赖 tests/fixtures/ 下的脱敏页面样本，请确认这些文件已随仓库提交。'
        );
    }
    return fs.readFileSync(target, 'utf8');
}

module.exports = { FIXTURE_DIR, readFixture };

