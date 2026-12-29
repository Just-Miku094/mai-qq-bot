// 与 render-test 一样按清单装入到 app.js 为止，仅运行设置页，不启动应用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { DEFAULT_CONFIG } from '../../src/core/config-defaults.js';
import { toClassicScript } from './ui-module-source.mjs';

let Window;
try {
  ({ Window } = await import('happy-dom'));
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes("package 'happy-dom'")) throw error;
}
export const settingsDom = { skip: Window ? false : 'happy-dom 未安装（--omit=dev）' };

const readUi = file => fs.readFileSync(new URL('../../ui/' + file, import.meta.url), 'utf8');
const html = readUi('index.html');
const files = [...html.matchAll(/<script\b[^>]*\bsrc="\/([^"]+)"/g)].map(m => m[1]);
const last = files.indexOf('app.js');
assert.ok(last > 0);
const scripts = files.slice(0, last + 1).map(file =>
  new vm.Script(toClassicScript(readUi(file), file), { filename: file }));

export function settingsPage(t, section = 'messageTypes') {
  const window = new Window({
    width: 1280, url: 'https://settings.invalid/',
    settings: { enableImageFileLoading: false, disableJavaScriptFileLoading: true, enableCSSFileLoading: false }
  });
  const doc = window.document;
  const errors = [];
  t.after(async () => {
    await window.happyDOM.abort();
    assert.deepEqual(errors, []);
  });
  window.addEventListener('error', event => errors.push(event.error?.name || 'page error'));
  window.fetch = async () => { errors.push('unexpected fetch'); throw new Error('禁止联网'); };
  window.structuredClone = structuredClone;
  Object.defineProperty(doc, 'readyState', { value: 'interactive', configurable: true });
  doc.write(html.replace(/<script[^>]*>[^]*?<\/script>/g, ''));
  const ctx = vm.createContext(window);
  for (const script of scripts) script.runInContext(ctx);
  doc.removeEventListener('DOMContentLoaded', window.init);
  const state = vm.runInContext('state', ctx);
  const config = structuredClone(DEFAULT_CONFIG);
  Object.assign(state, { config, providers: [], settingsDirty: false, settingsQuery: '', tab: 'settings' });
  window.api = async (_path, options = {}) => {
    if (options.method && options.method !== 'GET') errors.push('unexpected write');
    return {};
  };
  const $ = selector => doc.querySelector(selector);
  const $$ = selector => Array.from(doc.querySelectorAll(selector));
  const field = id => {
    const nodes = $$('#settings-form #' + id);
    assert.equal(nodes.length, 1, id);
    return nodes[0];
  };
  const input = (id, value) => {
    const el = field(id);
    el.value = String(value);
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
    return el;
  };
  const render = key => {
    state.settingsSection = key;
    state.settingsDirty = false;
    window.renderSettingsImpl();
    assert.equal($('#settings-form').dataset.section, key);
  };
  const collect = () => {
    const draft = window.collectConfigDraft();
    assert.equal(draft.section, state.settingsSection || 'api');
    return draft;
  };
  const patch = () => JSON.parse(JSON.stringify(collect().patch));
  const clickSection = async (key, name) => {
    const entry = $('#settings-sidebar [data-section="' + key + '"]');
    assert.ok(entry, key);
    if (name) assert.equal(entry.textContent, name);
    entry.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.settingsSection, key);
    assert.equal($('#settings-form').dataset.section, key);
  };
  render(section);
  return { window, doc, state, config, $, $$, field, input, render, collect, patch, clickSection };
}
