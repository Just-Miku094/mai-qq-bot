// 默认 CI、直接 node --test 都验完整源码。交付树须显式选择 deployment；
// 这里只列交付清单允许缺席的两件，不能拿 deploy.sh 的 rsync 排除表推断测试范围。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

export const root = path.resolve(import.meta.dirname, '../..');
const optionalInDeployment = new Set(['Dockerfile', 'docker-compose.yml']);
const profile = process.env.QQ_AGENT_TEST_PROFILE ?? 'source';
assert.ok(['source', 'deployment'].includes(profile), 'QQ_AGENT_TEST_PROFILE 只接受 source 或 deployment');

export function readAsset(t, file) {
  const target = path.join(root, file);
  const label = '[' + profile + '] ' + file;
  try {
    const info = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!info && profile === 'deployment' && optionalInDeployment.has(file)) {
      t.diagnostic(label + ' 预期缺席');
      return null;
    }
    assert.ok(info, label + ' 缺少必需文件');
    assert.ok(info.isFile(), label + ' 不是普通文件');
    const text = fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
    assert.ok(text.trim() && !text.includes('\0'), label + ' 内容无效');
    t.diagnostic(label + ' 适用');
    return text;
  } catch (err) {
    // 无法确认内容时两种验收都失败，不能把权限错误、读取中消失等算作预期缺席。
    if (err.code !== 'ERR_ASSERTION') t.diagnostic(label + ' 环境不可用 ' + err.code);
    throw err;
  }
}

// 单文件用例只有在明确允许且确实缺席时跳过。多文件用例分别读取各项。
export function assetTest(name, file, check) {
  test(name, (t) => {
    const text = readAsset(t, file);
    if (text === null) return t.skip('[deployment] 预期缺席 ' + file);
    check(text, t);
  });
}
