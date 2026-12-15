import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../core/config.js';

// /healthz 用：只暴露名称、版本与运行状态，不含任何配置内容
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '..', '..', 'ui');

// 前端构建戳：按 ui/ 关键文件的体积+修改时间算，**每次请求现算**（不缓存在模块常量里）。
// 用途：/api/status 带上它，前端轮询发现戳变了就提示"控制台已更新，点此刷新"
// —— 控制台是单页应用，部署不会自动替换已打开的页面，此前只能靠人记得按 F5。
//
// ⚠️ 为什么必须现算（2026-10-16）：控制台的 ui/ 是**每个请求现从磁盘读**的（见 handleHttp 的
// 静态分支），所以"只改前端"根本不需要重启进程 —— 而重启会掐断 OneBot 连接（实测每次约 3 秒，
// 今天一天 8 次部署就是 8 次断线）。戳若在开机时算死，"不重启发前端"这条路就不成立：已打开的
// 页面永远收不到刷新提示，用户会拿着旧 JS 对着新 CSS 跑。代价是 6 次 statSync / 次请求，只在
// /api/status 这条路上，可以忽略。

// ── UI 静态资源的版本令牌（改进方案 §11「给 core/* 加内容哈希长缓存」）──
// 令牌 = 文件内容的 sha256 前 12 位，按 (size, mtime) 记忆，避免每次请求重算哈希。
// 用途在 handleHttp：下发 index.html 时把**非 js** 的自家资源改写成 "?v=<令牌>"，
// 带对令牌的请求回 immutable 长缓存；令牌对不上或没带 → 退回回源校验。
// js 单独一套（不带令牌、no-cache + 内容哈希 ETag）：理由见 rewriteAssetUrls 的注释。
const ASSET_TOKEN_CACHE = new Map();
function assetToken(fullPath) {
  const stat = fs.statSync(fullPath);
  const stamp = `${stat.size}:${Math.round(stat.mtimeMs)}`;
  const hit = ASSET_TOKEN_CACHE.get(fullPath);
  if (hit && hit.stamp === stamp) return hit.token;
  const token = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex').slice(0, 12);
  ASSET_TOKEN_CACHE.set(fullPath, { stamp, token });
  return token;
}

// 把 HTML 里"自家静态资源"的引用改成带内容哈希的 URL。只动以 / 开头、且没有查询串的路径：
// 外链（http(s):// 或 //cdn）与已经带 ?v= 的原样保留；目标文件不存在也原样保留
// （让正常路径去报 404，别在改写阶段把它吃掉）。
//
// **js 不在内**（2026-10-01，ui/ 转 ES module 之后）：浏览器按 URL 认模块 ——
// index.html 里带 ?v= 的 /core/dom.js，与模块内相对 import（./dom.js）解析出的
// /core/dom.js（相对路径解析不受父 URL 查询串影响），是两个不同的 URL，会各自求值一次，
// 于是同一份 state 变成两份实例（页面看着正常、状态不共享，极难查）。
// 所以 js 一律不带版本令牌、走 no-cache + 内容哈希 ETag 回源校验（真 304 仍然生效）；
// css/svg/png 不是模块，继续用 ?v= 换 immutable 长缓存。
const URL_TOKENIZED = new Set(['.css', '.svg', '.png']);
function rewriteAssetUrls(html) {
  return html.replace(/(\s(?:src|href))="(\/[^"?#]+\.(?:css|svg|png))"/g, (whole, attr, urlPath) => {
    const target = path.join(UI_DIR, ...urlPath.slice(1).split('/'));
    const rel = path.relative(UI_DIR, target);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return whole;
    try {
      return `${attr}="${urlPath}?v=${assetToken(target)}"`;
    } catch {
      return whole;
    }
  });
}

export {
  PKG, UI_DIR, URL_TOKENIZED, assetToken, rewriteAssetUrls
};
