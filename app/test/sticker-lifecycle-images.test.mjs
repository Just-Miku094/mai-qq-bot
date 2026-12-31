import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-images-'));
process.env.QQ_AGENT_DATA_DIR = root;
// 只替换本模块直接调用的网络、指纹及模型边界，测试运行完整的 judgeImage 和素材提交。
const io = globalThis.stickerFixture = {};
const stubs = new Map([
  [new URL('../src/llm/safe-fetch.js', import.meta.url).href, ['safeFetchBinary', 'validateImageUrl']],
  [new URL('../src/llm/llm.js', import.meta.url).href, ['chatCompletionWithRetry']],
  [new URL('../src/onebot/sticker-similarity.js', import.meta.url).href, ['fingerprintImage']]
]);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (!context.parentURL?.endsWith('/onebot/sticker-manager.js')) return next(name, context);
    const target = next(name, context);
    const methods = stubs.get(target.url);
    if (!methods) return target;
    const code = [`export * from '${target.url}'`, ...methods.map(method =>
      `export const ${method} = (...args) => globalThis.stickerFixture.${method}(...args)`)];
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(code.join(';\n')) };
  }
});
const { StickerManager } = await import('../src/onebot/sticker-manager.js');
hooks.deregister();
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const hash = crypto.createHash('md5').update(png).digest('hex').toUpperCase();
const url = 'https://example.invalid/image?fileid=fixture';
const msg = mid => ({ mid, senderId: '8', media: [{ kind: 'image', url }] });
const chat = 'group:1';
const tick = () => new Promise(resolve => setImmediate(resolve));
const readDay = () => JSON.parse(fs.readFileSync(path.join(root, 'sticker-sightings.json'))).dayCount || 0;
const picked = save => ({ message: { content: JSON.stringify({ save }) } });
const actions = [];
const calls = [];
const bot = { selfId: '9', call() { actions.push('protocol'); throw new Error('unexpected protocol request'); } };
const stages = ['validateImageUrl', 'safeFetchBinary', 'fingerprintImage', 'chatCompletionWithRetry'];

beforeEach(() => {
  calls.length = 0;
  actions.length = 0;
  for (const file of fs.readdirSync(root).filter(f => /^sticker/.test(f))) {
    fs.rmSync(path.join(root, file), { recursive: true, force: true });
  }
  updateConfig({ sticker: { ...DEFAULT_CONFIG.sticker, enabled: true, collectEnabled: true,
    autoCollect: true, autoCollectMinSeen: 2, saveToQqFavorites: false } });
  const answers = [url, { buffer: png }, null, picked(true)];
  for (const [i, stage] of stages.entries()) io[stage] = (...args) => {
    calls.push({ stage, args });
    return answers[i];
  };
});
after(() => {
  delete globalThis.stickerFixture;
  fs.rmSync(root, { recursive: true, force: true });
});

for (const [index, stage] of stages.entries()) {
  test('recall cuts off a stuck ' + stage + ' and late work cannot write the judge cache', async () => {
    const gate = Promise.withResolvers();
    const stop = new AbortController();
    const scope = { signal: stop.signal, account: '9', current: () => !stop.signal.aborted };
    const m = new StickerManager(bot);
    let signal;
    io[stage] = (...args) => {
      calls.push({ stage, args });
      signal = [args[1]?.signal, args[2], args[1], args[0]?.signal][index];
      return gate.promise;
    };
    await m.autoCollect(chat, msg(1), scope);
    const run = m.autoCollect(chat, msg(2), scope);
    await tick();
    stop.abort();
    await run;
    assert.equal(signal.aborted, true);
    // 缺失模型格式本来会触发追问，已经取消时不允许补问。
    gate.resolve([url, { buffer: png }, null, {}][index]);
    await tick();
    assert.deepEqual(calls.map(c => c.stage), stages.slice(0, index + 1));
    assert.deepEqual([m.judging.size, m.declined.size, m.entries.length, actions.length, readDay()], [0, 0, 0, 0, 0]);
    assert.equal(fs.existsSync(path.join(root, 'sticker-judge-cache.json')), false);
  });
}

test('successful judgment passes one 90 s signal, uses the 4 MiB cap and reuses its bytes', async () => {
  const m = new StickerManager(bot);
  await m.autoCollect(chat, msg(1));
  const saved = await m.autoCollect(chat, msg(2));
  assert.deepEqual(calls.map(c => c.stage), stages);
  const signal = calls[0].args[1].signal;
  assert.equal(signal.aborted, false);
  assert.equal(calls[1].args[1], 4 * 1024 * 1024);
  assert.equal(calls[1].args[2], signal);
  assert.equal(calls[2].args[1], signal);
  assert.equal(calls[3].args[0].signal, signal);
  assert.equal(saved.md5, hash);
  assert.deepEqual(fs.readFileSync(path.join(root, saved.localFile)), png);
  assert.deepEqual([actions.length, readDay(), m.collectQuota.snapshot().globalUsed], [0, 1, 1]);
});

test('local 8 MiB download is cancellable and cannot overwrite a concurrent manual save of the same ID', async () => {
  const m = new StickerManager(bot);
  const gate = Promise.withResolvers();
  const stop = new AbortController();
  const options = { automatic: true, chatKey: chat, account: '9', url, signal: stop.signal,
    verdict: { save: true, contentMd5: hash } };
  let signal;
  const download = io.safeFetchBinary;
  io.safeFetchBinary = (...args) => {
    calls.push({ stage: 'local', args });
    signal = args[2];
    return gate.promise;
  };
  const run = m.collect(1, options);
  await tick();
  assert.equal(calls[1].args[1], 8 * 1024 * 1024);
  io.safeFetchBinary = download;
  const manual = await m.collect(1, { url, chatKey: 'group:2' });
  stop.abort();
  await run;
  assert.equal(signal.aborted, true);
  gate.resolve({ buffer: png });
  await tick();
  assert.deepEqual([m.entries.length, m.collectQuota.snapshot().globalUsed, readDay()], [1, 1, 0]);
  assert.deepEqual(fs.readFileSync(path.join(root, manual.localFile)), png);
});

test('same message ID, different images and two chats never overwrite the first local commit', async () => {
  const m = new StickerManager(bot);
  const gate = Promise.withResolvers();
  io.safeFetchBinary = () => gate.promise;
  const run = m.collect(1, { automatic: true, chatKey: chat, url,
    verdict: { save: true, contentMd5: hash } });
  await tick();
  const other = Buffer.concat([png, Buffer.of(7)]);
  io.safeFetchBinary = () => ({ buffer: other });
  const manual = await m.collect(1, { url, chatKey: 'group:2' });
  gate.resolve({ buffer: png });
  await run;
  assert.deepEqual([m.entries.length, m.collectQuota.snapshot().globalUsed, readDay()], [1, 1, 0]);
  assert.deepEqual(fs.readFileSync(path.join(root, manual.localFile)), other);
});


const indexedKey = '9:' + hash;
const indexedMessage = mid => ({ ...msg(mid), media: [{ ...msg(mid).media[0], file: hash + '.png' }] });
const indexedRemote = [{ emoji_id: '17', md5: hash, url }];
function indexedFixture(state, { account = '9', enabled = true, hidden = false, list = indexedRemote } = {}) {
  updateConfig({ sticker: { ...DEFAULT_CONFIG.sticker, enabled: true, collectEnabled: true,
    autoCollect: true, autoCollectMinSeen: 2, saveToQqFavorites: enabled } });
  const adapter = { selfId: account, call(action) { actions.push(action); return list; } };
  const m = new StickerManager(adapter);
  m.entries = [{ source: 'qq', id: '17', md5: hash, url, hidden, localNote: 'keep' }];
  if (state) m.collectionReceipts.save(indexedKey, ['pending', 'unknown'].includes(state)
    ? { state } : { state, emojiId: '17' });
  return m;
}

for (const state of ['pending', 'unknown', 'added', 'partial']) {
  test('indexed automatic image resumes ' + state + ' only after a distinct sighting', async () => {
    const m = indexedFixture(state);
    await m.autoCollect(chat, indexedMessage(1));
    await m.autoCollect(chat, indexedMessage(1));
    assert.deepEqual(actions, []);
    const saved = await m.autoCollect(chat, indexedMessage(2));
    assert.equal(saved?.collectionState, 'complete');
    await m.autoCollect(chat, indexedMessage(3));
    assert.deepEqual(actions, Array(['pending', 'unknown'].includes(state) ? 2 : 1).fill('fetch_custom_face_detail'));
    assert.equal(m.peek('17').localNote, 'keep');
    assert.deepEqual([calls.length, readDay(), m.collectQuota.snapshot().globalUsed, m.saving.size], [0, 0, 0, 0]);
  });
}

test('an indexed image behind a new URL resumes by downloaded hash without a negative cache', async () => {
  const m = indexedFixture('unknown');
  await m.autoCollect(chat, msg(1));
  const saved = await m.autoCollect(chat, msg(2));
  assert.equal(saved?.collectionState, 'complete');
  assert.deepEqual(calls.map(c => c.stage), stages.slice(0, 2));
  assert.deepEqual(actions, ['fetch_custom_face_detail', 'fetch_custom_face_detail']);
  assert.equal(m.peek('17').localNote, 'keep');
  assert.deepEqual([m.declined.size, readDay(), m.collectQuota.snapshot().globalUsed], [0, 0, 0]);
});

test('automatic recovery ignores another account, disabled favorites, hidden and settled entries', async () => {
  for (const [state, options] of [['unknown', { account: '10' }], ['unknown', { enabled: false }],
    ['unknown', { hidden: true }], ['complete'], ['rejected']]) {
    const m = indexedFixture(state, options);
    for (const mid of [1, 2]) await m.autoCollect(chat, indexedMessage(mid));
    assert.equal(m.collectionReceipts.records[indexedKey].state, state);
  }
  assert.deepEqual([calls.length, actions.length], [0, 0]);
});

test('an indexed unresolved favorite cannot be confirmed by local data or a late response', async () => {
  const m = indexedFixture('unknown', { list: [] });
  for (const mid of [1, 2, 2]) await m.autoCollect(chat, indexedMessage(mid));
  assert.equal(m.collectionReceipts.records[indexedKey].state, 'unknown');
  const gate = Promise.withResolvers();
  const stop = new AbortController();
  m.onebot.call = action => { actions.push(action); return gate.promise; };
  const run = m.autoCollect(chat, indexedMessage(3), { signal: stop.signal });
  await tick();
  await m.autoCollect('group:2', indexedMessage(4));
  await m.autoCollect('group:2', indexedMessage(5));
  stop.abort();
  await run;
  gate.resolve(indexedRemote);
  await tick();
  assert.deepEqual(actions, ['fetch_custom_face_detail', 'fetch_custom_face_detail']);
  assert.equal(m.collectionReceipts.records[indexedKey].state, 'unknown');
  assert.deepEqual([m.saving.size, readDay(), m.collectQuota.snapshot().globalUsed], [0, 0, 0]);
});
