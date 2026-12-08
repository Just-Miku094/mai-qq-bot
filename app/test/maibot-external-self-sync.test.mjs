import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { MaiBotHeartFlow } from '../src/maibot/heartflow.js';
import { syncExternalSelfEcho } from '../src/maibot/external-self-sync.js';
import { AcpSessionPool, computeAcpSystemHash } from '../src/maibot/acp-session-pool.js';
import { buildAcpPromptBlocks } from '../src/maibot/acp-client.js';

function makeMockStore(rows = []) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT, sender_id TEXT, self INTEGER, ts INTEGER)');
  const ins = db.prepare('INSERT INTO messages (chat_key, sender_id, self, ts) VALUES (?, ?, ?, ?)');
  for (const r of rows) ins.run(r.chat_key, r.sender_id, r.self, r.ts);
  const upserts = [];
  return {
    db,
    upserts,
    upsertConversationThread(chatKey, opts) {
      upserts.push({ chatKey, opts });
      return { threadId: 't-mock', mode: 'threaded', engagedUntil: (opts.lastAgentAt || Date.now()) + (opts.continuationWindowMs || 180000) };
    },
    close() { db.close(); }
  };
}

test('syncExternalSelfEcho: @-mention in threaded mode warms heartFlow without fatigue and opens 3m continuation thread', () => {
  const now = 1_796_726_670_000;
  const hf = new MaiBotHeartFlow({ getConfig: () => ({ maibot: { heartflow: { enabled: true } } }), now: () => now });
  const store = makeMockStore();
  try {
    const res = syncExternalSelfEcho({
      chatKey: 'group:1000011',
      kind: 'group',
      id: '1000011',
      stored: { id: 181, mid: '-193687143', text: '@User 你想听什么呀' },
      segments: [{ type: 'at', data: { qq: '2000022' } }, { type: 'text', data: { text: ' 你想听什么呀' } }],
      selfId: '9000099',
      getConfig: () => ({ conversation: { mode: 'threaded', unifiedMode: true, continuationWindowMs: 180_000, threadTtlMs: 1_800_000 } }),
      store,
      heartFlow: hf,
      now
    });

    assert.equal(res.warmed, true);
    assert.equal(res.threadUpdated, true);
    assert.deepEqual(res.participantIds, ['2000022']);

    const st = hf.status(now).chats['group:1000011'];
    assert.ok(st.focus >= 0.62);
    assert.equal(st.consecutiveReplies, 0);
    assert.equal(st.lastBotReplyAt, now);

    assert.equal(store.upserts.length, 1);
    assert.equal(store.upserts[0].chatKey, 'group:1000011');
    assert.deepEqual(store.upserts[0].opts.participantIds, ['2000022']);
    assert.equal(store.upserts[0].opts.continuationWindowMs, 180_000);
    assert.equal(store.upserts[0].opts.lastAgentAt, now);
  } finally {
    store.close();
  }
});

test('syncExternalSelfEcho: proxy voice without @ or quote anchors onto recent human speaker (<3m) and ignores stale speakers (>3m)', () => {
  const now = 1_796_727_000_000;
  const cfgFn = () => ({ conversation: { mode: 'threaded', unifiedMode: true, continuationWindowMs: 180_000 } });

  // Recent speaker 45s ago -> should anchor
  const storeRecent = makeMockStore([
    { chat_key: 'group:1000011', sender_id: '2000022', self: 0, ts: now - 45_000 }
  ]);
  const hf1 = new MaiBotHeartFlow({ getConfig: () => ({ maibot: { heartflow: { enabled: true } } }), now: () => now });
  try {
    const r1 = syncExternalSelfEcho({
      chatKey: 'group:1000011',
      kind: 'group',
      id: '1000011',
      stored: { id: 183, text: '[语音]' },
      segments: [{ type: 'record', data: { file: 'x.mp3' } }],
      selfId: '9000099',
      getConfig: cfgFn,
      store: storeRecent,
      heartFlow: hf1,
      now
    });
    assert.equal(r1.threadUpdated, true);
    assert.deepEqual(r1.participantIds, ['2000022']);
    assert.equal(storeRecent.upserts[0].opts.lastHumanAt, now - 45_000);
  } finally {
    storeRecent.close();
  }

  // Stale speaker 10m ago -> warms heartFlow but does not open thread
  const storeStale = makeMockStore([
    { chat_key: 'group:1000011', sender_id: '2000022', self: 0, ts: now - 600_000 }
  ]);
  const hf2 = new MaiBotHeartFlow({ getConfig: () => ({ maibot: { heartflow: { enabled: true } } }), now: () => now });
  try {
    const r2 = syncExternalSelfEcho({
      chatKey: 'group:1000011',
      kind: 'group',
      id: '1000011',
      stored: { id: 184, text: '[语音]' },
      segments: [{ type: 'record', data: { file: 'x.mp3' } }],
      selfId: '9000099',
      getConfig: cfgFn,
      store: storeStale,
      heartFlow: hf2,
      now
    });
    assert.equal(r2.warmed, true);
    assert.equal(r2.threadUpdated, false);
    assert.equal(storeStale.upserts.length, 0);
  } finally {
    storeStale.close();
  }
});

test('syncExternalSelfEcho: legacy mode still warms heartFlow without creating a threaded row', () => {
  const now = 1_796_727_100_000;
  const hf = new MaiBotHeartFlow({ getConfig: () => ({ maibot: { heartflow: { enabled: true } } }), now: () => now });
  const store = makeMockStore();
  try {
    const res = syncExternalSelfEcho({
      chatKey: 'group:1000011',
      kind: 'group',
      id: '1000011',
      stored: { id: 185, text: 'hi' },
      segments: [{ type: 'at', data: { qq: '2000022' } }],
      selfId: '9000099',
      getConfig: () => ({ conversation: { mode: 'legacy', unifiedMode: true } }),
      store,
      heartFlow: hf,
      now
    });
    assert.equal(res.warmed, true);
    assert.equal(res.threadUpdated, false);
    assert.equal(store.upserts.length, 0);
    assert.ok(hf.status(now).chats['group:1000011'].focus >= 0.62);
  } finally {
    store.close();
  }
});

test('AcpSessionPool omits 【当前对话线程】 on resume-turn while retaining it on seed', () => {
  const pool = new AcpSessionPool();
  const key = 'qq-agent:group:1000011:thread-omit';
  const t0 = 1_796_727_200_000;
  const makeMsg = (wake) => [
    { role: 'system', content: 'You are Zero Two.' },
    {
      role: 'user',
      content: [
        '【过去状态】\n[12-08 18:45] #181 我：你想听什么呀',
        '【当前对话线程】\n- 线程状态：active\n- 最近摘要：测试摘要',
        `【本次唤醒】\n${wake}`
      ].join('\n\n')
    }
  ];
  const m1 = makeMsg('[12-08 18:46] #182 用户：自由发挥呀');
  const hash = computeAcpSystemHash({ messages: m1, model: 'gemini-4-hydrogen', effort: 'medium' });
  const seed = pool.prepareTurn({
    sessionKey: key,
    messages: m1,
    systemHash: hash,
    now: t0,
    buildSeedBlocks: () => buildAcpPromptBlocks(m1, { imagesSupported: true, hasTools: true })
  });
  assert.equal(seed.mode, 'seed');
  assert.equal(seed.promptBlocks.some((b) => b.type === 'text' && b.text.includes('【当前对话线程】')), true);
  pool.commitSuccess(key, { sessionId: 's-th-1', systemHash: hash, mode: 'seed', snapshot: seed.snapshot, promptTokens: 34_000, now: t0 });

  const m2 = makeMsg('[12-08 18:47] #183 用户：再来一句');
  const res = pool.prepareTurn({
    sessionKey: key,
    messages: m2,
    systemHash: hash,
    now: t0 + 60_000,
    buildSeedBlocks: () => buildAcpPromptBlocks(m2, { imagesSupported: true, hasTools: true })
  });
  assert.equal(res.mode, 'resume-turn');
  assert.equal(res.promptBlocks.some((b) => b.type === 'text' && b.text.includes('【当前对话线程】')), false);
  assert.equal(res.promptBlocks.some((b) => b.type === 'text' && b.text.includes('再来一句')), true);
});
