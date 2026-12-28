// 插件页版式的跨文件守卫（2026-10-17）：
//   · 窄屏的筛选面板必须真的收起 —— 这里钉的是"选择器权重够不够"，因为我第一版就栽在这：
//     `@media (max-width:900px) { .plugin-facets { display:none } }` 写在基础规则
//     `.plugin-facets { display:flex }` **前面**，同权重下后出现的赢，窄屏照样把整条筛选
//     堆在卡片上方（实测 railDisplay=flex、gridTop=988）。行为层面在浏览器里量过，
//     这条只防"下一个人把选择器改回去"。
//   · 发布页是"左三步 + 右结构"两栏，窄了收成一列。
import { readConsoleCss } from './helpers/console-css.mjs';
import assert from 'node:assert/strict';
import { pluginPage, pluginDom, pluginIndex } from './helpers/plugins-page.mjs';
import { test } from 'node:test';

/** 拿到包含某个选择器的那一个 @media 块（同一 query 在文件里有好几处 —— 只看第一个会拿错）。 */
function mediaBlock(css, query, needle = '') {
  let from = 0;
  while (true) {
    const start = css.indexOf(`@media ${query}`, from);
    if (start === -1) return '';
    let depth = 0;
    let end = -1;
    for (let i = css.indexOf('{', start); i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    if (end === -1) return '';
    const block = css.slice(start, end);
    if (!needle || block.includes(needle)) return block;
    from = end;
  }
}

test('窄屏筛选：收起规则的选择器要压过基础规则（否则窄屏照样堆在卡片上方）', () => {
  const css = readConsoleCss();
  const block = mediaBlock(css, '(max-width: 900px)', '.plugin-facets');
  assert.ok(block, '找不到 900px 的媒体查询');
  assert.ok(/\.plugin-layout \.plugin-facets\s*\{\s*display:\s*none/.test(block),
    '收起规则必须是 `.plugin-layout .plugin-facets`（同权重会被后面的 `.plugin-facets{display:flex}` 顶回来）');
  assert.ok(/\.plugin-layout\.is-filters-open \.plugin-facets\s*\{[^}]*display:\s*flex/.test(block),
    '展开时要把它显示回来');
  // 基础规则在后面才写 display:flex —— 这正是需要提权重的原因，位置变了这条就该重新看。
  // ⚠️ 比的是**这一块**的位置：`css.indexOf('@media (max-width: 900px)')` 拿的是全文件第一个
  // 900px 查询（布局那块），拿它比的话把插件块搬到基础规则前面也照样绿（2026-10-17 审查抓到）。
  const base = css.indexOf('.plugin-facets {');
  assert.ok(base > css.indexOf(block), '基础规则在本块之后（权重问题仍成立）');
  assert.ok(/display:\s*flex/.test(css.slice(base, css.indexOf('}', base))), '基础规则仍是 display:flex');
});

test('筛选按钮：六条筛选路径在 900px 自动收起，在 901px 保持展开', pluginDom, async t => {
  for (const width of [900, 901]) {
    const { $, click, calls } = await pluginPage(t, { width });
    const toggle = $('.plugin-filter-toggle[data-plugin-filters="1"]');
    const panel = $('.plugin-layout');
    const check = open => {
      assert.equal(panel.classList.contains('is-filters-open'), open);
      assert.equal(toggle.getAttribute('aria-expanded'), String(open));
    };
    check(false);
    for (const action of ['tag', 'range="installed"', 'category', 'only-installed', 'hide-revoked', 'clear']) {
      await click('[data-plugin-filters]');
      check(true);
      await click(`#plugins-facets [data-plugin-${action}]`);
      check(width > 900);
      if (width > 900) await click('[data-plugin-filters]');
      check(false);
    }
    assert.equal($('#plugins-facets [data-plugin-clear]'), null);
    assert.equal(calls.length, 3, '筛选只重绘本地数据');
  }
});

test('发布页：步骤在左边、结构在右边', pluginDom, async t => {
  const { $, $$, click } = await pluginPage(t);
  const pane = $('[data-plugin-pane-body="publish"]');
  assert.ok(pane.hidden);
  await click('.plugin-publish-cta');
  assert.equal(pane.hidden, false);
  const grid = pane.querySelector('.plugin-publish-grid');
  assert.deepEqual(Array.from(grid.children, el => el.className), ['plugin-steps', 'plugin-publish-side']);
  assert.equal($$('.plugin-publish-grid .plugin-steps > li').length, 3);
  assert.match(grid.lastElementChild.querySelector('.plugin-tree').textContent, /plugin\.json/);
});

test('发布页：两栏宽度可收，窄了收成一列', () => {
  const css = readConsoleCss();
  assert.ok(/\.plugin-publish-grid\s*\{[^}]*grid-template-columns:[^;]*minmax/.test(css),
    '两栏宽度要用 minmax 约束（右栏可收）');
  assert.ok(mediaBlock(css, '(max-width: 1000px)', '.plugin-publish-grid').includes('.plugin-publish-grid'),
    '窄于 1000px 要收成一列');
});

test('整页限宽居中：页头/页签/卡片同一条内容列（宽屏不能贴左边）', () => {
  const css = readConsoleCss();
  // 1920 屏上原来整页贴左、右边空 750px —— 用户 2026-10-17 的「内容全堆在左侧」。
  assert.ok(/\.plugins-pane > \*\s*\{[^}]*max-width:\s*1200px[^}]*margin-inline:\s*auto/.test(css),
    '插件页的每个直接子块都要限宽 1200 并居中（与「用量」页 .usage-wrap 同一套口径）');
  // 卡片本身不再各自限宽：页面已经有上限，卡里再卡一次就会在卡内留空洞
  assert.equal(/\.plugin-detail \{[^}]*max-width: 1080px/.test(css), false,
    '详情卡别再单独限宽（会让正文与右栏之间空出一块）');
});

test('极端宽度：320px 下页签整块换行、Hero 收成两列（不拆词、不横向滚动）', () => {
  const css = readConsoleCss();
  // 页签行必须允许换行：`white-space: nowrap`（不拆词）之后不配 wrap，flex 不会收缩 —— 实测
  // 320px 时整页横向滚动
  const tabs = /\.plugin-tabs\s*\{[^}]*flex-wrap:\s*wrap/.test(css);
  assert.ok(tabs, '页签行要 flex-wrap: wrap');
  assert.ok(/\.plugin-tab\s*\{[^}]*white-space:\s*nowrap/.test(css), '页签标签不许拆词（"发布/插件"）');
  assert.ok(/\.plugin-publish-cta\s*\{(?:(?!\})[\s\S])*white-space:\s*nowrap/.test(css), '发布按钮同样不拆词');
  // 320px 的 Hero：三列（图标/正文/动作）挤不下，正文只剩 68px —— 收成两列、动作另起一行
  const narrow = mediaBlock(css, '(max-width: 640px)', '.plugin-hero');
  assert.ok(narrow, '要有 640px 的 Hero 断点');
  assert.ok(/\.plugin-hero\s*\{[^}]*grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\)/.test(narrow), 'Hero 收成两列');
  assert.ok(/\.plugin-detail-actions\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/.test(narrow), '动作区换到下一行');
});

test('图标 404：捕获不冒泡的 error 并回退到首字母', pluginDom, async t => {
  const index = pluginIndex();
  Object.assign(index.plugins[0], { name: 'alpha', icon: 'https://example.invalid/alpha.png' });
  const { $, window } = await pluginPage(t, { index });
  const img = $('.plugin-mono img');
  const tile = img.parentElement;
  assert.equal(img.dataset.fallback, 'A');
  img.dispatchEvent(new window.Event('error', { bubbles: false }));
  assert.equal(tile.querySelector('img'), null);
  assert.equal(tile.textContent, 'A');
});

test('索引里的名称、版本、动作参数与原型链能力名按纯文本渲染', pluginDom, async t => {
  const index = pluginIndex();
  const marker = '"><b data-leak>probe</b>';
  const id = 'alpha' + marker;
  const version = '2.0.0-' + marker;
  const capabilities = ['constructor', 'toString', 'unknown'];
  Object.assign(index.plugins[0], { id, name: marker, tags: [marker], version, capabilities });
  const state = { plugins: [{ id, enabled: true, installed: true, manifest: { version: '1.0.0', capabilities } }] };
  const { $, $$, page, settle } = await pluginPage(t, { index, state });
  const upgrade = $('#plugins-installed [data-plugin-action="upgrade"]');
  assert.equal(upgrade.textContent, '升级到 v' + version);
  assert.equal(upgrade.dataset.pluginId, id);
  assert.equal($('#plugins-facets [data-plugin-tag]').parentElement.textContent.includes(marker), true);
  assert.equal($('[data-leak]'), null);
  assert.equal(page.capText(capabilities), capabilities.join(' · '));
  const caps = $$('.plugin-caps-inline span[title]');
  assert.deepEqual(caps.map(el => el.textContent.trim()), capabilities);
  for (const el of caps) assert.ok(el.querySelector('svg rect'));
  $$('.plugin-card').find(el => el.dataset.pluginOpen === id).click();
  await settle();
  assert.equal($('[data-leak]'), null);
  assert.deepEqual($$('.pd-cap-name').map(el => el.textContent), capabilities);
  assert.equal($$('.pd-cap-ico svg rect').length, capabilities.length);
});

test('详情页 history：从目录压一条，相关插件只替换，连续关闭只退一步', pluginDom, async t => {
  const { click, window } = await pluginPage(t);
  const history = window.history;
  const actions = [];
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method].bind(history);
    history[method] = (state, ...rest) => {
      actions.push([method, state.pluginDetail]);
      return original(state, ...rest);
    };
  }
  history.back = () => actions.push(['back']);
  await click('.plugin-card[data-plugin-open="alpha"]');
  await click('.plugin-related-item[data-plugin-open="beta"]');
  assert.equal(history.state.pluginDetail, 'beta');
  await click('[data-plugin-close]');
  await click('[data-plugin-close]');
  assert.deepEqual(actions, [['pushState', 'alpha'], ['replaceState', 'beta'], ['back']]);
});

test('前台 popstate：从别的面恢复目录或详情时同步切回目录', pluginDom, async t => {
  const { $, click, pop } = await pluginPage(t);
  const catalog = $('[data-plugin-pane-body="catalog"]');
  await click('.plugin-card');
  for (const state of [null, { pluginDetail: 'beta' }]) {
    await click('[data-plugin-pane="installed"]');
    assert.ok(catalog.hidden);
    pop(state);
    assert.equal(catalog.hidden, false);
    assert.equal($('[data-plugin-pane="catalog"]').getAttribute('aria-selected'), 'true');
    assert.equal(Boolean($('.plugin-detail')), Boolean(state));
  }
});

test('后台或已卸载插件页不响应 popstate', pluginDom, async t => {
  const { $, click, pop, calls } = await pluginPage(t);
  await click('.plugin-card');
  await click('[data-plugin-pane="installed"]');
  const view = $('#view-plugins');
  const before = view.innerHTML;
  view.classList.remove('active');
  pop(null);
  assert.equal(view.innerHTML, before);
  view.removeAttribute('id');
  view.classList.add('active');
  pop({ pluginDetail: 'beta' });
  assert.equal(view.innerHTML, before);
  assert.equal(calls.length, 3);
});

test('列表视图窄屏可折行（320px 下不横向溢出）', () => {
  const css = readConsoleCss();
  const block = mediaBlock(css, '(max-width: 760px)', '.plugin-grid.is-list .plugin-card');
  assert.ok(block, '760px 媒体查询里要有列表档的窄屏规则');
  assert.match(block, /\.plugin-grid\.is-list \.plugin-card \{[^}]*flex-wrap:\s*wrap/,
    '列表行要允许折行（图标+标题+动作+作者+下载+时间一行放不下）');
  assert.match(block, /\.plugin-grid\.is-list \.plugin-card-head,[\s\S]*?min-width:\s*0/,
    'head/foot 要能收缩');
});
