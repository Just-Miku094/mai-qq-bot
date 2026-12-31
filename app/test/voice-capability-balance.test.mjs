import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-voice-capability-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { selectTurnTools } = await import('../src/core/turn-executor-capabilities.js');
const { openAiToolsToMcpSpecs } = await import('../src/maibot/acp-mcp-server.js');
const { buildAcpPromptBlocks } = await import('../src/maibot/acp-client.js');
const { fishBudget } = await import('../src/llm/fish-request.js');
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const now = Date.parse('2026-12-26T23:00:00+08:00');
function frozen(t) {
  t.mock.timers.enable({ apis: ['Date'], now });
}

function choose(text, elapsed, extra = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.tts = { enabled: extra.enabled !== false, provider: 'fish', apiKey: 'fixture', model: 's3-pro-free' };
  cfg.humanize.enabled = cfg.humanize.actions.enabled = true;
  cfg.humanize.actions.voiceCooldownMs = 90000;
  cfg.platform = { ...cfg.platform, qqVoice: true, perGroup: { a: { qqVoice: true } } };
  setRuntimeConfig(cfg);
  const kind = extra.kind || 'group';
  const chatKey = kind + ':a';
  const agent = {
    getIdentityPilot: () => null,
    memory: { getMember: () => extra.cold ? null : ({ relationship: { interactions: 19 } }) },
    onebot: { selfId: 'bot' },
    actionMemory: new Map([[chatKey, { at: { voice: now - elapsed } }]])
  };
  const entry = { senderId: 'a', mentionsSelf: true, text, chatKey, eventKind: 'message', ts: now, ...extra.entry };
  const caps = selectTurnTools({
    agent, cfg, persona: cfg.persona, chatKey, chatId: 'a', kind, selfNickname: 'bot',
    stickerEnabled: true, triggerEntries: [entry, ...(extra.rest || [])],
    recentEntries: extra.history || [], proactive: false, wakeNote: '', manual: false, paced: false
  });
  const names = caps.toolDefs.map(tool => tool.name);
  assert.deepEqual(caps.openAiTools.map(t => t.function.name), names);
  const tools = openAiToolsToMcpSpecs(caps.openAiTools);
  const blocks = buildAcpPromptBlocks([
    { role: 'system', content: caps.baseSystemPrompt },
    { role: 'user', content: caps.voiceHint || text }
  ], { hasTools: true, compactSystem: true });
  if (caps.voiceHint) assert.equal(JSON.parse(blocks[1].text).content, caps.voiceHint);
  const available = tools.has('send_voice');
  assert.equal(available, names.includes('send_voice'));
  if (!available) assert.doesNotMatch(caps.voiceHint, /send_voice/);
  assert.equal(cfg.platform.perGroup.a.qqVoice, true);
  const native = tools.has('send_qq_voice');
  if (kind === 'group' && !native) assert.doesNotMatch(caps.baseSystemPrompt, /send_qq_voice/);
  return { available, hint: caps.voiceHint, native };
}

test('明确想听只守实际冷却，主动语音有独立间隔，普通聊天继续打字', t => {
  frozen(t);
  for (const kind of ['group', 'private']) {
    const plan = (text, age) => choose(text, age, { kind });
    const ask = '给我发条语音吧';
    assert.equal(plan(ask, 89999).available, false);
    assert.equal(plan(ask, 90000).available, true);
    assert.equal(plan('我明天要面试', 239999).available, false);
    assert.equal(plan('我明天要面试', 240000).available, true);
    for (const text of ['我终于考上了', '明天给我打气', '晚安啦', '今天有点累', '我想哭', '好久不见']) {
      const result = plan(text, 900000);
      assert.ok(result.available, text);
      assert.equal(result.native, false, text);
      assert.match(result.hint, /首选 send_voice/);
      assert.match(result.hint, /meaning.*done:true/);
    }
    for (const text of ['今天午饭吃了面条', '撒个娇吧', '我今天没考上', '如果我终于考上了', '她说我好紧张', '早上好，今天几点开服', '电脑又抽风了', '我朋友今天有点累', '这个角色好难啊', '这台机器废了', '哈哈哈你真可爱']) {
      assert.equal(plan(text, 900000).available, false, text);
    }
  }
});

test('明确文字、冷却、任务、翻译、陌生或混杂的群聊不被新机会覆盖', t => {
  frozen(t);
  for (const [text, extra] of [
    ['只打字，我没带耳机，我明天要面试'], ['帮我写一段代码，给我打气'], ['我好紧张，只回四个字'],
    ['翻译一下', { history: [{ ts: now - 900000, self: true, text: '[语音2秒] ただいま' }] }],
    ['今天有点累', { cold: true }], ['我明天要面试', { entry: { mentionsSelf: false } }],
    ['我终于考上了', { entry: { reply: { senderId: 'b' } } }],
    ['我想哭', { rest: [{ senderId: 'b', mentionsSelf: true, text: '安慰我一下' }] }],
    ['好久不见', { history: [{ ts: now - 8000, text: '在开会', senderId: 'a', mentionsSelf: true }] }]
  ]) {
    const result = choose(text, 900000, extra);
    assert.equal(result.available || result.native, false, text);
  }
  assert.equal(choose('我终于考上了', 900000, { enabled: false }).available, false);
  const release = fishBudget(dataDir).start(30000);
  try {
    assert.equal(choose('我明天要面试', 900000).available, false);
    assert.equal(choose('我想听你的声音', 900000).available, false);
  } finally {
    release({ success: true });
  }
});

test('连写点名只认本人短邀请，引用、相似昵称、冒名和泛话题仍守原边界', t => {
  frozen(t);
  const call = (text, entry = {}) => choose(text, 90000, { cold: true, entry: { mentionsSelf: false, ...entry } });
  assert.equal(call('bot给我发条语音吧').available, true);
  assert.equal(call('bot我想听你的声音').available, true);
  for (const text of ['botany给我发条语音', 'bot给别人发条语音', 'bot给我发条语音这句话怎么翻译', 'bot我今天好累']) {
    assert.equal(call(text).available, false, text);
  }
  assert.equal(call('bot给我发条语音', { reply: { senderId: 'b' } }).available, false);
});

test('同人短闲聊只在三轮后首选语音，守住普通群六私四间隔与二十分钟窗口', t => {
  frozen(t);
  for (const kind of ['private', 'group']) {
    const text = '那就这么说定啦';
    const history = Array.from({ length: 6 }, (_, i) => [
      { ts: now - (6 - i) * 60000, senderId: 'a', text: '继续聊' },
      { ts: now - (6 - i) * 60000 + 1000, self: true, text: '接一句' }
    ]).flat();
    const pick = (rows, age = 3600000, extra = {}) =>
      choose(text, age, { kind, history: rows, ...extra });
    const first = /首选 send_voice/;
    const three = history.slice(-6);
    const two = history.slice(-4);
    const result = pick(three);
    assert.match(result.hint, first);
    assert.equal(result.native, false);
    assert.doesNotMatch(pick(two).hint, first);
    assert.doesNotMatch(pick([...two, two.at(-1)]).hint, first);
    for (const patch of [{ senderId: 'b' }, { chatKey: 'group:b' }, { ts: now - 1200001 }]) {
      assert.doesNotMatch(pick([{ ...three[0], ...patch }, ...three.slice(1)]).hint, first);
    }
    const sufficient = history.slice(kind === 'group' ? 0 : 4);
    assert.doesNotMatch(pick(sufficient.slice(2), 1200000).hint, first);
    assert.doesNotMatch(pick(sufficient, 1199999).hint, first);
    assert.match(pick(sufficient, 1200000).hint, first);
    for (const entry of [
      { media: [{ kind: 'image' }] }, { reply: { senderId: 'bot' } },
      ...['在哪里', '这个可以吗', '今晚要开会', '帮忙找一下', '给她说一声', '看看新版本', '我没带耳机', '别出声', '刚才是啥意思', '今天只打字'].map(text => ({ text }))
    ]) assert.doesNotMatch(pick(three, 3600000, { entry }).hint, first);
    assert.doesNotMatch(pick(three, 3600000, { rest: [{ text: '还有一句', senderId: 'a', mentionsSelf: true }] }).hint, first);
    if (kind === 'group') assert.doesNotMatch(pick(three, 3600000, { entry: { mentionsSelf: false } }).hint, first);
  }
});
