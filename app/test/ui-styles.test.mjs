import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { readConsoleCss, stylePaths } from './helpers/console-css.mjs';

const root = new URL('../ui/', import.meta.url);
const files = fs.readdirSync(root, { recursive: true }).map((path) => path.replaceAll('\\', '/'));
const read = (path) => fs.readFileSync(new URL(path, root), 'utf8');
const css = readConsoleCss().replace(/\/\*[\s\S]*?\*\//g, '');

test('控制台样式由页面直接加载一次，基础变量在最前，动态数据在最后', () => {
  assert.deepEqual([...stylePaths].sort(), files.filter((path) => path.endsWith('.css')).sort());
  assert.deepEqual(stylePaths.slice(0, 2), ['styles/tokens.css', 'style.css']);
  assert.equal(stylePaths.at(-1), 'styles/values.css');
  assert.doesNotMatch(css, /@import\b/);
  for (const path of stylePaths) {
    assert.ok(read(path).trimEnd().split('\n').length <= 1500, path + ' 需要按职责拆分');
  }
});

test('模板的静态样式放在 CSS 中，运行时的数值通过数据属性或样式 API 更新', () => {
  for (const path of files.filter((file) => /\.(?:html|js)$/.test(file))) {
    assert.doesNotMatch(read(path), /\sstyle\s*=\s*["'\x60]|<style\b|\.cssText\s*=|setAttribute\(['"]style['"]/i, path);
  }
});

test('控制台样式使用统一变量，未声明的运行时变量必须有后备值', () => {
  const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
  for (const [, name] of css.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)) {
    assert.ok(defined.has(name), '缺少定义或后备值 ' + name);
  }
  assert.doesNotMatch(css, /var\(\s*--(?:line|surface(?:-2)?|fg|bg-1|success|warning|danger|bg-soft|border-color|hover-bg|radius-lg)\s*[,)]/);
});

test('样式引用的站内静态资源均随控制台打包', () => {
  for (const [, path] of css.matchAll(/url\(\s*['"]?\/(?!\/)([^\s'"?#)]+)/g)) {
    assert.ok(files.includes(path), '缺少控制台资源 ' + path);
  }
});
