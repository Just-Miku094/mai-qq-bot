import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeAction, openEngine, runProbe, simulateTurn } from '../scripts/persona-local.mjs';
import { dialogues, dialogueReport, styleReport } from '../scripts/persona-dialogues.mjs';
import { personaCases } from '../scripts/persona-cases.mjs';

test('离线推理拒绝远程模型、截断、未知工具和额外字段', async () => {
  await assert.rejects(openEngine('https://example.invalid/test.gguf', '.'), /本机/);
  const invoke = (row, reason = 'eogToken') => decodeAction({ response: JSON.stringify(row), metadata: { stopReason: reason } });
  const valid = { text: '嗯', tools: ['send_voice'] };
  assert.deepEqual(invoke(valid), valid);
  assert.throws(() => invoke(valid, 'maxTokens'));
  for (const row of [null, { ...valid, note: '' }, { ...valid, tools: ['send_message'] }, { text: 42, tools: [] }]) {
    assert.throws(() => invoke(row), /结构/);
  }
});

test('合成多轮场景区分引用对象、说话人和当前未读消息', () => {
  const now = Date.now();
  const mixed = simulateTurn(dialogues.find((v) => v.id === 'mixed'), now);
  assert.equal(mixed.triggerEntries[0].reply.senderId, '333');
  assert.equal(mixed.triggerEntries[1].mentionsSelf, true);
  const pause = simulateTurn(dialogues[0], now);
  assert.deepEqual(pause.store.recent().map((m) => [m.read, m.self]), [[true, false], [true, true]]);
  assert.equal(pause.triggerEntries[0].read, false);
});

test('离线评测使用实际提示词构造器，不发送参考答案，汇总只保留编号和统计', async () => {
  const card = { roleText: '角色卡占位符', customRules: '自定义规则占位符' };
  let count = 0;
  const voiceCases = personaCases.filter((c) => c.group === 'voice');
  const seenVoice = new Set();
  const { report } = await runProbe({
    card, infer: async ({ messages }) => {
      assert.equal(messages.length, 2);
      assert.ok(messages[0].content.includes(card.roleText));
      assert.ok(!messages[1].content.includes(personaCases[0].reference.text));
      for (const item of voiceCases) {
        if (!messages[1].content.includes(item.input)) continue;
        seenVoice.add(item.id);
        assert.equal(messages[1].content.includes('优先用 send_voice'), item.reference.tools.includes('send_voice'), item.id);
      }
      if (messages[1].content.includes(dialogues[0].input)) {
        assert.ok(messages[1].content.includes(dialogues[0].history[0]));
        count++;
      }
      return { text: '模拟回复占位符', tools: [] };
    }
  });
  assert.equal(count, 1);
  assert.equal(seenVoice.size, 7);
  assert.equal(report.standard.cases, 47);
  assert.equal(report.contextual.cases, 12);
  assert.doesNotMatch(JSON.stringify(report), /占位符|小晴|测试花园/);
  await assert.rejects(runProbe({ card: {} }), /角色卡/);
});

test('多轮回应和风格分开统计，工具互动也不能冒充沉默', () => {
  const rows = dialogues.map((v) => ({ id: v.id, text: v.silent ? '' : '嗯', tools: [] }));
  assert.equal(dialogueReport(rows).passed, rows.length);
  rows[0].tools.push('send_poke');
  rows[2].text = '（挥手）怎么了？';
  assert.equal(dialogueReport(rows).passed, rows.length - 2);
  assert.throws(() => dialogueReport(rows.slice(1)));
  assert.equal(styleReport(rows).stageDirections, 1);
  assert.equal(styleReport(rows).questions, 1);
  assert.equal(styleReport(rows).repeatedLines, 6);
});

test('生命周期续聊只携带本轮语音提示，不重复静态心流', async () => {
  const { buildUserPrompt } = await import('../src/llm/prompt.js');
  const ctx = simulateTurn({ input: '想听你的声音' }, Date.now());
  ctx.lifecycleContinuation = true;
  ctx.heartflowContext = '心流占位符';
  ctx.voiceHint = '语音提示占位符';
  const prompt = buildUserPrompt(ctx);
  assert.equal(prompt.split(ctx.voiceHint).length, 2);
  assert.doesNotMatch(prompt, /心流占位符/);
  assert.ok(prompt.indexOf(ctx.voiceHint) < prompt.indexOf('想听你的声音'));
  assert.doesNotMatch(buildUserPrompt({ ...ctx, voiceHint: '' }), /语音提示占位符/);
});
