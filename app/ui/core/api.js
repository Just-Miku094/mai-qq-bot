// 控制台未登录时不要发送占位凭据，避免把启动期探测记成登录失败。
import { $ } from './dom.js';

// 地址栏带 ?token=（快捷方式/脚本免输令牌）时，在模块求值期就把它记下来。
// app.js 的自动登录是"POST /api/login 拿到 Cookie 再继续启动"，但启动期的第一批 API
// 请求可能比这次往返更早发出——远程/隧道链路上登录慢，那些请求先吃一个 401，登录框
// 就被弹了出来，而登录成功后旧实现也不会把它关掉。这里捕获后直接带上令牌，
// 第一批请求从一开始就是已认证的。它只活在模块闭包里（不写 localStorage、不暴露到
// window），刷新即失效；登录成功后地址栏里的明文仍会被 app.js 抹掉。
const BOOT_TOKEN = (() => {
  try { return new URL(location.href).searchParams.get('token') || ''; } catch { return ''; }
})();

// Keep the form revision with its own GET result. A background refresh can never
// silently rebase a draft that belongs to another snapshot.
const configRevisions = new WeakMap();
function configRevision(config) {
  return configRevisions.get(config) || '';
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    // headers 必须排在 `...options` **之后**：放前面的话调用方只要传一次 headers，
    // 整个对象就被顶掉，x-console-token 跟着丢（2026-10-01 审查，属埋雷）。
    headers: {
      'content-type': 'application/json',
      ...(BOOT_TOKEN ? { 'x-console-token': BOOT_TOKEN } : {}),
      ...(options.headers || {})
    }
  });
  if (res.status === 304 && options.headers?.['if-none-match']) return { unchanged: true };
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    const dialog = $('#console-login');
    if (dialog && !dialog.open) dialog.showModal();
    $('#loading-overlay')?.classList.add('hidden');
  }
  if (!res.ok) {
    const error = new Error(data.error || `HTTP ${res.status}`);
    error.status = res.status;
    error.code = data.code || '';
    error.data = data;
    throw error;
  }
  if (path === '/api/config' || path === '/api/config/reload') {
    const cfg = options.method === 'POST' ? data?.config : data;
    const revision = res.headers?.get?.('X-Config-Revision');
    if (cfg && typeof cfg === 'object' && revision) configRevisions.set(cfg, revision);
  }
  return data;
}


export { api, configRevision };
