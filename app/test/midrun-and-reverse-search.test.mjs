import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-midrun-rev-'));
process.env.QQ_AGENT_DATA_DIR = tmpDir;

const { setRuntimeConfig, DEFAULT_CONFIG } = await import('../src/core/config.js');
setRuntimeConfig({ ...structuredClone(DEFAULT_CONFIG) });

const {
  isPureVisualMessage,
  imageBurstGraceDelayFor,
  directWakeDelayFor
} = await import('../src/core/message-burst.js');
const { ChatStore } = await import('../src/core/store.js');
const {
  shouldInterjectBeforeSend,
  absorbMidRunInbox,
  createMidRunGuard,
  resolveDirectDelayWithImageGrace
} = await import('../src/llm/midrun-inbox.js');
const {
  runCappedWebSearch,
  MAX_WEB_SEARCH_PER_RUN,
  parseIqdbHtml,
  parseTraceMoeJson,
  parseSauceNaoJson,
  classifyReverseSearchConfidence,
  searchImageReverse
} = await import('../src/tools/reverse-image.js');
const { buildToolDefs } = await import('../src/tools/tools-core.js');
const { experimentalToolClass } = await import('../src/pilots/experimental-tool-scheduler.js');
const { buildSystemPrompt } = await import('../src/llm/prompt.js');

test('isPureVisualMessage & imageBurstGraceDelayFor protect split image+text bursts without changing directWakeDelayFor', () => {
  assert.equal(directWakeDelayFor('private:1', {}), 300);
  assert.equal(directWakeDelayFor('group:1', {}), 1200);

  assert.equal(isPureVisualMessage({ text: '[图片]' }), true);
  assert.equal(isPureVisualMessage({ text: '[表情包]' }), true);
  assert.equal(isPureVisualMessage({ text: '@Bot [动画表情]', mentionsSelf: true }), true);
  assert.equal(isPureVisualMessage({ text: '这是谁 [图片]' }), false);
  assert.equal(isPureVisualMessage({ text: '[图片]', self: true }), false);

  assert.equal(imageBurstGraceDelayFor('private:1', {}, [{ text: '[图片]' }]), 3800);
  assert.equal(imageBurstGraceDelayFor('group:1', {}, [{ text: '@Bot [图片]' }]), 3800);
  assert.equal(imageBurstGraceDelayFor('private:1', {}, [{ text: '[图片]' }, { text: '她是谁' }]), null);
  assert.equal(imageBurstGraceDelayFor('private:1', { conversation: { imageBurstGraceEnabled: false } }, [{ text: '[图片]' }]), null);
  assert.equal(imageBurstGraceDelayFor('private:1', { conversation: { imageBurstGraceMs: 4500 } }, [{ text: '[图片]' }]), 4500);

  // resolveDirectDelayWithImageGrace returns grace on bare image, then shortens back to directDelay once text arrives
  assert.equal(resolveDirectDelayWithImageGrace('private:1', {}, [{ text: '[图片]' }], 300), 3800);
  assert.equal(resolveDirectDelayWithImageGrace('private:1', {}, [{ text: '[图片]' }, { text: '这是谁' }], 300), 300);
});

test('ChatStore.absorbPendingIntoLease absorbs new pending messages and ackLease closes both original and absorbed', () => {
  const dbPath = path.join(tmpDir, 'store-midrun.sqlite');
  const store = new ChatStore(dbPath);
  const chatKey = 'group:1001';
  store.appendIncoming(chatKey, { mid: 1, text: '[图片]', senderId: '10', senderName: 'U1' });
  const lease = store.claimUnread(chatKey, {});
  assert.ok(lease?.id);
  assert.equal(lease.messages.length, 1);
  assert.equal(store.unreadCount(chatKey), 0);

  store.appendIncoming(chatKey, { mid: 2, text: '这是谁', senderId: '10', senderName: 'U1' });
  store.appendIncoming(chatKey, { mid: 3, text: '好像是魔女审判的', senderId: '11', senderName: 'U2' });
  assert.equal(store.unreadCount(chatKey), 2);

  const absorbed = store.absorbPendingIntoLease(chatKey, lease.id);
  assert.equal(absorbed.length, 2);
  assert.equal(store.unreadCount(chatKey), 0);

  // Non-existent or wrong chat lease rejects absorption
  assert.deepEqual(store.absorbPendingIntoLease(chatKey, 'non-existent-lease'), []);
  assert.deepEqual(store.absorbPendingIntoLease('group:other', lease.id), []);

  const acked = store.ackLease(lease.id);
  assert.equal(acked, 3);
  assert.equal(store.unreadCount(chatKey), 0);
  store.close();
});

test('midrun-inbox intercepts stale send_message, absorbs new unread, caps interjections at 2, and ignores bot self', async () => {
  const dbPath = path.join(tmpDir, 'midrun-guard.sqlite');
  const store = new ChatStore(dbPath);
  const chatKey = 'private:2002';
  store.appendIncoming(chatKey, { mid: 101, text: '[图片]', senderId: '20', senderName: 'UserA' });
  const lease = store.claimUnread(chatKey, {});
  const session = { id: 's1', leaseId: lease.id };
  const triggerEntries = [...lease.messages];
  const ctx = { triggerEntries: triggerEntries.map((m) => ({ ...m })) };

  // Bot's own message echo should NOT trigger interjection
  store.appendIncoming(chatKey, { mid: 102, text: 'echo', senderId: '999', self: true });
  assert.equal(shouldInterjectBeforeSend({ store, chatKey, leaseId: lease.id, selfId: '999' }).interject, false);

  // Incoming user message triggers interjection
  store.appendIncoming(chatKey, { mid: 103, text: '这是橘雪莉吗', senderId: '20', senderName: 'UserA' });
  const guard = createMidRunGuard({
    store, chatKey, leaseId: lease.id, nextIncomingId: lease.nextIncomingId, proactive: false, selfId: '999',
    cfg: DEFAULT_CONFIG, canSeeImages: false, asrEnabled: false, ctx, triggerEntries, session
  });

  // Round 1: pre-send intercepts send_message
  guard.resetBatch();
  const block1 = await guard.beforeTool('send_message', false, null);
  assert.equal(block1?.midRunStaleBlocked, true);
  assert.equal(block1?.isError, true);
  assert.equal(session.midRunInterjections, 1);
  assert.equal(ctx.triggerEntries.length, 1);

  const messages = [];
  await guard.flushBatch(false, messages, null);
  assert.equal(messages.length, 1);
  assert.match(String(messages[0].content), /橘雪莉/);
  assert.equal(guard.commitPending(), true);
  assert.ok(ctx.triggerEntries.some((m) => /橘雪莉/.test(m.text)));

  // Round 2: another new message arrives during retry -> interjection #2
  store.appendIncoming(chatKey, { mid: 104, text: '算了我自己认出来了', senderId: '20', senderName: 'UserA' });
  guard.resetBatch();
  const block2 = await guard.beforeTool('send_message', false, null);
  assert.equal(block2?.midRunStaleBlocked, true);
  assert.equal(session.midRunInterjections, 2);
  await guard.flushBatch(false, messages, null);
  assert.equal(messages.length, 2);
  assert.equal(guard.commitPending(), true);

  // Round 3: maxInterjections (2) reached -> pre-send allows send_message through without infinite loop
  store.appendIncoming(chatKey, { mid: 105, text: '再补一句', senderId: '20', senderName: 'UserA' });
  guard.resetBatch();
  const block3 = await guard.beforeTool('send_message', false, null);
  assert.equal(block3, null);

  // Post-batch still absorbs remaining unread if not finished
  await guard.flushBatch(false, messages, null);
  assert.equal(messages.length, 3);
  assert.equal(guard.commitPending(), true);
  assert.equal(store.unreadCount(chatKey), 0);

  // absorbMidRunInbox empty returns empty result
  const empty = await absorbMidRunInbox({ store, chatKey, leaseId: lease.id });
  assert.deepEqual(empty.absorbed, []);
  store.close();
});

test('runCappedWebSearch warns on calls 3-4 and caps at call 5 without hitting network', async () => {
  let networkCalls = 0;
  const fakeSearch = async (query) => {
    networkCalls += 1;
    return { query, engine: 'bing', results: [{ title: `Res ${networkCalls}`, url: 'https://example.com', snippet: 'ok' }] };
  };
  const ok = (data) => ({ content: JSON.stringify(data), isError: false });
  const err = (msg) => ({ content: msg, isError: true });
  const ctx = { session: {} };

  const r1 = JSON.parse((await runCappedWebSearch(ctx, { query: 'q1' }, fakeSearch, { ok, err })).content);
  const r2 = JSON.parse((await runCappedWebSearch(ctx, { query: 'q2' }, fakeSearch, { ok, err })).content);
  const r3 = JSON.parse((await runCappedWebSearch(ctx, { query: 'q3' }, fakeSearch, { ok, err })).content);
  const r4 = JSON.parse((await runCappedWebSearch(ctx, { query: 'q4' }, fakeSearch, { ok, err })).content);
  const r5 = JSON.parse((await runCappedWebSearch(ctx, { query: 'q5' }, fakeSearch, { ok, err })).content);

  assert.equal(MAX_WEB_SEARCH_PER_RUN, 4);
  assert.equal(networkCalls, 4);
  assert.equal(r1.warning, undefined);
  assert.equal(r2.warning, undefined);
  assert.match(String(r3.warning), /3\/4/);
  assert.match(String(r4.warning), /4\/4/);
  assert.equal(r5.capped, true);
  assert.deepEqual(r5.results, []);
});

test('reverse-image parsers, confidence grading, and SauceNAO/ascii2d safety', async () => {
  const sampleIqdb = `
    <div id="pages">
      <table><tr><th>Your image</th></tr></table>
      <table>
        <tr><th>Best match</th></tr>
        <tr><td class='image'><a href="//danbooru.donmai.us/posts/12345"><img src="/123.jpg" title="Rating: s Score: 10 Tags: sherry_tachibana mahou_shoujo_no_majo_saiban"/></a></td></tr>
        <tr><td>640×640 [Safe]</td></tr>
        <tr><td>86% similarity</td></tr>
      </table>
      <table>
        <tr><th class='image-text'>Possible match</th></tr>
        <tr><td><a href="https://gelbooru.com/1"><img alt="Tags: generic_girl"/></a></td></tr>
        <tr><td>46% similarity</td></tr>
      </table>
    </div>`;
  const iqdb = parseIqdbHtml(sampleIqdb);
  assert.equal(iqdb.length, 2);
  assert.equal(iqdb[0].similarity, 86);
  assert.equal(iqdb[0].url, 'https://danbooru.donmai.us/posts/12345');
  assert.match(iqdb[0].tags, /sherry_tachibana/);

  const trace = parseTraceMoeJson({
    result: [{
      similarity: 0.912,
      episode: 3,
      filename: 'ep03.mp4',
      anilist: { isAdult: false, title: { native: '魔法少女ノ魔女裁判', romaji: 'Mahou Shoujo' }, synonyms: ['魔审'] }
    }]
  });
  assert.equal(trace[0].similarity, 91);
  assert.equal(trace[0].titleNative, '魔法少女ノ魔女裁判');

  const sauce = parseSauceNaoJson({
    results: [{ header: { similarity: '83.5', index_name: 'Pixiv' }, data: { title: 'Sherry', characters: 'Tachibana Sherry' } }]
  });
  assert.equal(sauce[0].similarity, 84);
  assert.equal(classifyReverseSearchConfidence(iqdb, [], []), 'high');
  assert.equal(classifyReverseSearchConfidence([{ similarity: 62 }], [], []), 'medium');
  assert.equal(classifyReverseSearchConfidence([{ similarity: 46 }], [{ similarity: 50 }], []), 'low');

  // Verify mock fetch only calls iqdb + trace.moe by default (NEVER saucenao without key, NEVER ascii2d)
  const calledUrls = [];
  const res = await searchImageReverse(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
    mime: 'image/jpeg',
    fetchImpl: async (url) => {
      calledUrls.push(String(url));
      if (String(url).includes('iqdb.org')) return { ok: true, text: async () => sampleIqdb };
      if (String(url).includes('trace.moe')) return { ok: true, json: async () => ({ result: [] }) };
      throw new Error(`Unexpected url ${url}`);
    }
  });
  assert.equal(res.confidence, 'high');
  assert.equal(res.bestSimilarity, 86);
  assert.equal(calledUrls.some((u) => u.includes('saucenao.com')), false);
  assert.equal(calledUrls.some((u) => u.includes('ascii2d.net')), false);

  // When one source fails, the other still returns gracefully
  const resPartial = await searchImageReverse(Buffer.from([0xff, 0xd8, 0xff]), {
    fetchImpl: async (url) => {
      if (String(url).includes('iqdb.org')) return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ result: [{ similarity: 0.79, anilist: { title: { native: 'TestAnime' } } }] }) };
    }
  });
  assert.equal(resPartial.confidence, 'medium');
  assert.equal(resPartial.traceMoe[0].title, 'TestAnime');
  assert.match(resPartial.errors[0], /iqdb: HTTP 503/);
});

test('reverse_image_search is registered in buildToolDefs, scheduler, and vision+search prompt', () => {
  const defs = buildToolDefs({ kind: 'group', chatId: '1', cfg: DEFAULT_CONFIG });
  assert.ok(defs.some((d) => d.name === 'reverse_image_search'));
  assert.equal(experimentalToolClass('reverse_image_search'), 'ordered-read');

  try {
    setRuntimeConfig({ ...structuredClone(DEFAULT_CONFIG), api: { ...DEFAULT_CONFIG.api, vision: true }, webSearch: { ...DEFAULT_CONFIG.webSearch, enabled: true } });
    const promptOn = buildSystemPrompt({ cfg: setRuntimeConfig({ ...structuredClone(DEFAULT_CONFIG), api: { ...DEFAULT_CONFIG.api, vision: true }, webSearch: { ...DEFAULT_CONFIG.webSearch, enabled: true } }) });
    assert.match(promptOn, /reverse_image_search/);

    const noVisionCfg = setRuntimeConfig({ ...structuredClone(DEFAULT_CONFIG), api: { ...DEFAULT_CONFIG.api, vision: false }, webSearch: { ...DEFAULT_CONFIG.webSearch, enabled: true } });
    const promptNoVision = buildSystemPrompt({ cfg: noVisionCfg });
    assert.doesNotMatch(promptNoVision, /reverse_image_search/);
  } finally {
    setRuntimeConfig({ ...structuredClone(DEFAULT_CONFIG) });
  }
});
