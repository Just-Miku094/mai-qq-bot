// Use render-test's classic VM and element stubs. Each run has fresh elements,
// its own listener map, and fake I/O. Nothing from the live console is read.
import assert from 'node:assert/strict';
import vm from 'node:vm';

const turn = () => new Promise(resolve => setImmediate(resolve));
const click = async (el, type = 'click') => {
  const handlers = el._listeners?.[type] || [];
  assert.equal(handlers.length, 1, el.id + ' ' + type);
  return handlers[0]({ currentTarget: el, target: el });
};

async function selectArchive(w, overlay) {
  const input = overlay.querySelector('#sticker-batch-files');
  // One deflated entry called item.png containing the five bytes of "image".
  const zip = Buffer.from('UEsDBBQAAAAIAFIYnV1fBD3FBwAAAAUAAAAIAAAAaXRlbS5wbmfLzE1MTwUAUEsBAhQDFAAAAAgAUhidXV8EPcUHAAAABQAAAAgAAAAAAAAAAAAAAIABAAAAAGl0ZW0ucG5nUEsFBgAAAAABAAEANgAAAC0AAAAAAA==', 'base64');
  input.files = [{ name: 'test.zip', size: zip.length, arrayBuffer: async () => Uint8Array.from(zip).buffer }];
  const progress = overlay.querySelector('#sticker-batch-progress-text');
  await click(input, 'change');
  await turn();
  assert.match(progress.textContent, /不支持解压 ZIP/);
  const methods = [];
  // Keep the production parser and replace only the deflate stream.
  w.DecompressionStream = class {
    constructor(format) { methods.push(format); }
    readable = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('image')); c.close(); } });
    writable = new WritableStream();
  };
  await click(input, 'change');
  await turn();
  assert.deepEqual(methods, ['deflate-raw']);
  assert.equal(progress.textContent, '已读取 1 张图片');
  const submit = overlay.querySelector('#sticker-batch-import');
  assert.equal(submit.disabled, true);
  const calls = [];
  w.api = async (path, options) => {
    calls.push([path, options.method, JSON.parse(options.body)]);
    return { metadata: { desc: 'checked' } };
  };
  await click(overlay.querySelector('#sticker-batch-analyze'));
  assert.deepEqual(calls, [['/api/assets/stickers/analyze', 'POST', { imageDataUrl: 'data:image/png;base64,aW1hZ2U=' }]]);
  assert.equal(progress.textContent, '分析中 1/1');
  assert.equal(submit.disabled, false);
  return submit;
}

async function saveOne(w, state, kind, route, method) {
  const identity = kind === 'identities' || kind === 'memory';
  const overview = {}, detail = {};
  Object.assign(state, { tab: identity ? 'identity' : 'assets', assetOverview: overview, assetDetail: detail });
  const entry = { id: 'a/b', userId: '2', chatKey: 'group:1', content: 'test' };
  if (kind === 'admit') w.openSlangAdmissionEditor(entry);
  else if (kind === 'batch') w.openStickerBatchImport();
  else w.openAssetEditor(kind, entry);
  const overlay = w.document.body.children.at(-1);
  // The stub maps selectors to elements, but does not parse id attributes.
  const buttonId = kind === 'admit' ? 'slang-admit-save' : kind === 'batch' ? 'sticker-batch-import' : 'asset-editor-save';
  assert.ok(overlay.innerHTML.includes('id="' + buttonId + '"'), kind);
  const submit = kind === 'batch' ? await selectArchive(w, overlay) : overlay.querySelector('#' + buttonId);
  const request = Promise.withResolvers(), refresh = Promise.withResolvers();
  const calls = [], events = [];
  w.loadAssetObservatory = () => { events.push(['assets', overlay.dataset.closing]); return refresh.promise; };
  w.loadIdentityFeaturePage = () => { events.push(['identity', overlay.dataset.closing]); return refresh.promise; };
  w.scrollTo = (x, y) => events.push([x, y]);
  w.api = (path, options) => {
    calls.push([path, options.method, state.assetWriteInFlight]);
    if (kind === 'batch') calls.push(JSON.parse(options.body).desc);
    return request.promise;
  };
  const pending = click(submit);
  await turn();
  const expected = [[route, method, 1]];
  if (kind === 'batch') expected.push('checked');
  assert.deepEqual(calls, expected, kind);
  assert.equal(state.assetWriteInFlight, 1, kind);
  assert.deepEqual(events, []);
  request.resolve({});
  await turn();
  assert.equal(state.assetWriteInFlight, 1, '重拉完成前仍须拦在途回声 ' + kind);
  assert.deepEqual(events, [[state.tab, '1']]);
  assert.equal(state.assetOverview, identity ? null : overview);
  assert.equal(state.assetDetail, identity ? null : detail);
  refresh.resolve();
  await pending;
  assert.equal(state.assetWriteInFlight, 0);
  assert.deepEqual(events, identity ? [['identity', '1']] : [['assets', '1'], [0, 91]]);
  if (kind === 'batch') assert.equal(overlay.querySelector('#sticker-batch-progress').value, 1);
}

async function bulkAndDelete(w, state) {
  const calls = [], alerts = [];
  w.alert = text => alerts.push(text);
  w.askForConfirmation = async () => true;
  const first = Promise.withResolvers();
  w.api = async (path, options) => {
    calls.push([path, options.method, JSON.parse(options.body), state.assetWriteInFlight]);
    if (calls.length === 1 && options.method === 'POST') return first.promise;
    return { metadata: { desc: 'new' } };
  };
  const ids = ['a/1', 'a/2'];
  Object.assign(state, {
    tab: 'assets', assetKind: 'stickers', assetDetail: { entries: ids.map(id => ({ id })) },
    assetStickerSelectMode: true, assetStickerSelectedIds: ids
  });
  w.loadAssetObservatory = async () => {
    calls.push(['refresh', state.assetWriteInFlight, state.assetStickerSelectedIds.length]);
  };
  w.renderAssetObservatory();
  const $ = w.document.querySelector;
  const html = $('#asset-page').innerHTML;
  assert.ok(html.includes('id="asset-sticker-bulk-delete"') && html.includes('id="asset-sticker-bulk-analyze"'));
  const pending = click($('#asset-sticker-bulk-analyze'));
  await turn();
  assert.equal(calls.length, 1);
  assert.equal(state.assetWriteInFlight, 1);
  first.reject(new Error('fixture'));
  await pending;
  assert.deepEqual(calls.splice(0), [
    ['/api/assets/stickers/analyze', 'POST', { stickerId: 'a/1' }, 1],
    ['/api/assets/stickers/analyze', 'POST', { stickerId: 'a/2' }, 1],
    ['/api/assets/stickers/a%2F2', 'PUT', { desc: 'new' }, 1],
    ['refresh', 0, 0]
  ]);
  assert.equal($('#asset-sticker-bulk-progress').value, 2);
  assert.match(alerts.shift(), /1 项成功，1 项失败/);
  state.assetStickerSelectedIds = ids;
  await click($('#asset-sticker-bulk-delete'));
  assert.deepEqual(calls, [
    ['/api/assets/stickers/a%2F1', 'DELETE', { confirm: true }, 1],
    ['/api/assets/stickers/a%2F2', 'DELETE', { confirm: true }, 1],
    ['refresh', 0, 0]
  ]);
  // Identical values here make clearing by key (instead of by reference) observable.
  const deletes = [];
  w.api = () => {
    const gate = Promise.withResolvers();
    deletes.push(gate);
    return gate.promise;
  };
  const remove = () => w.deleteAsset('stickers', { id: 'a/1' }, { remove() {} });
  const old = remove();
  await turn();
  const a = state.assetDeleteInFlight;
  assert.deepEqual({ ...a }, { kind: 'stickers', id: 'a/1' });
  const next = remove();
  await turn();
  const b = state.assetDeleteInFlight;
  assert.notEqual(a, b);
  assert.deepEqual(a, b);
  deletes[0].resolve({});
  await old;
  assert.equal(state.assetDeleteInFlight, b);
  deletes[1].reject(new Error('fixture'));
  await next;
  assert.equal(state.assetDeleteInFlight, null);
  assert.deepEqual(alerts, ['删除失败：fixture']);
}

export async function verifyAssetWrites({ sandbox, makeEl, load }) {
  const nodes = new Map();
  const document = {
    ...sandbox.document, body: makeEl('body'),
    querySelector: key => {
      if (!nodes.has(key)) nodes.set(key, makeEl(key));
      return nodes.get(key);
    }
  };
  const w = vm.createContext({
    ...sandbox, document, scrollY: 91, TextDecoder, File, Blob,
    URL: { createObjectURL: () => 'blob:fixture', revokeObjectURL() {} },
    FileReader: class {
      readAsDataURL(file) {
        assert.equal(file.name, 'item.png');
        this.result = 'data:image/png;base64,aW1hZ2U=';
        this.onload();
      }
    },
    setTimeout() {}, setInterval() {}, requestAnimationFrame() {},
    alert(text) { throw new Error(text); }
  });
  w.window = w.globalThis = w;
  load(w);
  const state = vm.runInContext('state', w);
  for (const [kind, route, method] of [
    ['admit', '/api/slang-pilot/discoveries/a%2Fb/admission-decision', 'POST'],
    ['stickers', '/api/assets/stickers/a%2Fb', 'PUT'],
    ['slang', '/api/assets/slang/a%2Fb', 'PUT'],
    ['identities', '/api/assets/identities/2', 'PUT'],
    ['memory', '/api/assets/memory', 'PUT'],
    ['batch', '/api/assets/stickers', 'POST']
  ]) await saveOne(w, state, kind, route, method);
  await bulkAndDelete(w, state);
}
