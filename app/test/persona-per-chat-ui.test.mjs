// 按群人设控制台侧的守卫：入口、行结构、保存语义。
// 重点钉两件事：整份替换（才能删行）与"换卡时保留附加规则等非卡字段"。
import { settingsPage, settingsDom } from './helpers/settings-behavior.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('人设页有「按群人设」区块，行按会话渲染并可选择卡', () => {
  const js = read('ui/pages/persona.js');
  assert.ok(js.includes('id="persona-per-chat"'), '要有区块锚点');
  assert.ok(js.includes('data-per-chat="${esc(key)}"'), '每行带 chatKey');
  assert.ok(js.includes('class="per-chat-select"'), '每行一个选卡下拉');
  assert.ok(js.includes('跟随全局'), '要能改回跟随全局');
  assert.ok(js.includes('聊天白名单'), '没有行时提示先去白名单添加');
});

test('保存按群人设：跟随全局删行，换卡沿用全局行为档位', settingsDom, t => {
  const { $, state, config, render, patch } = settingsPage(t);
  config.persona.behaviorProfile = 'card';
  config.personaPerChat = {
    'group:11': { templateId: 'old', customRules: 'previous' },
    'private:22': { templateId: 'old', participation: 'passive' }
  };
  state.personaTemplates = {
    old: { name: 'A', builtin: true, text: 'first' },
    second: { name: 'B', text: 'next', behaviorProfile: 'grounded' }
  };
  render('persona');
  const select = key => $('[data-per-chat="' + key + '"] .per-chat-select');
  assert.equal(select('group:11').value, 'builtin:old');
  assert.equal(patch().personaPerChat.__replace__['group:11'].customRules, 'previous');
  select('group:11').value = '';
  select('private:22').value = 'custom:second';
  assert.deepEqual(patch().personaPerChat, {
    __replace__: { 'private:22': { participation: 'passive', roleText: 'next' } }
  });
  const page = read('ui/pages/persona.js');
  assert.ok(page.includes('perChatOptions(map[key], templates)'), '选项由纯函数生成');
});
