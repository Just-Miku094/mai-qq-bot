// Exercise the real ingress and receipt ledger with synthetic OneBot events.
// Private commands precede archival. Group commands and game actions consume
// an existing row and must stop the normal observers even after enrichment.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'ingress-quiet-policy-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
test.after(() => rmSync(root, { recursive: true, force: true }));

const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { isTimeActive } = await import('../src/core/time-gate.js');
const { createIngress } = await import('../src/console/ingress.js');

const owner = '900001';
const peer = '900002';
const self = '888';
const ownerChat = 'private:' + owner;
const peerChat = 'private:' + peer;
const group = 'group:1';
const now = () => Math.floor(Date.now() / 1000);
const quote = id => ({ type: 'reply', data: { id: String(id) } });
const forward = { type: 'forward', data: { id: 'fixture-record' } };
const atSelf = { type: 'at', data: { qq: self } };
const text = value => ({ type: 'text', data: { text: value } });
const requestId = 'fr_012345abcdef';
const approval = '同意 ap_fixture';

function message(chat, mid, raw, extra = [], from = peer) {
  const [kind, id] = chat.split(':');
  const uid = Number(kind === 'group' ? from : id);
  return {
    post_type: 'message', message_type: kind, message_id: mid,
    ...(kind === 'group' ? { group_id: Number(id) } : {}),
    user_id: uid, self_id: Number(self), sender: { user_id: uid, nickname: 'fixture' },
    time: now(), raw_message: raw, message: [...extra, ...(raw ? [text(raw)] : [])]
  };
}

function setup(t, { active = false, expand = true } = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
  cfg.admin = { ...cfg.admin, ownerUin: owner };
  cfg.allow = { groups: ['1'], private: [owner, peer] };
  cfg.allowAllWhenEmpty = false;
  cfg.blocklist = { 1: ['404'] };
  cfg.store = { ...cfg.store, blacklistKeywords: ['forbidden'] };
  cfg.messageTypes = { ...cfg.messageTypes, expandForward: expand };
  cfg.timeControl = { enabled: !active, schedule: { mode: 'custom', windows: [] }, overrides: {} };
  setRuntimeConfig(cfg);
  for (const chat of [group, ownerChat, peerChat]) assert.equal(isTimeActive(chat), active);

  const dataDir = mkdtempSync(join(root, 'db-'));
  const store = new ChatStore(0, { dataDir, filename: 'messages.sqlite' });
  const effects = [], commands = [], lookups = [], checks = [];
  const observed = name => () => { effects.push(name); };
  const replies = new Map();
  const onebot = {
    connected: true, selfId: self,
    async getGroupMemberInfo(id, uid) {
      lookups.push(['member', String(id), String(uid)]);
      return { card: 'fixture' };
    },
    async getMsg(mid) {
      lookups.push(['reply', String(mid)]);
      return { time: now(), ...replies.get(String(mid)) };
    },
    async call(action, params) {
      lookups.push([action, params]);
      return { messages: [{ time: now(), user_id: 77, message: [text('expanded node')] }] };
    }
  };
  const identity = {
    observeMessage: observed('identity'),
    listIncomingFriendRequests() {
      checks.push('list');
      return [{ id: requestId, userId: '7000001' }, { id: 'fr_ffffffffffff', userId: '7000002' }];
    },
    async decideIncomingFriendRequest(id, decision, { decidedBy, remark }) {
      commands.push(['friend', id, decision, decidedBy, remark]);
      return { note: 'friend result' };
    },
    status: () => ({})
  };
  const input = createIngress({
    store, onebot, log() {}, emit() {},
    adminServices: {
      async handleGroupMessage({ chatKey, stored, onAccepted }) {
        commands.push(['group', chatKey, stored.senderId]);
        if (stored.senderId !== owner || !stored.text.includes('状态')) return false;
        await onAccepted();
        return true;
      },
      async handlePrivateMessage(event) {
        checks.push('private');
        if (String(event.user_id) !== owner || event.raw_message !== '状态') return false;
        commands.push(['private', String(event.user_id)]);
        return true;
      }
    },
    groupGame: {
      async consumePrivateAction(chat, row) {
        commands.push(['game', chat, row.senderId]);
        return row.text.includes('查验 2');
      }
    },
    getIdentityPilot: () => identity,
    getSlangPilot: () => ({ observeMessage: observed('slang') }),
    pluginRegistry: {
      observe: observed('plugin'),
      handleOwnerApprovalText(value, uid) {
        checks.push('plugin');
        if (uid !== owner || value !== approval) return { handled: false };
        commands.push(['plugin', uid, value]);
        return { handled: true, reply: 'plugin result' };
      }
    },
    async sendIdentityAdminText(id, value) { commands.push(['notify', id, value]); },
    sender: { async sendTextBatch(chat, values) { commands.push(['send', chat, values]); } },
    stickers: { autoCollect: observed('sticker') },
    livingMemory: { captureIncoming: observed('memory') },
    orchestrator: { onIncoming: observed('wake') }
  });
  t.after(async () => {
    input.abortIngress();
    await Promise.allSettled([...input.ingress.values(), ...input.deferredIngestTasks]);
    store.close();
  });
  async function send(event) {
    await input.handleOneBotEvent(event);
    await Promise.all([...input.deferredIngestTasks]);
  }
  const row = (chat, mid) => store.findByMid(chat, mid);
  return { send, row, store, effects, commands, checks, lookups, replies, onebot, cfg };
}

test('active group command and private game action consume enriched rows before observers', async t => {
  const f = setup(t, { active: true });
  f.replies.set('40', { message_type: 'private', user_id: Number(peer), message: 'game prompt' });
  const admin = message(group, 1, '状态', [atSelf], owner);
  const game = message(peerChat, 2, '查验 2', [quote(40)]);
  for (const event of [admin, game, admin, game]) await f.send(event);
  assert.equal(f.row(group, 1).state, 'acked');
  assert.equal(f.row(group, 1).mentionsSelf, true);
  assert.equal(f.row(peerChat, 2).state, 'acked');
  assert.equal(f.row(peerChat, 2).reply.text, 'game prompt');
  assert.deepEqual(f.commands, [['group', group, owner], ['game', peerChat, peer]]);
  assert.deepEqual(f.effects, []);
});

test('quiet private admin, quoted friend decision and plugin approval each execute once before storage', async t => {
  const f = setup(t);
  f.store.appendSelf(ownerChat, { mid: 50, text: '好友申请 ' + requestId });
  const events = [
    message(ownerChat, 1, '状态'),
    message(ownerChat, 2, '拒绝', [quote(50)]),
    message(ownerChat, 3, approval)
  ];
  for (const event of events) await f.send(event);
  assert.deepEqual(f.commands, [
    ['private', owner], ['friend', requestId, 'reject', owner, ''],
    ['notify', owner, 'friend result'], ['plugin', owner, approval], ['send', ownerChat, ['plugin result']]
  ]);
  const before = [...f.checks, ...f.commands];
  for (const event of events) {
    assert.equal(f.row(ownerChat, event.message_id), null);
    await f.send(event);
    assert.equal(f.row(ownerChat, event.message_id), null);
  }
  assert.deepEqual([...f.checks, ...f.commands], before);
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.effects, []);
});

for (const active of [false, true]) {
  for (const sender of ['self', 'peer', 'missing']) {
    test('private echo never authorizes a command / active=' + active + ' / sender=' + sender, async t => {
      const f = setup(t, { active });
      for (const [mid, raw] of [[1, '状态'], [2, '同意 ' + requestId], [3, approval], [4, '查验 2']]) {
        const event = message(ownerChat, mid, raw);
        event.post_type = 'message_sent';
        event.target_id = Number(owner);
        if (sender === 'self') event.sender.user_id = Number(self);
        if (sender === 'missing') delete event.sender;
        if (mid === 3) event.user_id = Number(self);
        await f.send(event);
        await f.send(event);
        assert.equal(f.row(ownerChat, mid).self, true);
        assert.equal(f.row(ownerChat, mid).state, 'acked');
        assert.equal(f.row('private:' + self, mid), null);
      }
      assert.deepEqual(f.checks, []);
      assert.deepEqual(f.commands, []);
      assert.deepEqual(f.effects, []);
    });
  }
}

test('quiet non-owner decisions and game text remain ordinary archived messages', async t => {
  const f = setup(t);
  for (const [mid, raw] of [[1, '同意 ' + requestId], [2, approval], [3, '查验 2']]) {
    await f.send(message(peerChat, mid, raw, [quote(40)]));
    assert.equal(f.row(peerChat, mid).state, 'acked');
  }
  assert.ok(!f.checks.includes('list'));
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.effects, []);
});

test('quiet forwarding respects the expansion switch and the explicit mention exception', async t => {
  const f = setup(t, { expand: false });
  await f.send(message(group, 1, '', [forward]));
  assert.match(f.row(group, 1).text, /合并转发聊天记录/);
  assert.equal(f.row(group, 1).state, 'acked');
  assert.deepEqual(f.lookups, []);
  await f.send(message(group, 2, '', [atSelf, forward]));
  assert.match(f.row(group, 2).text, /expanded node/);
  assert.equal(f.row(group, 2).state, 'acked');
  assert.deepEqual(f.lookups.filter(([name]) => name === 'get_forward_msg'),
    [['get_forward_msg', { id: forward.data.id }]]);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.effects, []);
});

test('blocked members, excluded groups and literal keywords are dropped before fetching forwards', async t => {
  const f = setup(t);
  for (const [chat, mid, raw, uid] of [
    [group, 1, 'ordinary', '404'], ['group:2', 2, 'ordinary', peer], [group, 3, 'FORBIDDEN', peer]
  ]) {
    await f.send(message(chat, mid, raw, [forward], uid));
    assert.equal(f.row(chat, mid), null);
  }
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.effects, []);
});

test('quiet quote enrichment only uses the current chat, including the local fallback', async t => {
  const f = setup(t);
  f.store.appendSelf(group, { mid: 40, text: 'local group text' });
  f.replies.set('40', { group_id: 2, message: 'foreign group' });
  f.replies.set('41', { message_type: 'private', user_id: Number(owner), message: 'foreign private' });
  f.replies.set('42', { group_id: 1, message: 'same group' });
  await f.send(message(group, 1, 'reply', [quote(40)]));
  await f.send(message(peerChat, 2, 'reply', [quote(40)]));
  await f.send(message(peerChat, 3, 'reply', [quote(41)]));
  await f.send(message(group, 4, 'reply', [quote(42)]));
  assert.equal(f.row(group, 1).reply.text, 'local group text');
  assert.equal(f.row(peerChat, 2).reply, null);
  assert.equal(f.row(peerChat, 3).reply, null);
  assert.equal(f.row(group, 4).reply.text, 'same group');
  for (const [chat, mid] of [[group, 1], [peerChat, 2], [peerChat, 3], [group, 4]]) {
    const row = f.row(chat, mid);
    assert.equal(row.state, 'acked');
    assert.doesNotMatch(row.text, /foreign/);
    if (chat === peerChat) assert.doesNotMatch(row.text, /local group text/);
  }
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.effects, []);
});

for (const active of [true, false]) {
  test((active ? 'active' : 'quiet') + ' forwards recheck current keyword policy after expansion', async t => {
    const f = setup(t, { active });
    let reads = 0;
    f.onebot.call = async () => {
      reads++;
      const next = structuredClone(f.cfg);
      next.store.blacklistKeywords = ['new rule'];
      setRuntimeConfig(next);
      return { messages: [{ time: now(), user_id: 77, message: 'NEW RULE' }] };
    };
    await f.send(message(group, 1, '', [forward]));
    assert.equal(reads, 1);
    assert.equal(f.row(group, 1), null);
    assert.deepEqual(f.commands, []);
    assert.deepEqual(f.effects, []);
  });
}
