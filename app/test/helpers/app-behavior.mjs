// Load the application in index order, without booting the optional extensions.
// The state, DOM, hooks and listeners belong to this VM only.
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
export const appDom = { skip: Window ? false : 'happy-dom 未安装（--omit=dev）' };

const readUi = file => fs.readFileSync(new URL('../../ui/' + file, import.meta.url), 'utf8');
const html = readUi('index.html');
const files = [...html.matchAll(/<script\b[^>]*\bsrc="\/([^"]+)"/g)].map(m => m[1]);
const end = files.indexOf('app.js');
assert.ok(end > 0);
const scripts = files.slice(0, end + 1).map(file =>
  new vm.Script(toClassicScript(readUi(file), file), { filename: file }));

export function appPage(t) {
  const w = new Window({
    width: 1280, url: 'https://console.invalid/',
    settings: { enableImageFileLoading: false, disableJavaScriptFileLoading: true, enableCSSFileLoading: false }
  });
  const doc = w.document;
  const errors = [];
  t.after(async () => {
    await w.happyDOM.abort();
    assert.deepEqual(errors, []);
  });
  w.addEventListener('error', ev => errors.push(ev.error?.name || 'page error'));
  const forbidden = () => { errors.push('unexpected request'); throw new Error('禁止联网'); };
  w.fetch = async () => forbidden();
  w.EventSource = class {
    constructor() { forbidden(); }
  };
  w.structuredClone = structuredClone;
  Object.defineProperty(doc, 'readyState', { value: 'interactive', configurable: true });
  doc.write(html.replace(/<script[^>]*>[^]*?<\/script>/g, ''));
  // Never let a background poll, animation or transition survive this test.
  let ticket = 0;
  w.setTimeout = w.setInterval = w.requestAnimationFrame = () => ++ticket;
  w.clearTimeout = w.clearInterval = w.cancelAnimationFrame = () => {};
  const ctx = vm.createContext(w);
  for (const script of scripts) script.runInContext(ctx);
  doc.removeEventListener('DOMContentLoaded', w.init);
  const state = vm.runInContext('state', ctx);
  w.api = async () => forbidden();
  const $ = selector => doc.querySelector(selector);
  const $$ = selector => Array.from(doc.querySelectorAll(selector));
  // Run the actual startup and appearance replay with an isolated, incomplete
  // configuration. No background status calls or real event stream.
  async function start(ui = {}) {
    const config = { ui, runtime: { container: true }, api: {} };
    state.tab = 'settings';
    w.pollUntilReady = async () => true;
    w.refreshStatus = () => {};
    w.connectSSE = () => {};
    w.api = async (url, opts = {}) => {
      if (url === '/api/config' && !opts.method) return config;
      return forbidden();
    };
    await w.init();
    assert.equal(state.config, config);
  }
  return { w, doc, state, $, $$, start };
}
