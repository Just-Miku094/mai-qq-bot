import fs from 'node:fs';

const ui = new URL('../../ui/', import.meta.url);
const html = fs.readFileSync(new URL('index.html', ui), 'utf8');

// 以页面清单为准，按浏览器的层叠顺序检查完整样式。
export const stylePaths = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="\/([^"?#]+\.css)"/g)]
  .map((match) => match[1]);

export function readConsoleCss() {
  return stylePaths.map((file) => fs.readFileSync(new URL(file, ui), 'utf8')).join('\n');
}
