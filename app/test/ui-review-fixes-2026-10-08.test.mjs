// 2026-10-08 全量审查里修掉的那批控制台缺陷的**源码锚点**。
//
// 为什么用锚点而不是行为用例：这几处要么靠"模块导出 vs window 全局"的差异（沙箱把模块拍平成
// 普通脚本，函数恰好成了全局，行为用例根本测不出来 —— 当初 window.switchTab 就是这么混过 CI 的），
// 要么靠时序（渲染完才挂监听）、要么靠"某一处用没用某个函数"。这些只有盯着源码才咬得住。
//
// 两个必须守住的规矩：
//   ① 匹配前先剥注释：注释里复述一遍旧写法（本项目注释习惯很好，很容易写到）会让
//      "不许出现 X" 的断言被一条注释满足掉 —— 这条坑本仓踩过不止一次。
//   ② 断言要指向"那个调用点"，不是"某个文件里出现过"：所以每条都给出足够长的上下文片段。
import { settingsPage, settingsDom } from './helpers/settings-behavior.mjs';
import { appPage, appDom } from './helpers/app-behavior.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

/** 剥掉行注释与块注释（字符串里的 // 会被误伤，但本项目这些断言片段不涉及 URL 字面量）。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** 取某个函数/方法的源码体（从 `signature` 起、到下一个顶层 `}` 结束）。 */
function bodyOf(src, signature) {
  const start = src.indexOf(signature);
  assert.notEqual(start, -1, `源码里找不到 ${signature}（改名了？锚点要跟着改）`);
  const end = src.indexOf('\n}', start);
  return src.slice(start, end === -1 ? undefined : end);
}

test('总览页的两个入口不再碰 window.switchTab / 那个没人听的 qa-settings-section 事件', () => {
  const src = stripComments(read('ui/pages/overview.js'));
  assert.equal(/window\.switchTab/.test(src), false,
    'window 上没有 switchTab（它是 app.js 的模块导出），继续这么调只会在真机上抛 TypeError');
  assert.equal(/qa-settings-section/.test(src), false,
    '全仓没有 qa-settings-section 的监听者：派发它等于"以为换了分区、其实什么都没发生"');
  assert.ok(/import\s*\{[^}]*switchTab[^}]*\}\s*from\s*'\.\.\/app\.js'/.test(src),
    '要像 features.js 一样从 app.js import switchTab');
  // 「去更新 / 看详情」改走全局委托：锚点里必须带着分区键（分区键写错也是白搭）
  assert.ok(/overview-goto-onebot[^>]*data-open-settings="onebot"/.test(src),
    'OneBot 入口要带 data-open-settings="onebot"（onebot 是侧栏真有的分区 id）');
});

test('总览页的异常等级/状态复用常量表，且时间钉在上海时区', () => {
  const src = stripComments(read('ui/pages/overview.js'));
  assert.ok(/INCIDENT_SEVERITY_LABELS/.test(src) && /INCIDENT_STATE_LABELS/.test(src),
    'severity/state 的中文名要用 core/constants.js 的那份表（自己抄一份必然与服务端取值漂掉）');
  // 服务端取值是 warning / acknowledged；自己写 warn / acked 时会把英文原样漏到界面上
  assert.equal(/warn:\s*'警告'/.test(src), false, '不许再自己写一份 warn 键的小表');
  assert.equal(/acked:\s*'已确认'/.test(src), false, '不许再自己写一份 acked 键的小表');
  assert.ok(/ZONE_OFFSET_MS/.test(src), '日期/日切要按上海时区算（与服务端 todayKey 同口径）');
  assert.equal(/\bgetHours\(|\bgetMonth\(|\bgetDate\(/.test(src), false,
    '本地时区取值会让非 UTC+8 的管理员看到"今天的柱子是 0"、时间戳与别的页对不上');
});

test('会话列表的"滚到底加载更多"挂在渲染里，而不是 init 末尾（首启会提前 return 跳过）', () => {
  const src = stripComments(read('ui/pages/sessions.js'));
  assert.ok(/import\s*\{[^}]*initSessionScrollLoader[^}]*\}\s*from\s*'\.\.\/core\/dom-util\.js'/.test(src),
    'sessions.js 要 import initSessionScrollLoader');
  const body = bodyOf(src, 'function renderSessionList()');
  assert.ok(/initSessionScrollLoader\(\)/.test(body),
    '监听要挂在 renderSessionList 里：首次启动配置没填好时 init 会提前 return，那一刻 #session-list 还不存在');
});

test('存档列表的行可键盘进入（role/tabindex + Enter/Space）', () => {
  const src = stripComments(read('ui/pages/chat.js'));
  assert.ok(/class="chat-item[^"]*"\s+data-key="\$\{esc\(c\.key\)\}"\s+role="button"\s+tabindex="0"/.test(src),
    '存档行要带 role="button" tabindex="0"（否则 Tab 直接跳过整列，只能点鼠标）');
  assert.ok(/event\.key !== 'Enter' && event\.key !== ' '/.test(src),
    '要有 Enter/Space 的 keydown 处理（与「会话」列表同一口径）');
});

test('思考档位：重画后点击、键盘和焦点各响应一次', settingsDom, async t => {
  const { window, doc, $, $$, field } = settingsPage(t, 'api');
  const stops = { off: {}, low: {}, medium: {}, high: {} };
  let old = $('#thinking-seg');
  for (let round = 0; round < 2; round++) {
    window.syncThinkingUi('https://fixture.invalid/model', stops, false);
    const seg = field('thinking-seg');
    assert.ok(seg !== old);
    old = seg;
    assert.equal($$('#thinking-seg > .seg-pill').length, 1);
    const buttons = $$('#thinking-seg > .seg-item');
    assert.deepEqual(buttons.map(b => b.dataset.v), Object.keys(stops));
    const pill = $('#thinking-seg > .seg-pill');
    buttons.forEach((b, i) => {
      Object.defineProperties(b, {
        offsetLeft: { value: 80 * i }, offsetWidth: { value: 78 }
      });
    });
    let clicks = 0;
    seg.addEventListener('click', () => { clicks++; });
    for (const [key, target] of [['', 1], ['ArrowRight', 2], ['ArrowLeft', 1],
      ['ArrowDown', 2], ['ArrowUp', 1], ['Home', 1], ['End', 1]]) {
      // 现有实现中 Home 和 End 的步长等于总格数，取模后会再点当前项。
      const start = clicks;
      if (key) {
        const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        $('#thinking-seg .selected').dispatchEvent(event);
        assert.equal(event.defaultPrevented, true);
        assert.ok(doc.activeElement === buttons[target]);
      } else buttons[target].click();
      await new Promise(resolve => window.requestAnimationFrame(resolve));
      assert.equal(clicks, start + 1);
      assert.equal($$('#thinking-seg .selected').length, 1);
      assert.ok($('#thinking-seg .selected') === buttons[target]);
      assert.equal(pill.style.getPropertyValue('--pill-x'), 80 * target + 'px');
      assert.equal(pill.style.getPropertyValue('--pill-w'), '78px');
    }
  }
});

test('外观面板以"当前生效的外观"渲染，而不是已保存的配置（否则切走再切回会显示旧选择）', () => {
  const src = stripComments(read('ui/pages/settings-appearance.js'));
  const body = bodyOf(src, 'function renderAppearanceBlock(c)');
  assert.ok(/\.\.\.currentAppearance\(\)/.test(body),
    'renderAppearanceBlock 要把 currentAppearance() 铺在最上层：外观是"点了就生效、保存才落盘"的');
});

test('数字字段不再用 `|| 默认值` 吃掉显式的 0', () => {
  const src = stripComments(read('ui/pages/settings-save.js'));
  assert.ok(/function numKeep\(/.test(src), '要有一个"显式 0 留住"的取数助手');
  for (const [id, key] of [
    ['cfg-draindelay', 'drainDelayMs'],
    ['cfg-temperature', 'temperature'],
    ['cfg-pro-prob', 'probability'],
    ['cfg-bylength', 'byLengthMs']
  ]) {
    assert.ok(new RegExp(`numKeep\\(val\\('#${id}'`).test(src),
      `#${id}（${key}）要用 numKeep：min="0" 的控件里 0 是合法值（0 = 不等 / 贪心解码 / 从不主动开口）`);
  }
  // 旧写法整体不许再出现（这四处都是 min="0" 的控件）
  for (const bad of [
    /Number\(val\('#cfg-draindelay'[^)]*\)\)\s*\|\|\s*1200/,
    /Number\(val\('#cfg-temperature'[^)]*\)\)\s*\|\|\s*0\.8/,
    /Number\(val\('#cfg-pro-prob'[^)]*\)\)\s*\|\|\s*0\.25/,
    /Number\(val\('#cfg-bylength'[^)]*\)\)\s*\|\|\s*20/
  ]) {
    assert.equal(bad.test(src), false, `旧写法还在：${bad}`);
  }
});

// ── 二轮（2026-10-08 下午）审查修掉的那批：同样是"改在另一个调用点"就容易漏的地方 ──

test('三处列表的行都可键盘进入（会话 / 存档 / 会话记忆口径一致）', () => {
  // 会话记忆那一列原来漏了（只有会话与存档做了），Tab 会跳过整列。
  const mem = stripComments(read('ui/pages/memory.js'));
  assert.ok(/class="chat-item[^"]*"\s+data-key="\$\{esc\(key\)\}"\s+role="button"\s+tabindex="0"/.test(mem),
    '会话记忆的行要有 role="button" tabindex="0"');
  assert.ok(/event\.key !== 'Enter' && event\.key !== ' '/.test(mem), '要有 Enter/Space 的 keydown');
  for (const file of ['ui/pages/sessions.js', 'ui/pages/chat.js']) {
    const src = stripComments(read(file));
    assert.ok(/role="button"\s+tabindex="0"/.test(src), `${file} 的行也要能键盘进入（口径统一）`);
  }
});

test('用量表的行可键盘打开明细（tr 不是原生可聚焦元素，得自己补）', () => {
  const src = stripComments(read('ui/pages/usage.js'));
  assert.ok(/tr\.tabIndex = 0/.test(src) && /tr\.setAttribute\('role', 'button'\)/.test(src),
    '渲染后要给 tr[data-key] 补 tabindex/role');
  assert.ok(/host\.addEventListener\('keydown'/.test(src), '要有键盘打开明细的委托处理');
  assert.equal(/host\.addEventListener\('click'[\s\S]{0,200}openUsageBreakdown/.test(src), true,
    '点击那条路要保留');
});

test('异常处理三个动作从点击到失败期间禁用，失败可见且恢复，取消不写入', appDom, async t => {
  const { w, $ } = appPage(t);
  w.renderIncidentFeaturePageImpl({}, {}, [{ id: 'a/b', state: 'open' }, { id: 'x/y', state: 'resolved' }]);
  const calls = [], alerts = [];
  let rejectRequest;
  let reloads = 0;
  w.loadIncidentFeaturePage = async () => { reloads += 1; };
  w.alert = msg => alerts.push(msg);
  w.api = (url, options) => {
    calls.push([url, options.method, JSON.parse(options.body)]);
    return new Promise((_, reject) => { rejectRequest = reject; });
  };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  w.askForConfirmation = async () => false;
  w.prompt = () => '   ';
  for (const name of ['resolve', 'delete']) {
    const button = $('[data-incident-' + name + ']');
    button.click();
    await tick();
    assert.equal(button.disabled, false);
    assert.equal(calls.length, 0);
  }
  w.askForConfirmation = async () => true;
  w.prompt = () => '  done  ';
  for (const [name, route, method, body] of [
    ['ack', 'a%2Fb/acknowledge', 'POST', {}],
    ['resolve', 'a%2Fb/resolve', 'POST', { resolution: 'done' }],
    ['delete', 'x%2Fy', 'DELETE', { confirm: true }]
  ]) {
    const button = $('[data-incident-' + name + ']');
    button.click();
    assert.equal(button.disabled, true);
    await tick();
    assert.equal(button.disabled, true);
    assert.deepEqual(calls.splice(0), [['/api/incidents/' + route, method, body]]);
    rejectRequest(new Error(name + ' failed'));
    await tick();
    assert.equal(button.disabled, false);
    assert.deepEqual(alerts.splice(0), [name + ' failed']);
  }
  assert.equal(reloads, 0);
});

test('外观面板的自定义强调色输入框取"当前生效值"，不留第二个真源', () => {
  const src = stripComments(read('ui/pages/settings-appearance.js'));
  assert.equal(/c\.ui\?\.accent/.test(src), false,
    '面板里不许再直接读已保存的 c.ui.accent（那会让"改了没保存"在切走再切回时被清空）');
  assert.ok(/id="cfg-accent"[^>]*value="\$\{esc\(cur\.customAccent \? cur\.accent : ''\)\}"/.test(src),
    '要取当前生效的 cur.customAccent / cur.accent');
});

test('侧栏的宽/窄屏判据读 CSS 的计算值，不量宽度（会被 260ms 过渡骗到）', () => {
  const src = stripComments(read('ui/core/side-nav.js'));
  assert.ok(/getComputedStyle\(pill\)\.display !== 'none'/.test(src), '要用滑块的计算 display 判窄屏那套');
  assert.equal(/offsetWidth \|\| 0\) < 100/.test(src), false, '不许用宽度阈值（过渡中读到的是旧值）');
  // 注意用 [\s\S] 而不是 \n：这个文件是 CRLF，写死 \n 会永远匹配不上（实测踩到）
  assert.ok(/positionPill\(doc\);[\s\S]{0,80}const collapsed = collapsedNow/.test(src),
    '要先建滑块再判收起态（否则读不到它的 display）');
});

test('Esc 只点最上层的关闭按钮，退场后才轮到下层', appDom, async t => {
  const { w, doc, start } = appPage(t);
  await start();
  const clicks = [];
  const overlays = ['底层', '顶层'].map(head => {
    const overlay = w.modelModalShell({ head, body: '' });
    overlay.querySelector('.model-modal-close').addEventListener('click', () => clicks.push(head));
    return overlay;
  });
  const key = value => doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: value, bubbles: true }));
  key('Enter');
  assert.deepEqual(clicks, []);
  key('Escape');
  assert.deepEqual(clicks, ['顶层']);
  assert.equal(overlays[1].dataset.closing, '1');
  assert.equal(overlays[0].classList.contains('closing'), false);
  overlays[1].dispatchEvent(new w.Event('transitionend'));
  assert.equal(overlays[1].isConnected, false);
  key('Escape');
  assert.deepEqual(clicks, ['顶层', '底层']);
  overlays[0].dispatchEvent(new w.Event('transitionend'));
  assert.equal(overlays[0].isConnected, false);
  key('Escape');
  assert.deepEqual(clicks, ['顶层', '底层']);
});
