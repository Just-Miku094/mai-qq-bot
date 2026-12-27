// 所有源码文件遵守统一上限，已拆分的七个入口收紧到 1500 行以内。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const LIMIT = 1800;

const SPLIT_ENTRIES = new Set([
  'src/console/app.js',
  'src/core/orchestrator.js',
  'src/tools/tools-core.js',
  'src/ops.js',
  'src/core/config-legacy.js',
  'src/identity/identity-store.js',
  'src/features/daily-moments.js'
]);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const files = walk('src').map((file) => {
  const text = fs.readFileSync(file, 'utf8');
  return {
    rel: path.relative('.', file).split(path.sep).join('/'),
    lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  };
});

test('所有源码文件不超过 1800 行', () => {
  assert.deepEqual(files.filter(({ lines }) => lines > LIMIT), []);
});

test('拆分后的七个入口保持在 1500 行以内', () => {
  assert.deepEqual(files.filter(({ rel, lines }) => SPLIT_ENTRIES.has(rel) && lines >= 1500), []);
});

test('控制台入口和拆出的装配模块分别守住 260 与 360 行上限', () => {
  const entry = files.find(f => f.rel === 'src/console/app.js');
  assert.ok(entry && entry.lines <= 260, '控制台只组装实例和公开接口');
  const modules = files.filter(({ rel }) => rel.startsWith('src/console/composition/')
    || rel === 'src/console/routes/console-probes.js');
  assert.ok(modules.length > 0);
  assert.deepEqual(modules.filter(({ lines }) => lines > 360), []);
});
