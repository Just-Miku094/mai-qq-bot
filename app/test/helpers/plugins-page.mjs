// 仅给插件页提供真实 DOM 和可控接口。与旧 UI 冒烟相同，按 index.html 次序执行去掉模块声明的脚本。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { toClassicScript } from './ui-module-source.mjs';

let Window;
try {
  ({ Window } = await import('happy-dom'));
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes("package 'happy-dom'")) throw error;
}
export const pluginDom = { skip: Window ? false : 'happy-dom 未安装（--omit=dev）' };

export function pluginIndex() {
  return {
    plugins: ['alpha', 'beta'].map(id => ({
      id, name: id.toUpperCase(), version: '2.0.0', category: 'tools', tags: ['sample']
    })),
    sources: [], skipped: []
  };
}

const readUi = file => fs.readFileSync(new URL(`../../ui/${file}`, import.meta.url), 'utf8');
const files = [...readUi('index.html').matchAll(/<script\b[^>]*\bsrc="\/([^"]+)"/g)]
  .map(match => match[1])
  .filter(file => /^(core\/(icons|dom|format)|pages\/plugins?([-/].+)?)\.js$/.test(file));

export async function pluginPage(t, {
  width = 900, state = { plugins: [] }, index = pluginIndex(), pending = [],
  api, confirm = async () => false
} = {}) {
  const window = new Window({
    width,
    settings: { enableImageFileLoading: false, disableJavaScriptFileLoading: true, enableCSSFileLoading: false }
  });
  const errors = [];
  t.after(async () => {
    await window.happyDOM.abort();
    assert.deepEqual(errors, []);
  });
  window.addEventListener('error', event => errors.push(String(event.error ?? event.message)));
  const doc = window.document;
  doc.body.innerHTML = '<section id="view-plugins" class="active"><div id="plugins-page"></div></section>';
  const calls = [];
  const $ = selector => doc.querySelector(selector);
  const $$ = selector => Array.from(doc.querySelectorAll(selector));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const click = async selector => {
    const node = $(selector);
    assert.ok(node, selector);
    node.click();
    await settle();
  };
  const pop = value => window.dispatchEvent(new window.PopStateEvent('popstate', { state: value }));
  window.askForConfirmation = confirm;
  window.fetch = () => { throw new Error('插件页夹具禁止联网'); };
  window.api = async (path, options = {}) => {
    calls.push({ path, method: options.method || 'GET', body: options.body && JSON.parse(options.body) });
    const result = await api?.(path, options);
    if (result !== undefined) return result;
    if (path === '/api/plugins') return state;
    if (path === '/api/plugins/index') return index;
    if (path === '/api/plugins/pending') return { pending };
    return {};
  };

  const ctx = vm.createContext(window);
  for (const file of files) {
    new vm.Script(toClassicScript(readUi(file), file), { filename: file }).runInContext(ctx);
  }
  const page = vm.runInContext('({ renderPluginsPage, loadPluginsPage, refreshPlugins, bindPluginsSection, capText })', ctx);
  await page.loadPluginsPage();
  await settle();
  return { page, $, $$, window, calls, settle, click, pop };
}
