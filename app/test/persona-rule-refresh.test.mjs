import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootConsole } from './helpers/console-boot.mjs';

test('只修改附加规则后，已有聊天会话和空间提示词都采用新规则', async context => {
  const { app, request } = await bootConsole(context);
  const { buildSystemPrompt } = await import('../src/llm/prompt.js');
  const { buildMomentSystemPrompt, momentPersonaHash } = await import('../src/llm/moment-prompt.js');
  const { buildQzoneInteractionPrompt, qzoneInteractionPersonaHash } = await import('../src/llm/qzone-interaction-prompt.js');
  const { AcpSessionPool, computeAcpSystemHash } = await import('../src/maibot/acp-session-pool.js');
  const { buildAcpPromptBlocks } = await import('../src/maibot/acp-client.js');
  const { resolvePersona } = await import('../src/personas.js');
  const roleText = '对话示例里的花店在周末开门。';
  const original = '公开介绍时使用旧店名。';
  const replacement = '公开介绍时使用新店名。';
  const save = async persona => {
    const result = await request('POST', '/api/config', { persona });
    assert.equal(result.status, 200);
    return structuredClone(app.getConfig());
  };
  const before = await save({ roleText, customRules: original });
  const after = await save({ customRules: replacement });
  assert.equal(after.persona.roleText, roleText);
  assert.equal(after.persona.customRules, replacement);
  assert.deepEqual(after.personaPerChat, before.personaPerChat);

  const pool = new AcpSessionPool();
  const prepare = (config, chatKey) => {
    const persona = resolvePersona(config, chatKey);
    const messages = [
      { role: 'system', content: buildSystemPrompt({ persona, chatKey }) },
      { role: 'user', content: '【本次唤醒】\n介绍一下那家花店。' }
    ];
    const systemHash = computeAcpSystemHash({ messages, compactSystem: true });
    const turn = pool.prepareTurn({
      sessionKey: chatKey, systemHash, messages,
      buildSeedBlocks: () => buildAcpPromptBlocks(messages, { compactSystem: true })
    });
    return { ...turn, systemHash };
  };
  for (const key of ['group:1', 'private:2']) {
    const first = prepare(before, key);
    const sessionId = 'prior-' + key;
    pool.commitSuccess(key, { sessionId, systemHash: first.systemHash, mode: first.mode, snapshot: first.snapshot });
    const next = prepare(after, key);
    assert.equal(next.mode, 'seed');
    assert.equal(next.retireSessionId, sessionId);
    assert.notEqual(next.systemHash, first.systemHash);
    const text = next.promptBlocks.map(block => block.text || '').join('\n');
    assert.ok(text.includes(roleText) && text.includes(replacement));
    assert.ok(!text.includes(original));
  }
  for (const [build, digest] of [
    [buildMomentSystemPrompt, momentPersonaHash],
    [buildQzoneInteractionPrompt, qzoneInteractionPersonaHash]
  ]) {
    const prompt = build(after.persona);
    assert.ok(prompt.includes(roleText) && prompt.includes(replacement));
    assert.ok(!prompt.includes(original));
    assert.notEqual(digest(before.persona), digest(after.persona));
  }
});
