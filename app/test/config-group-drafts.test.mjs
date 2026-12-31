import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settingsDom, settingsPage } from './helpers/settings-behavior.mjs';
import { legacySliderToProbability } from '../src/core/tier-slider.js';

const fixture = t => {
  const page = settingsPage(t);
  const { config, window, render, field } = page;
  config.allow = { groups: ['11', '22'], private: [] };
  Object.assign(config.conversation, { unifiedMode: false, groupModes: { 11: 'legacy', extra: 'lifecycle' } });
  Object.assign(config.store, { unifiedTier: false, sliderMode: 'probability', groupSliderPos: { 11: 0, extra: 83.7 } });
  const writes = [];
  window.api = async (url, opts = {}) => {
    if (!opts.method || opts.method === 'GET') return {};
    writes.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, config: structuredClone(config) };
  };
  window.api.protection = 'scoped-v1';
  const change = (id, value, name = 'change') => {
    field(id).value = value;
    field(id).dispatchEvent(new window.Event(name, { bubbles: true }));
  };
  render('chat');
  return { ...page, change, writes };
};

const sections = [
  {
    key: 'conversation', branch: 'conversation', property: 'groupModes', value: '"legacy"',
    invalid: ['"invalid"', '1', 'false', '""'], valid: { 11: 'legacy', 22: 'threaded', extra: 'lifecycle' },
    edit: p => p.change('conversation-group-mode', 'threaded'), edited: 'threaded'
  },
  {
    key: 'tier', branch: 'store', property: 'groupSliderPos', value: '0',
    invalid: ['-1', '100.1', '1e999', '"50"', 'false', '""'], valid: { 11: 0, 22: 100, extra: 83.7 },
    edit: p => p.change('ctx-tier-slider-g', '12.5', 'input'), edited: 12.5
  }
];

for (const { key, branch, property, value, invalid, valid, edit, edited } of sections) {
  const hidden = key + '-group-json';
  const select = key + '-group-select';
  const clear = key + '-group-clear-btn';
  const unpack = patch => patch[branch][property].__replace__;
  test(key + ' 损坏、控件缺失均拦截同步收集和普通/静默保存，不回显损坏内容', settingsDom, async t => {
    const p = fixture(t);
    const el = p.field(hidden);
    const badNames = ['', ' ', '__proto__', 'constructor', 'prototype', 'toString', '__replace__'];
    const badValues = ['null', '{}', '[]', ...invalid];
    const cases = [
      '', ' ', '{', 'null', '[]', 'false', '1', '""', '{"11":' + value + ',"extra":"bad-draft"}',
      '{"11":' + value + ',"11":' + value + '}',
      ...badNames.map(id => '{"' + id + '":' + value + '}'),
      ...badValues.map(v => '{"11":' + value + ',"extra":' + v + '}')
    ];
    const guard = e => /分群/.test(e.message) && /重读配置/.test(e.message) && !e.message.includes('bad-draft');
    for (const raw of cases) {
      el.value = raw;
      assert.throws(p.collect, guard);
      await assert.rejects(p.window.saveConfig(), guard);
      await assert.rejects(p.window.saveConfig({ quiet: true }), guard);
      assert.ok(el.value === raw);
    }
    el.remove();
    assert.throws(p.collect, guard);
    await assert.rejects(p.window.saveConfig(), guard);
    assert.equal(p.writes.length, 0);
    p.render('messageTypes');
    assert.equal(p.collect().section, 'messageTypes');
  });

  test(key + ' 损坏后换群、增改与删除均不改写隐藏草稿，放弃本区后可重试', settingsDom, async t => {
    const p = fixture(t);
    const el = p.field(hidden);
    const raw = '{"11":"bad-draft"';
    el.value = raw;
    p.change(select, '22');
    edit(p);
    assert.ok(el.value === raw);
    p.field(clear).click();
    assert.ok(el.value === raw);
    assert.equal(p.state.settingsDirty, true);
    const result = p.field('cfg-save-result');
    assert.match(result.textContent, /分群/);
    assert.ok(![result.title, result.textContent].some(s => s.includes('bad-draft')));
    await assert.rejects(p.window.saveConfig(), /分群/);
    assert.equal(p.writes.length, 0);
    p.field('discard-cfg-btn').click();
    assert.equal(p.state.settingsDirty, false);
    assert.deepEqual(unpack(p.patch()), p.config[branch][property]);
    p.change(select, '22');
    edit(p);
    await p.window.saveConfig();
    assert.equal(p.writes.length, 1);
    assert.equal(p.writes[0].url, '/api/config');
    assert.deepEqual(unpack(p.writes[0].body), { ...p.config[branch][property], 22: edited });
  });

  test(key + ' 保留不在名单的覆盖，删除最后一项时仅提交一次空替换', settingsDom, async t => {
    const p = fixture(t);
    p.config[branch][property] = { ...valid };
    p.render('chat');
    assert.deepEqual(unpack(p.patch()), valid);
    const ids = Array.from(p.field(select).options, o => o.value);
    assert.deepEqual(ids, ['11', '22', 'extra']);
    p.field(clear).click();
    assert.equal(p.state.settingsDirty, true);
    assert.deepEqual(unpack(p.patch()), { 22: valid[22], extra: valid.extra });
    for (const id of ['22', 'extra']) {
      p.change(select, id);
      p.field(clear).click();
    }
    assert.deepEqual(unpack(p.patch()), {});
    assert.equal(p.writes.length, 0);
    await p.window.saveConfig();
    assert.equal(p.writes.length, 1);
    assert.deepEqual(unpack(p.writes[0].body), {});
  });

  test(key + ' 未覆盖的群点清除不标脏，损坏后不抢写另一张表', settingsDom, async t => {
    const p = fixture(t);
    const other = key === 'tier' ? 'conversation-group-json' : 'tier-group-json';
    const source = p.field(hidden);
    const before = source.value;
    p.field(select).value = '22';
    p.field(clear).click();
    assert.equal(source.value, before);
    assert.equal(p.state.settingsDirty, false);
    const intact = p.field(other).value;
    source.value = '[';
    edit(p);
    p.field(clear).click();
    assert.equal(p.field(other).value, intact);
    await assert.rejects(p.window.saveConfig(), /分群/);
    assert.equal(p.writes.length, 0);
    source.value = before;
    assert.deepEqual(unpack(p.patch()), p.config[branch][property]);
  });

  test(key + ' 无效存量不会被渲染为整表清空或可编辑的局部映射', settingsDom, t => {
    const p = fixture(t);
    for (const map of [null, [], '', { extra: null }, { extra: 'bad-draft' }]) {
      p.config[branch][property] = map;
      if (key === 'tier') p.config.store.sliderMode = '';
      p.render('chat');
      assert.throws(p.collect, /分群/);
      assert.equal(p.field(hidden).value.includes('bad-draft'), false);
    }
    delete p.config[branch][property];
    p.render('chat');
    assert.deepEqual(unpack(p.patch()), {});
    assert.equal(p.writes.length, 0);
  });
}

test('旧四段位置先转成概率，重新载入不重复换算，保留小数和边界', settingsDom, t => {
  const p = fixture(t);
  const positions = { 11: 5, 22: 55, 33: 95, extra: 37.5, '001': 20 };
  const expected = Object.fromEntries(Object.entries(positions).map(([k, v]) => [k, legacySliderToProbability(v)]));
  for (const mode of ['', undefined]) {
    Object.assign(p.config.store, { sliderMode: mode, groupSliderPos: positions });
    p.render('chat');
    const { store } = p.patch();
    assert.equal(store.sliderMode, 'probability');
    assert.deepEqual(store.groupSliderPos.__replace__, expected);
    Object.assign(p.config.store, { sliderMode: store.sliderMode, groupSliderPos: store.groupSliderPos.__replace__ });
    p.render('chat');
    assert.deepEqual(p.patch().store.groupSliderPos.__replace__, expected);
  }
});

test('强度旧格式无法解释时不生成局部替换', settingsDom, t => {
  const p = fixture(t);
  Object.assign(p.config.store, { sliderMode: 'unsupported', groupSliderPos: { 22: 50 } });
  p.render('chat');
  assert.throws(p.collect, /分群/);
  assert.equal(p.writes.length, 0);
});

test('跨版本状态只读核对未改的覆盖表，拒绝普通和静默写回', settingsDom, async t => {
  const p = fixture(t);
  const snapshot = p.patch();
  delete p.state.groupOverrides;
  assert.deepEqual(p.patch(), snapshot);
  for (const quiet of [false, true]) await assert.rejects(p.window.saveConfig({ quiet }), /分群设置组件已更新/);
  for (const id of ['conversation-group-json', 'tier-group-json']) {
    const field = p.field(id);
    const original = field.value;
    for (const value of ['{}', 'invalid']) {
      field.value = value;
      assert.throws(p.collect, /分群设置组件已更新/);
    }
    field.value = original;
  }
  assert.equal(p.writes.length, 0);
});
