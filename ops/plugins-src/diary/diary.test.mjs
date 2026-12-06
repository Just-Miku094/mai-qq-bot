import assert from 'node:assert/strict';
import test from 'node:test';
import { createTools, KEY_WISH } from './index.mjs';

function makeMockHost(initial = {}) {
  const store = new Map(Object.entries(initial));
  const logs = [];
  return {
    store,
    logs,
    async storageGet(k) { return store.has(k) ? structuredClone(store.get(k)) : null; },
    async storageSet(k, v) {
      if (v === null || v === undefined) store.delete(k);
      else store.set(k, structuredClone(v));
    },
    async log(level, message) { logs.push({ level, message }); }
  };
}

test('diary_write stores entry and retrieves via diary_recent with query, tag, and day filters', async () => {
  const host = makeMockHost();
  let t = Date.parse('2026-11-19T04:00:00Z');
  const tools = createTools(host, { now: () => t });

  const r1 = await tools.diary_write({ text: '今天和 Darling 一起把代码库理顺了，心情轻松了不少', mood: '开心', tag: 'Darling' });
  assert.deepEqual(r1, { ok: true, deduplicated: false, day: '2026-11-19', todayCount: 1 });

  t += 60_000;
  const r2 = await tools.diary_write({ text: '傍晚吹了点海风', mood: '平和', tag: '日常' });
  assert.equal(r2.todayCount, 2);

  const byTag = await tools.diary_recent({ tag: 'Darling' });
  assert.equal(byTag.count, 1);
  assert.match(byTag.items[0].text, /Darling/);

  const byQuery = await tools.diary_recent({ query: '海风' });
  assert.equal(byQuery.count, 1);
  assert.equal(byQuery.items[0].mood, '平和');

  const byDay = await tools.diary_recent({ day: '2026-11-19', limit: 10 });
  assert.equal(byDay.count, 2);
  assert.equal(byDay.todayCount, 2);
});

test('adaptive same-day dedup blocks long similarity while sparing distinct short entries', async () => {
  const host = makeMockHost();
  const tools = createTools(host, { now: () => Date.parse('2026-11-19T05:00:00Z') });

  await tools.diary_write({ text: '好开心' });
  const shortDifferent = await tools.diary_write({ text: '今天好开心呀真不错' });
  assert.equal(shortDifferent.deduplicated, false, 'short <8 char entry should not false-dedup longer distinct entry');

  const longDup = await tools.diary_write({ text: '今天好开心呀真不错！' });
  assert.equal(longDup.deduplicated, true, 'normalized exact/substring >=8 char should deduplicate');

  const exactShortDup = await tools.diary_write({ text: '好开心' });
  assert.equal(exactShortDup.deduplicated, true, 'identical short entry should deduplicate');
});

test('dorm_shift writes valid dorm_wish and rejects unknown activities', async () => {
  const host = makeMockHost();
  const fixedNow = Date.parse('2026-11-19T06:00:00Z');
  const tools = createTools(host, { now: () => fixedNow });

  const okRes = await tools.dorm_shift({ activity: 'honey_treat', note: '想吃点甜的' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.activity, 'honey_treat');
  assert.deepEqual(host.store.get(KEY_WISH), { activity: 'honey_treat', note: '想吃点甜的', at: fixedNow });

  await assert.rejects(() => tools.dorm_shift({ activity: 'invalid_act' }), (err) => err.code === 'E_ARGS');
  await assert.rejects(() => tools.diary_write({ text: '   ' }), (err) => err.code === 'E_ARGS');
});
