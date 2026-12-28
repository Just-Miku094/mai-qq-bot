import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qzone-boundary-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { QzoneInteractionManager } = await import('../src/features/qzone-interactions.js');
const now = Date.parse('2026-07-01T12:00:00Z');
const time = now / 1000;
const post = { uin: 111, time, appid: 311, key: 'post', html: '<div class="f-info">sample</div>' };
const like = { id: 'feed-1', action: 'like' };
const both = { ...like, action: 'like_comment', content: 'sample' };
const answer = { id: 'reply-1', action: 'reply', content: 'response' };

function fixture({ options, paused = false, feeds = [], own = [], plan = {}, write, detail, state } = {}) {
  const config = structuredClone(DEFAULT_CONFIG);
  Object.assign(config.api, { model: 'mock', vision: false });
  Object.assign(config.runtime, { mode: 'active', paused });
  Object.assign(config.qzoneInteractions, {
    enabled: true, actionDelayMinMs: 0, actionDelayMaxMs: 0, maxDecisionRounds: 1, ...options
  });
  setRuntimeConfig(config);
  const events = [];
  const suppressed = [];
  const stateFile = path.join(fs.mkdtempSync(path.join(root, 'case-')), 'state.json');
  if (state) fs.writeFileSync(stateFile, JSON.stringify(state));
  const snapshot = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  function open() {
    return new QzoneInteractionManager({
      stateFile, now: () => now, log() {}, random: () => 0.5,
      setProactiveSuppressed: value => suppressed.push(value),
      onebot: {
        selfId: '888',
        async call(name, args, timeout, signal) {
          events.push(name);
          if (name === 'get_qzone_feeds') return { feeds };
          if (name === 'get_qzone_msg_list') return { msglist: own };
          return write?.({ name, args, timeout, signal });
        }
      },
      qzoneWeb: {
        async getPostDetail(uin, tid) {
          events.push('detail:' + tid);
          return detail?.(uin, tid) ?? { comments: [] };
        },
        async replyComment(args) {
          events.push('reply');
          return write?.({ name: 'reply', args, signal: args.signal });
        }
      },
      async complete() {
        events.push('model');
        const args = { feedActions: [], replyActions: [], ...plan };
        return { message: { tool_calls: [{
          id: 'submit', type: 'function',
          function: { name: 'submit_qzone_interactions', arguments: JSON.stringify(args) }
        }] } };
      }
    });
  }
  return { manager: open(), open, events, suppressed, stateFile, snapshot };
}

test('disabled automatic polling does not disable explicitly requested manual reads', async () => {
  const { manager, events, stateFile } = fixture({ options: { enabled: false } });
  manager.start();
  assert.equal(manager.status().nextRunAt, 0);
  assert.equal(manager.timer, null);
  assert.equal(fs.existsSync(stateFile), false);
  assert.deepEqual(events, []);
  assert.equal((await manager.runNow('feed')).run.status, 'idle');
  assert.deepEqual(events, ['get_qzone_feeds']);
});

test('invalid kind and runtime pause prevent any state file, model or protocol calls', async () => {
  const { manager, events, stateFile, suppressed } = fixture({ paused: true, feeds: [post] });
  await assert.rejects(manager.runNow('other'), { code: 'QZONE_INTERACTION_KIND_INVALID', httpStatus: 400 });
  assert.deepEqual(suppressed, []);
  assert.deepEqual(await manager.runNow(), { skipped: 'runtime-mode', reason: 'observe/paused' });
  assert.deepEqual(suppressed, [true, false]);
  assert.deepEqual(events, []);
  assert.equal(fs.existsSync(stateFile), false);
});

const own = [{ tid: 'self', time, comment_num: 1 }];
const detail = () => ({ comments: [{ tid: 'first', uin: '222', time, content: 'question' }] });
for (const [name, options, feedActions, replyActions] of [
  ['likes disabled', { allowLikes: false }, [both], [answer]],
  ['comments disabled', { allowComments: false }, [both], [answer]],
  ['replies disabled', { allowReplies: false }, [both], [answer]],
  ['combined action counts as a like', { maxLikesPerRun: 0 }, [both], [answer]],
  ['combined action counts as a comment', { maxCommentsPerRun: 0 }, [both], [answer]],
  ['reply cap zero', { maxRepliesPerRun: 0 }, [both], [answer]],
  ['duplicate id', {}, [like, like], [answer]],
  ['missing reply', {}, [like], []],
  ['unknown id', {}, [{ ...like, id: 'feed-2' }], [answer]],
  ['native marker', {}, [both], [{ ...answer, content: '@{uin:111}' }]]
]) {
  test('invalid plan has no partial writes: ' + name, async () => {
    const f = fixture({ options, feeds: [post], own, detail, plan: { feedActions, replyActions } });
    await assert.rejects(f.manager.runNow(), { code: 'QZONE_INTERACTION_DECISION_INVALID', httpStatus: 422 });
    assert.deepEqual(f.events, ['get_qzone_feeds', 'get_qzone_msg_list', 'detail:self', 'model']);
    const state = f.snapshot();
    assert.equal(state.runs[0].status, 'failed');
    assert.equal(state.feeds[0].status, 'unread');
    assert.equal(state.comments[0].status, 'unread');
    assert.equal(f.manager.status().running, false);
    assert.deepEqual(f.suppressed, [true, false]);
  });
}

test('exact caps permit one reply before comment and like, even with duplicate discovery', async () => {
  const f = fixture({
    options: { maxLikesPerRun: 1, maxCommentsPerRun: 1, maxRepliesPerRun: 1 },
    feeds: [post, post], own, detail, plan: { feedActions: [both], replyActions: [answer] },
    write: () => ({ commentId: 'accepted', comment_id: 'receipt' })
  });
  const { run } = await f.manager.runNow();
  assert.equal(run.status, 'done');
  assert.equal(run.discoveredFeeds, 1);
  assert.deepEqual(f.events.slice(-4), ['model', 'reply', 'comment_qzone', 'like_qzone']);
  const [reply, feed] = f.manager.status().records[0].details;
  assert.equal(reply.kind, 'reply');
  assert.deepEqual(feed.operations, [
    { type: 'comment', status: 'done' }, { type: 'like', status: 'done' }
  ]);
  assert.equal(Object.hasOwn(feed.post, 'uin'), false);
  assert.equal(Object.hasOwn(reply.comment, 'tid'), false);
  assert.equal(f.snapshot().feeds[0].commentId, 'receipt');
  assert.equal((await f.open().runNow()).run.status, 'idle');
  assert.deepEqual(f.events.slice(-3), ['get_qzone_feeds', 'get_qzone_msg_list', 'detail:post']);
});

for (const [label, acknowledge] of [['lost receipt', false], ['late success', true]]) {
  test('a pending like holds the exclusive slot through abort: ' + label, { timeout: 3000 }, async () => {
    const started = Promise.withResolvers();
    const receipt = Promise.withResolvers();
    const f = fixture({
      feeds: [post], plan: { feedActions: [both] },
      write: request => {
        if (request.name === 'comment_qzone') return { comment_id: 'accepted' };
        started.resolve(request);
        return receipt.promise;
      }
    });
    const task = f.manager.runNow('feed');
    const { signal, timeout } = await started.promise;
    assert.equal(timeout, 30000);
    const acting = f.snapshot().feeds[0];
    assert.equal(acting.status, 'acting');
    assert.equal(acting.commentStatus, 'done');
    assert.equal(f.manager.status().task, 'manual-feed');
    f.manager.stop();
    assert.equal(signal.aborted, false);
    const drain = f.manager.abort();
    assert.equal(signal.aborted, true);
    await assert.rejects(f.manager.runNow('reply'), { code: 'QZONE_INTERACTION_BUSY', httpStatus: 409 });
    assert.deepEqual(f.suppressed, [true]);
    if (acknowledge) receipt.resolve(null);
    else receipt.reject(signal.reason);
    const { run } = await task;
    await drain;
    assert.equal(run.status, acknowledge ? 'done' : 'partial-unknown');
    assert.deepEqual(f.suppressed, [true, false]);
    assert.equal(f.manager.status().task, null);
    const item = f.snapshot().feeds[0];
    assert.equal(item.status, acknowledge ? 'reviewed' : 'unknown');
    assert.equal(item.commentStatus, 'done');
    assert.equal(item.likeStatus, acknowledge ? 'done' : 'unknown');
    assert.equal((await f.open().runNow('feed')).run.status, 'idle');
    assert.deepEqual(f.events, ['get_qzone_feeds', 'model', 'comment_qzone', 'like_qzone', 'get_qzone_feeds']);
  });
}

test('an interrupted reply is uncertain, any unattempted feed remains unread', { timeout: 3000 }, async () => {
  const started = Promise.withResolvers();
  const f = fixture({
    feeds: [post], own, detail, plan: { feedActions: [both], replyActions: [answer] },
    write: ({ signal }) => new Promise((resolve, reject) => {
      started.resolve();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })
  });
  const pending = f.manager.runNow();
  await started.promise;
  assert.equal(f.snapshot().comments[0].status, 'acting');
  await f.manager.abort();
  const { run } = await pending;
  assert.equal(run.status, 'partial-unknown');
  const recovered = f.open();
  assert.equal(recovered.status().uncertain, 1);
  assert.equal(recovered.status().unreadFeeds, 1);
  assert.equal((await recovered.runNow('reply')).run.status, 'idle');
  assert.deepEqual(f.events, ['get_qzone_feeds', 'get_qzone_msg_list', 'detail:self', 'model', 'reply',
    'get_qzone_msg_list']);
});

test('external actions deduplicate by author and post, preserving the comment receipt on a later like', async () => {
  const f = fixture({ feeds: [post, { ...post, uin: 222 }], plan: { feedActions: [like] } });
  assert.equal(f.manager.markExternalActed({ tid: post.key }), false);
  assert.equal(f.manager.watchExternalPost({ uin: post.uin }), false);
  assert.equal(fs.existsSync(f.stateFile), false);
  const ref = { uin: post.uin, tid: post.key };
  assert.equal(f.manager.markExternalActed({ ...ref, action: 'comment', commentContent: 'x'.repeat(120),
    commentId: 'receipt' }), true);
  assert.equal(f.manager.markExternalActed(ref), true);
  const snap = f.snapshot();
  assert.equal(snap.feeds.length, 1);
  assert.equal(snap.feeds[0].commentContent.length, 100);
  assert.equal(snap.feeds[0].commentId, 'receipt');
  assert.equal(snap.watchedPosts[0].conversationActive, true);
  const result = await f.open().runNow('feed');
  assert.deepEqual(result.run.actions, [{ type: 'like', key: '222:post', status: 'done' }]);
});

test('pruning only spends residual capacity on settled history, keeping old uncertain and unread items', () => {
  const old = now - 31 * 86400000;
  const feeds = ['unknown', 'unread', 'baseline'].map(status => ({ status, discoveredAt: old, key: status }));
  for (let i = 0; i < 2000; i++) feeds.push({ key: String(i), status: 'reviewed', discoveredAt: now - i });
  const f = fixture({ state: { feeds } });
  f.manager.watchExternalPost({ uin: 888, tid: 'trigger' });
  const kept = f.snapshot().feeds.map(item => item.key);
  assert.equal(kept.length, 2000);
  assert.deepEqual(kept.slice(-3), ['1997', 'unknown', 'unread']);
});

test('abort drain times out after five seconds without releasing the unfinished task', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const f = fixture({
    feeds: [post], plan: { feedActions: [like] },
    write: () => {
      started.resolve();
      return receipt.promise;
    }
  });
  const pending = f.manager.runNow('feed');
  await started.promise;
  let drained = false;
  const drain = f.manager.abort().then(() => { drained = true; });
  t.mock.timers.tick(4999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, true);
  await drain;
  assert.equal(f.manager.status().running, true);
  await assert.rejects(f.manager.runNow(), { code: 'QZONE_INTERACTION_BUSY' });
  receipt.reject(new Error('no receipt'));
  assert.equal((await pending).run.status, 'partial-unknown');
  assert.equal(f.manager.status().running, false);
  assert.deepEqual(f.suppressed, [true, false]);
});

test('automatic first poll baselines existing items without invoking the model', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture({ options: { startupCatchup: false }, feeds: [post], own, detail });
  f.manager.start();
  try {
    t.mock.timers.tick(14999);
    assert.deepEqual(f.events, []);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.events, ['get_qzone_feeds', 'get_qzone_msg_list', 'detail:self']);
    const state = f.snapshot();
    assert.equal(state.runs[0].status, 'baseline');
    assert.equal(state.feeds[0].status, 'baseline');
    assert.equal(state.comments[0].status, 'baseline');
    assert.deepEqual(f.suppressed, [true, false]);
  } finally {
    f.manager.stop();
  }
});
