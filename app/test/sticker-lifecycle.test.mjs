import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-life-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { StickerManager } = await import('../src/onebot/sticker-manager.js');
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const chat = 'group:1';
const png = (n = 0) => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, n]);
const hash = (data = png()) => crypto.createHash('md5').update(data).digest('hex').toUpperCase();
const msg = (mid, id = 'a') => ({ mid, senderId: '8', media: [{ kind: 'image', url: 'https://example.invalid/a?fileid=' + id }] });
const json = name => JSON.parse(fs.readFileSync(path.join(root, name + '.json')));
const day = () => json('sticker-sightings').dayCount || 0;
const tick = () => new Promise(resolve => setImmediate(resolve));

function settings(options = {}) {
  updateConfig({ sticker: { ...DEFAULT_CONFIG.sticker, enabled: true, collectEnabled: true, autoCollect: true,
    maxCollectPerHourPerChat: 4, maxCollectPerHour: 8, maxCollectPerDay: 6, autoCollectMinSeen: 2,
    saveToQqFavorites: true, ...options } });
}
beforeEach(() => {
  for (const file of fs.readdirSync(root).filter(f => /^sticker/.test(f))) {
    fs.rmSync(path.join(root, file), { recursive: true, force: true });
  }
  settings();
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function owner(account = '9') {
  const stop = new AbortController();
  const grace = new AbortController();
  return { account, signal: stop.signal, current: () => !stop.signal.aborted,
    deadlineSignal: grace.signal, cancel: () => stop.abort(), expire: () => grace.abort() };
}
function fixture(stub = {}) {
  const actions = [];
  const bot = { selfId: '9', call(action) {
    actions.push(action);
    return action === 'add_custom_face' ? { emoji_id: '1' } : [];
  }, ...stub };
  const m = new StickerManager(bot);
  const options = (scope = owner(), bytes = png(), chatKey = chat) => {
    const verdict = { save: true, contentMd5: hash(bytes) };
    m.judgedImages.set(verdict, { buffer: bytes });
    return { ...scope, automatic: true, chatKey, verdict, note: 'test', url: msg(1).media[0].url };
  };
  m.judgeImage = async () => options().verdict;
  return { m, actions, bot, options };
}

test('expired before first sighting leaves no record', async () => {
  const { m } = fixture();
  const scope = owner();
  scope.cancel();
  await m.autoCollect(chat, msg(1), scope);
  assert.equal(fs.existsSync(path.join(root, 'sticker-sightings.json')), false);
});

test('distinct accounts never combine sightings', async () => {
  const { m, bot, actions } = fixture();
  await m.autoCollect(chat, msg(1), owner());
  bot.selfId = '10';
  await m.autoCollect(chat, msg(2), owner('10'));
  assert.equal(actions.length, 0);
  assert.equal(day(), 0);
});

test('a late verdict after recall cannot submit or charge collection slots', async () => {
  const { m, actions, options } = fixture();
  const gate = Promise.withResolvers();
  const scope = owner();
  m.judgeImage = () => gate.promise;
  await m.autoCollect(chat, msg(1), scope);
  const run = m.autoCollect(chat, msg(2), scope);
  await tick();
  scope.cancel();
  gate.resolve(options().verdict);
  await run;
  assert.equal(actions.length, 0);
  assert.equal(day(), 0);
  assert.equal(m.collectQuota.snapshot().globalUsed, 0);
  assert.equal(m.judgeTimes.length, 1);
});

test('stop after submit allows only the confirmed receipt', async () => {
  const { m, bot, options } = fixture();
  const gate = Promise.withResolvers();
  const scope = owner();
  let adds = 0, syncs = 0;
  bot.call = action => {
    if (action === 'add_custom_face') { adds++; return gate.promise; }
    if (adds) syncs++;
    return [];
  };
  const run = m.collect(1, options(scope));
  await tick();
  assert.equal(adds, 1);
  scope.cancel();
  gate.resolve({ emoji_id: '1' });
  await run;
  assert.equal(syncs, 0);
  assert.equal(json('sticker-collection-receipts').records['9:' + hash()].state, 'added');
  assert.equal(day(), 1);
  assert.equal(m.collectQuota.snapshot().globalUsed, 1);
});

const receipts = () => json('sticker-collection-receipts').records;
const key = '9:' + hash();
const fileList = () => fs.readdirSync(root, { recursive: true }).filter(f => /\.tmp$|^sticker-assets\//.test(f));
const slots = m => [m.collectQuota.snapshot().globalUsed, day(), m.saving.size];
const remote = (id = '1', md5 = hash()) => ({ emoji_id: id, md5, url: msg(id).media[0].url });

test('normal two sightings produce one charge, one remote write and one complete receipt', async () => {
  const { m, bot } = fixture();
  const list = [];
  const calls = [];
  bot.call = (method, params, ms, signal) => {
    assert.equal(signal.aborted, false);
    calls.push(ms);
    if (method === 'add_custom_face') { list.push(remote()); return { emoji_id: '1' }; }
    return list;
  };
  for (const mid of [1, 1, 2, 2, 3]) await m.autoCollect(chat, msg(mid), owner());
  assert.deepEqual(calls, [30000, 60000, 15000]);
  assert.equal(m.peek('1').localNote, '自动收藏');
  assert.equal(receipts()[key].state, 'complete');
  assert.deepEqual(slots(m), [1, 1, 0]);
});

test('seven-day sightings keep distinct messages, ignore legacy counters and expire at the boundary', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 1) });
  fs.writeFileSync(path.join(root, 'sticker-sightings.json'), JSON.stringify({
    items: { [chat + '|a']: { version: 2, events: [{ mid: 'old', at: Date.now() }] } }
  }));
  const { m } = fixture();
  const eligible = mid => m.collectionEligibility(chat, msg(mid).media[0], msg(mid));
  assert.equal(eligible(1).seen, 1);
  assert.equal(eligible('#1').fresh, false);
  t.mock.timers.tick(7 * 86400000 - 1);
  assert.equal(eligible(2).seen, 2);
  t.mock.timers.tick(1);
  assert.equal(eligible(3).seen, 2);
  assert.equal(fixture().m.collectionEligibility(chat, msg(3).media[0], msg(3)).fresh, false);
});

test('refresh cancellation abandons a stuck adapter without debiting judgment or retaining timers', async t => {
  const gate = Promise.withResolvers();
  const scope = owner();
  let refresh, judges = 0;
  const { m } = fixture({ getMsg(mid, signal) { refresh = signal; return gate.promise; } });
  const clear = t.mock.method(globalThis, 'clearTimeout');
  m.judgeImage = () => { judges++; };
  await m.autoCollect(chat, msg(1), scope);
  const run = m.autoCollect(chat, msg(2), scope);
  await tick();
  scope.cancel();
  await run;
  assert.equal(refresh.aborted, true);
  assert.ok(clear.mock.callCount());
  gate.reject(new Error('late'));
  await tick();
  assert.deepEqual([judges, m.judging.size, m.judgeTimes.length, m.declined.size], [0, 0, 0, 0]);
});

test('link lookup falls back at 20 s and a stuck judge is aborted at 90 s without retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  const { m } = fixture({ getMsg(mid, signal) { signals.push(signal); return new Promise(() => {}); } });
  m.judgeImage = ({ signal }) => { signals.push(signal); return new Promise(() => {}); };
  await m.autoCollect(chat, msg(1), owner());
  const run = m.autoCollect(chat, msg(2), owner());
  await tick();
  t.mock.timers.tick(19999);
  assert.equal(signals.length, 1);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(signals[0].aborted, true);
  assert.equal(signals.length, 2);
  t.mock.timers.tick(89999);
  assert.equal(signals[1].aborted, false);
  t.mock.timers.tick(1);
  await run;
  assert.equal(signals[1].aborted, true);
  assert.deepEqual([m.judgeFailStreak, m.declined.size, m.judging.size], [1, 0, 0]);
});

test('retryable failures wait 800 and 1600 ms, reacquire links and judge at most three times', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0, refreshes = 0;
  const { m } = fixture({ getMsg() { refreshes++; throw new Error('fallback'); } });
  m.judgeImage = () => {
    attempts++;
    if (attempts === 1) throw new Error('retry');
    return Promise.reject(new Error('retry'));
  };
  await m.autoCollect(chat, msg(1), owner());
  const run = m.autoCollect(chat, msg(2), owner());
  for (const [i, wait] of [800, 1600].entries()) {
    await tick();
    t.mock.timers.tick(wait - 1);
    await tick();
    assert.equal(attempts, i + 1);
    t.mock.timers.tick(1);
  }
  await run;
  assert.deepEqual([attempts, refreshes, m.judgeTimes.length], [3, 3, 1]);
});

test('cancellation during backoff, transport, format and size errors do not retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const { m } = fixture();
  for (const [i, error] of ['retry', 'timeout', '图片格式不支持', '响应体超过'].entries()) {
    const scope = owner();
    m.judgeImage = () => { attempts++; throw new Error(error); };
    await m.autoCollect(chat, msg(1, 'a' + i), scope);
    const run = m.autoCollect(chat, msg(2, 'a' + i), scope);
    await tick();
    if (!i) scope.cancel();
    await run;
    t.mock.timers.tick(6000);
  }
  assert.deepEqual([attempts, m.declined.size, m.judging.size], [4, 0, 0]);
});

test('cancelling one capacity waiter preserves a manual reader and refunds only that caller', async () => {
  const gate = Promise.withResolvers();
  let calls = 0, signal;
  const { m, options } = fixture({ call(action, params, ms, s) {
    calls++; signal = s;
    return gate.promise;
  } });
  const scope = owner();
  const run = m.collect(1, options(scope));
  const manual = m.qqFavoritesState();
  await tick();
  scope.cancel();
  await run;
  assert.deepEqual(slots(m), [0, 0, 0]);
  assert.equal(signal.aborted, false);
  gate.resolve(Array(500).fill({}));
  assert.equal((await manual).full, true);
  assert.equal((await m.qqFavoritesState()).count, 500);
  assert.equal(calls, 1);
});

test('capacity caches success 10 min or failure 60 s and times out after 30 s', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 1) });
  let n = 0, last;
  const { m } = fixture({ call(action, params, ms, signal) {
    last = signal;
    if (++n === 1) return Array(499).fill({});
    if (n === 2) throw new Error('offline');
    return new Promise(() => {});
  } });
  assert.equal((await m.qqFavoritesState()).full, false);
  t.mock.timers.tick(599999);
  await m.qqFavoritesState();
  assert.equal(n, 1);
  t.mock.timers.tick(1);
  await m.qqFavoritesState();
  t.mock.timers.tick(59999);
  await m.qqFavoritesState();
  assert.equal(n, 2);
  t.mock.timers.tick(1);
  const run = m.qqFavoritesState();
  await tick();
  t.mock.timers.tick(29999);
  assert.equal(last.aborted, false);
  t.mock.timers.tick(1);
  await run;
  assert.equal(n, 3);
  assert.equal(last.aborted, true);
});

test('sync is shared with manual reads, strong refreshes queue and ordinary reads cache for 60 s', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 1) });
  const gate = Promise.withResolvers();
  const scope = owner();
  let n = 0;
  const { m, options } = fixture({ call() { return ++n === 1 ? gate.promise : []; } });
  m.collectionReceipts.save(key, { state: 'unknown' });
  const run = m.collect(1, options(scope));
  await tick();
  const manual = m.sync();
  const force = m.sync(true);
  scope.cancel();
  await run;
  assert.equal(n, 1);
  gate.resolve([remote()]);
  await Promise.all([manual, force]);
  assert.equal(m.peek('1').md5, hash());
  assert.equal(receipts()[key].state, 'unknown');
  t.mock.timers.tick(59999);
  assert.equal((await m.sync()).fromCache, true);
  assert.equal(n, 2);
  t.mock.timers.tick(1);
  await m.sync();
  assert.equal(n, 3);
});

test('cancelled queued force never starts and cannot let later force overtake a manual read', async () => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const { m, options } = fixture({ call() { return ++calls === 1 ? gate.promise : []; } });
  m.collectionReceipts.save(key, { state: 'pending' });
  const manual = m.sync();
  const scope = owner();
  const run = m.collect(1, options(scope));
  await tick();
  scope.cancel();
  await run;
  const force = m.sync(true);
  await tick();
  assert.equal(calls, 1);
  gate.resolve([]);
  await Promise.all([manual, force]);
  assert.equal(calls, 2);
  assert.equal(receipts()[key].state, 'pending');
});

test('A to B to A replaces sync and capacity queues even if old calls never respond', async () => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const { m, bot } = fixture({ call() { return ++calls <= 2 ? gate.promise : []; } });
  const old = [m.sync(), m.qqFavoritesState()];
  await tick();
  bot.selfId = '10';
  await m.sync();
  bot.selfId = '9';
  await Promise.all([m.sync(), m.qqFavoritesState(), ...old]);
  gate.resolve(Array(500).fill(remote('late')));
  await tick();
  assert.equal((await m.qqFavoritesState()).count, 0);
  assert.equal(m.peek('late'), null);
  assert.equal(calls, 5);
});

test('queued cancellation releases only the waiter before a previous submitted request settles', async () => {
  const gate = Promise.withResolvers();
  let adds = 0;
  const { m, options } = fixture({ call(action) {
    if (action === 'add_custom_face') { adds++; return gate.promise; }
    return [];
  } });
  const first = owner(), second = owner();
  const submitted = m.collect(1, options(first));
  await tick();
  const queued = m.collect(2, options(second, png(1), 'group:2'));
  await tick();
  assert.deepEqual(slots(m), [2, 2, 2]);
  second.cancel();
  await queued;
  assert.deepEqual(slots(m), [1, 1, 1]);
  assert.equal(m.collectQuota.snapshot().chats['group:2'], undefined);
  first.cancel();
  first.expire();
  await submitted;
  gate.resolve({ emoji_id: 'late' });
  await tick();
  assert.deepEqual(slots(m), [1, 1, 0]);
  assert.equal(adds, 1);
  assert.deepEqual(Object.keys(receipts()), [key]);
  assert.equal(receipts()[key].state, 'unknown');
});

test('same image in two chats is charged once and unresolved requests remain unknown across restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let adds = 0;
  const gate = Promise.withResolvers();
  const bot = { call(action) {
    if (action === 'add_custom_face') { adds++; return gate.promise; }
    return [];
  } };
  const { m, options } = fixture(bot);
  const first = m.collect(1, options());
  await tick();
  assert.equal(await m.collect(2, options(owner(), png(), 'group:2')), null);
  t.mock.timers.tick(59999);
  assert.equal(receipts()[key].state, 'pending');
  t.mock.timers.tick(1);
  await first;
  assert.equal(receipts()[key].state, 'unknown');
  assert.deepEqual(slots(m), [1, 1, 0]);
  gate.reject(new Error('late'));
  const restarted = fixture(bot);
  settings({ saveToQqFavorites: false });
  await restarted.m.collect(3, restarted.options());
  assert.equal(receipts()[key].state, 'unknown');
  assert.equal(adds, 1);
  assert.deepEqual(slots(restarted.m), [0, 1, 0]);
  assert.equal(restarted.m.entries.length, 0);
});

test('same account reconnect does not accept a late reply from the old socket', async () => {
  const gate = Promise.withResolvers();
  const { m, bot, options } = fixture({ socket: {}, call(action) {
    if (action === 'add_custom_face') return gate.promise;
    return [];
  } });
  const run = m.collect(1, options());
  await tick();
  bot.socket = {};
  await m.sync();
  await run;
  gate.resolve({ emoji_id: '1' });
  await tick();
  assert.equal(receipts()[key].state, 'unknown');
  assert.deepEqual(slots(m), [1, 1, 0]);
  assert.equal(m.entries.length, 0);
});

test('only a definite protocol rejection allows a fresh submission and refunds both slots', async () => {
  let adds = 0;
  const { m, options } = fixture({ call(action) {
    if (action !== 'add_custom_face') return [];
    if (++adds === 1) throw Object.assign(new Error('denied'), { action, outcome: 'failed' });
    throw new Error('uncertain');
  } });
  await m.collect(1, options());
  assert.equal(receipts()[key].state, 'rejected');
  assert.deepEqual(slots(m), [0, 0, 0]);
  await m.collect(2, options());
  await m.collect(3, options());
  assert.equal(receipts()[key].state, 'unknown');
  assert.deepEqual(slots(m), [1, 1, 0]);
  assert.equal(adds, 2);
});

for (const state of ['pending', 'unknown', 'added', 'partial', 'complete']) {
  test('existing ' + state + ' receipt resumes only its outstanding work without a new charge', async () => {
    let syncs = 0, adds = 0;
    const { m, options } = fixture({ call(action) {
      if (action === 'add_custom_face') { adds++; return null; }
      syncs++;
      return [remote()];
    } });
    const needsSync = ['pending', 'unknown'].includes(state);
    m.collectionReceipts.save(key, needsSync ? { state } : { state, emojiId: '1' });
    const out = await m.collect(1, options());
    assert.equal(out.collectionState, 'complete');
    assert.equal(adds, 0);
    assert.equal(syncs, needsSync ? 2 : state === 'complete' ? 0 : 1);
    assert.equal(receipts()[key].state, 'complete');
    assert.equal(m.collectQuota.snapshot().globalUsed, 0);
    assert.equal(fs.existsSync(path.join(root, 'sticker-sightings.json')), false);
    if (state !== 'complete') assert.equal(m.peek('1').localNote, 'test');
  });
}

test('existing added receipt with a cancelled sync cannot annotate, index or mark complete', async () => {
  const gate = Promise.withResolvers();
  const { m, options } = fixture({ call() { return gate.promise; } });
  const scope = owner();
  let changes = 0;
  m.note = m.visualIndex.save = () => { changes++; };
  m.collectionReceipts.save(key, { state: 'added', emojiId: '1' });
  const run = m.collect(1, options(scope));
  await tick();
  scope.cancel();
  await run;
  gate.resolve([remote()]);
  await tick();
  assert.equal(receipts()[key].state, 'added');
  assert.deepEqual([changes, m.entries.length], [0, 0]);
});

test('outdated source after intent write never submits and releases both slots', async t => {
  const { m, actions, options } = fixture();
  const scope = owner();
  const save = m.collectionReceipts.save.bind(m.collectionReceipts);
  t.mock.method(m.collectionReceipts, 'save', (key, record) => {
    save(key, record);
    if (record.state === 'pending') scope.cancel();
  });
  await m.collect(1, options(scope));
  assert.equal(receipts()[key].state, 'rejected');
  assert.deepEqual(actions, ['fetch_custom_face_detail']);
  assert.deepEqual(slots(m), [0, 0, 0]);
});

test('cancellation after hourly reservation does not write the daily ledger', async t => {
  const { m, actions, options } = fixture();
  const scope = owner();
  const consume = m.collectQuota.tryConsume;
  t.mock.method(m.collectQuota, 'tryConsume', (...args) => {
    const result = consume(...args);
    scope.cancel();
    return result;
  });
  await m.collect(1, options(scope));
  assert.equal(actions.length, 0);
  assert.equal(m.collectQuota.snapshot().globalUsed, 0);
  assert.equal(fs.existsSync(path.join(root, 'sticker-sightings.json')), false);
});

test('refund for a cancelled reservation on the previous UTC day leaves the next day untouched', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 1, 23, 59, 59) });
  const { m, options } = fixture({ call() { return new Promise(() => {}); } });
  const scope = owner();
  const run = m.collect(1, options(scope));
  await tick();
  t.mock.timers.tick(1000);
  settings({ saveToQqFavorites: false });
  await m.collect(2, options(owner(), png(2)));
  scope.cancel();
  await run;
  assert.equal(json('sticker-sightings').day, '2026-12-02');
  assert.deepEqual(slots(m), [1, 1, 0]);
});

test('account changes do not reset global hourly or UTC day quotas', async () => {
  settings({ saveToQqFavorites: false, maxCollectPerHour: 1 });
  const { m, bot, options } = fixture();
  await m.collect(1, options());
  bot.selfId = '10';
  assert.equal(await m.collect(2, options(owner('10'), png(2), 'group:2')), null);
  assert.equal(m.collectPeek(Date.now(), 'group:2').scope, 'global');
  settings({ saveToQqFavorites: false, maxCollectPerDay: 1 });
  assert.equal(await m.collect(2, options(owner('10'), png(2), 'group:2')), null);
  assert.deepEqual(slots(m), [1, 1, 0]);
});

function onRename(t, name, hook) {
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === name) return hook(() => rename(from, to), from);
    return rename(from, to);
  });
}

for (const name of ['sticker-sightings.json', 'sticker-collection-receipts.json', 'collected_1.png', 'stickers.json']) {
  test('failed atomic write of ' + name + ' leaves no pending slot, asset, intent or temp file', async t => {
    const local = name === 'collected_1.png' || name === 'stickers.json';
    settings({ saveToQqFavorites: !local });
    const { m, options, actions } = fixture();
    onRename(t, name, () => { throw new Error('disk'); });
    await assert.rejects(m.collect(1, options()), /disk/);
    assert.equal(m.collectionReceipts.hasIntent(key), false);
    assert.equal(actions.includes('add_custom_face'), false);
    assert.equal(m.collectQuota.snapshot().globalUsed, 0);
    assert.equal(m.saving.size, 0);
    assert.equal(m.entries.length, 0);
    if (name !== 'sticker-sightings.json') assert.equal(day(), 0);
    assert.deepEqual(fileList(), []);
  });
}

test('failed confirmed receipt write keeps persisted pending state and never resubmits', async t => {
  const { m, options, actions } = fixture();
  onRename(t, 'sticker-collection-receipts.json', (rename, temp) => {
    if (JSON.parse(fs.readFileSync(temp)).records[key].state === 'added') throw new Error('disk');
    rename();
  });
  await assert.rejects(m.collect(1, options()), /disk/);
  assert.equal(m.collectionReceipts.records[key].state, 'pending');
  assert.equal(receipts()[key].state, 'pending');
  assert.deepEqual(slots(m), [1, 1, 0]);
  await m.collect(2, options());
  assert.equal(actions.filter(a => a === 'add_custom_face').length, 1);
  assert.deepEqual(fileList(), []);
});

test('QQ full uses local storage and a second group cannot overwrite the same message id', async () => {
  const { m, options } = fixture({ call() { return Array(500).fill({}); } });
  const saved = await m.collect(1, options());
  assert.equal(saved.id, 'collected_1');
  await m.collect(1, options(owner(), png(2), 'group:2'));
  assert.deepEqual(fs.readFileSync(path.join(root, saved.localFile)), png());
  assert.deepEqual(fileList(), [saved.localFile]);
  assert.deepEqual(slots(m), [1, 1, 0]);
  assert.equal(m.entries.length, 1);
  assert.equal(fixture().m.peek('collected_1').md5, hash());
});

test('an unindexed file of the same name cannot be overwritten or removed', async () => {
  settings({ saveToQqFavorites: false });
  const { m, options } = fixture();
  const file = path.join(root, 'sticker-assets', 'collected_1.png');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, png(9));
  await assert.rejects(m.collect(1, options()), /同名/);
  assert.deepEqual(fs.readFileSync(file), png(9));
  assert.deepEqual(slots(m), [0, 0, 0]);
});

test('recall immediately after file rename cleans up only the new asset and never indexes it', async t => {
  settings({ saveToQqFavorites: false });
  const { m, options } = fixture();
  const scope = owner();
  onRename(t, 'collected_1.png', rename => { rename(); scope.cancel(); });
  await m.collect(1, options(scope));
  assert.deepEqual(fileList(), []);
  assert.deepEqual(slots(m), [0, 0, 0]);
  assert.equal(m.entries.length, 0);
});

test('cancellation after durable local commit keeps both slots and skips the visual index', async t => {
  settings({ saveToQqFavorites: false });
  const { m, options } = fixture();
  const scope = owner();
  let changes = 0;
  m.visualIndex.save = () => { changes++; };
  onRename(t, 'stickers.json', rename => { rename(); scope.cancel(); });
  await m.collect(1, options(scope));
  assert.deepEqual(fileList(), ['sticker-assets/collected_1.png']);
  assert.deepEqual(slots(m), [1, 1, 0]);
  assert.equal(changes, 0);
  assert.equal(fixture().m.peek('collected_1').md5, hash());
});

test('metadata chmod failure after rename never deletes the file referenced by the durable index', async t => {
  settings({ saveToQqFavorites: false });
  const { m, options } = fixture();
  const chmod = fs.chmodSync;
  t.mock.method(fs, 'chmodSync', (file, mode) => {
    if (path.basename(file) === 'stickers.json') throw new Error('chmod');
    chmod(file, mode);
  });
  await assert.rejects(m.collect(1, options()), /chmod/);
  assert.deepEqual(fileList(), ['sticker-assets/collected_1.png']);
  assert.deepEqual(slots(m), [1, 1, 0]);
  assert.equal(fixture().m.peek('collected_1').md5, hash());
});

test('asset observer sees only the active account sync time', async () => {
  const { m, bot, actions } = fixture();
  assert.equal(m.syncedAt, 0);
  await m.sync();
  assert.ok(m.syncedAt > 0);
  bot.selfId = '10';
  assert.equal(m.syncedAt, 0);
  assert.equal(actions.length, 1);
});

test('an old local index cannot confirm an unknown receipt without fresh remote evidence', async () => {
  const { m, actions, options } = fixture();
  m.entries = [{ id: '1', source: 'qq', md5: hash() }];
  m.collectionReceipts.save(key, { state: 'unknown' });
  await m.collect(1, options());
  assert.deepEqual(actions, ['fetch_custom_face_detail']);
  assert.equal(receipts()[key].state, 'unknown');
  assert.equal(m.collectQuota.snapshot().globalUsed, 0);
});

test('ambiguous asynchronous acceptance retains the intent and charge', async () => {
  let adds = 0;
  const { m, options } = fixture({ call(action) {
    if (action !== 'add_custom_face') return [];
    adds++;
    throw Object.assign(new Error('ambiguous'), { action, outcome: 'failed', retcode: '1' });
  } });
  await m.collect(1, options());
  await m.collect(2, options());
  assert.equal(receipts()[key].state, 'unknown');
  assert.deepEqual(slots(m), [1, 1, 0]);
  assert.equal(adds, 1);
});

for (const [label, status, retcode, data] of [
  ['async', 'async', 1, { emoji_id: '1' }],
  ['accepted', 'ok', 1, { emoji_id: '1' }],
  ['rejected with receipt', 'failed', 100, { emoji_id: '1' }],
  ['contradictory failure', 'failed', 0, { emoji_id: '1' }],
  ['non-scalar', 'ok', 0, { emoji_id: { value: '1' } }],
  ['inconsistent identity', 'ok', 0, { emoji_id: '1', data: { emoji_id: '2' } }]
]) {
  test('ambiguous favorite envelope via HTTP stays charged and unresolved: ' + label, async t => {
    const { OneBotClient } = await import('../src/onebot/onebot.js');
    const client = new OneBotClient({ httpUrl: 'https://fixture.invalid' });
    let adds = 0;
    t.mock.method(globalThis, 'fetch', async url => {
      if (url.endsWith('/add_custom_face')) {
        adds++;
        return Response.json({ status, retcode, data });
      }
      assert.ok(url.endsWith('/fetch_custom_face_detail'));
      return Response.json({ status: 'async', retcode: 1, data: [remote()] });
    });
    const { m, options } = fixture({ call: client.call.bind(client) });
    await m.collect(1, options());
    await m.collect(2, options());
    assert.equal(adds, 1);
    assert.equal(receipts()[key].state, 'unknown');
    assert.deepEqual(slots(m), [1, 1, 0]);
    assert.equal(m.entries.length, 0);
  });
}
test('real envelope adapter can distinguish refusal and successful delivery', async t => {
  const { OneBotClient } = await import('../src/onebot/onebot.js');
  const client = new OneBotClient({ httpUrl: 'https://fixture.invalid' });
  let adds = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/add_custom_face')) {
      if (!adds++) return Response.json({ status: 'failed', retcode: 100, data: null });
      return Response.json({ status: 'ok', retcode: 0, data: { emoji_id: '1' } });
    }
    return Response.json({ status: 'ok', retcode: 0, data: [remote()] });
  });
  const { m, options } = fixture({ call: client.call.bind(client) });
  await m.collect(1, options());
  assert.equal(receipts()[key].state, 'rejected');
  assert.deepEqual(slots(m), [0, 0, 0]);
  await m.collect(2, options());
  assert.equal(receipts()[key].state, 'complete');
  assert.equal(adds, 2);
  assert.deepEqual(slots(m), [1, 1, 0]);
});
test('same favorite ID does not certify a different file', async () => {
  const other = hash(png(2));
  const { m, options } = fixture({ call: action => action === 'add_custom_face'
    ? { emoji_id: '1' } : [remote('1', other)] });
  await m.collect(1, options());
  assert.equal(receipts()[key].state, 'partial');
  assert.equal(m.peek('1').md5, other);
  assert.notEqual(m.peek('1').localNote, 'test');
});
