// ui/ 的**模块图契约**（2026-10-01，B 档 Step 2「全量 ESM 化」之后取代 ui-contract 的全局清单）。
//
// 背景：模块化之前，30 个 classic script 靠"全局词法环境"互相看见，于是有一份 249 条的
// uiSharedGlobals 清单 + 一个"引用必须登记在清单里"的契约用例。那层契约只保证"耦合是显式的"，
// 显式错了（拼错名字、漏 import）画面上是**静默 undefined**。改成 ES module 之后，
// 契约可以更强、也更简单：**跨文件引用只有一条合法路径 —— import**。
//
// 这个文件把六件事钉死：
//   ① 每个 import 都能解析：目标文件存在、导出的名字确实存在（拼错/漏 export 当场红）；
//   ② 未解析引用（除浏览器内建）为空 —— 想再冒出跨文件全局，必须显式改这个用例；
//   ③ 导出的绑定里不许有 let/var（跨文件可变状态一律挂 state；import 绑定只读，写它 TypeError）；
//   ④ 没有任何文件**写** import 出来的绑定（同上，这是模块化最容易踩的静默坑）；
//   ⑤ 模块求值期（顶层语句）跨文件引用不许指到"还在环上、又还没初始化"的 const/let（TDZ）；
//   ⑥ 不许再用改写全局来包裹渲染入口（接管请走 QARegistry）；window 上只允许两个显式对外面。
//
// **缺 espree / eslint-scope / globals 时整体跳过** —— 它们是 eslint 的依赖（devDependencies）。
// 生产/更新器环境按 D6 约定用 `npm ci --omit=dev`，那里没有它们；与 ui-smoke 缺 happy-dom
// 自动跳过是同一条约定（硬报错会让更新器环境变红）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createRequire } from 'node:module';

let espree = null;
let eslintScope = null;
let globalsPkg = null;
try {
  const require = createRequire(import.meta.url);
  espree = require('espree');
  eslintScope = require('eslint-scope');
  globalsPkg = require('globals');
} catch (e) {
  // 只放过"确实没装"；装了却加载失败（依赖升级后不再 hoist、包损坏）必须抛出
  // —— 否则这条最关键的模块图契约会静默跳过（2026-10-01 审查）。
  if (e?.code !== 'MODULE_NOT_FOUND') throw e;
}
const SKIP = espree && eslintScope && globalsPkg
  ? false
  : 'espree / eslint-scope / globals 未安装（devDependencies；--omit=dev 环境按约定跳过）';

// browser = window 上的东西；builtin = ES 内建（Error/Map/…）。两者都不算跨文件耦合。
const browserGlobals = new Set([
  ...Object.keys(globalsPkg?.browser ?? {}),
  ...Object.keys(globalsPkg?.builtin ?? {})
]);

const UI = path.resolve('ui');
const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
// script 清单的唯一真相源 = index.html（与 render-test / ui-smoke / ui-modules 同一口径）
const files = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1].replace(/^\//, ''));

const resolveSource = (from, source) => {
  assert.ok(source.startsWith('.'), `${from}: import 必须用相对路径（实际 ${source}）`);
  const abs = path.resolve(UI, path.dirname(from), source);
  const rel = path.relative(UI, abs).split(path.sep).join('/');
  assert.ok(files.includes(rel), `${from}: import 指向了不存在的文件 ${source}`);
  return rel;
};

function analyze(rel) {
  const src = fs.readFileSync(path.join(UI, rel), 'utf8');
  const ast = espree.parse(src, { ecmaVersion: 2024, sourceType: 'module', loc: true, range: true });
  const sm = eslintScope.analyze(ast, { ecmaVersion: 2024, sourceType: 'module', ignoreEval: true });
  const moduleScope = sm.globalScope.childScopes.find((s) => s.type === 'module') || sm.globalScope;
  const imports = new Map();          // local name -> { source, target }
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration') continue;
    const source = node.source.value;
    for (const spec of node.specifiers) {
      assert.equal(spec.type, 'ImportSpecifier', `${rel}: 只允许具名 import（不许 default/namespace）: ${source}`);
      imports.set(spec.local.name, { source, target: resolveSource(rel, source) });
    }
  }
  const exported = new Set();
  for (const node of ast.body) {
    if (node.type !== 'ExportNamedDeclaration') continue;
    assert.equal(node.source ?? null, null, `${rel}: 不生成 re-export（export ... from）`);
    for (const spec of node.specifiers) exported.add(spec.local.name);
  }
  const topLevel = new Map();         // name -> kind（let/const/var/function/class）
  for (const v of moduleScope.variables) {
    const def = v.defs[0];
    if (!def) continue;
    if (!['Variable', 'FunctionName', 'ClassName'].includes(def.type)) continue;
    topLevel.set(v.name, def.type === 'Variable' ? def.parent.kind : (def.type === 'FunctionName' ? 'function' : 'class'));
  }
  return { rel, src, ast, sm, imports, exported, topLevel };
}

let analyzed = null;
function analyzeAll() {
  if (!analyzed) analyzed = new Map(files.map((rel) => [rel, analyze(rel)]));
  return analyzed;
}

test('每个 import 都能解析：目标存在、名字确实被导出', { skip: SKIP }, () => {
  const filesByRel = analyzeAll();
  const bad = [];
  for (const f of filesByRel.values()) {
    for (const [local, { source, target }] of f.imports) {
      if (!filesByRel.get(target).exported.has(local)) bad.push(`${f.rel}: 从 ${source} 导入的 ${local} 并没有被导出`);
    }
  }
  assert.deepEqual(bad, [], `这些 import 解析不通（漏 export / 名字拼错）：\n${bad.join('\n')}`);
});

test('未解析的引用只剩浏览器内建（跨文件引用不许走全局）', { skip: SKIP }, () => {
  const offenders = [];
  for (const f of analyzeAll().values()) {
    const free = new Set(f.sm.globalScope.through.map((r) => r.identifier.name));
    for (const name of free) if (!browserGlobals.has(name)) offenders.push(`${f.rel}: ${name}`);
  }
  assert.deepEqual(offenders, [], `这些名字既不是浏览器内建、也不是 import 进来的（模块化之前靠全局词法环境的耦合又长回来了）：\n${offenders.join('\n')}`);
});

test('导出的绑定里不许有 let/var（跨文件可变状态要挂 state）', { skip: SKIP }, () => {
  const offenders = [];
  for (const f of analyzeAll().values()) {
    for (const name of f.exported) {
      const kind = f.topLevel.get(name);
      assert.ok(kind, `${f.rel}: 导出了不存在的名字 ${name}`);
      if (kind === 'let' || kind === 'var') offenders.push(`${f.rel}: ${kind} ${name}`);
    }
  }
  assert.deepEqual(offenders, [], `import 绑定只读，导出 let/var 等于给人埋一个 TypeError：\n${offenders.join('\n')}`);
});

test('没有任何文件写 import 出来的绑定（模块化最阴的那个坑）', { skip: SKIP }, () => {
  const offenders = [];
  for (const f of analyzeAll().values()) {
    const walk = (scope) => {
      for (const ref of scope.references) {
        const r = ref.resolved;
        const isImport = r && r.scope.type === 'module' && r.defs.some((d) => d.type === 'ImportBinding');
        if (isImport && ref.isWrite()) {
          offenders.push(`${f.rel}:${ref.identifier.loc.start.line} ${ref.isReadWrite() ? '改' : '写'} ${ref.identifier.name}`);
        }
      }
      scope.childScopes.forEach(walk);
    };
    walk(f.sm.globalScope);
  }
  assert.deepEqual(offenders, [], `ES module 的 import 绑定不可写，这些位置在浏览器里会 TypeError：\n${offenders.join('\n')}`);
});

test('模块求值期的跨文件引用不许踩 TDZ（环上的 const/let 会抛）', { skip: SKIP }, () => {
  const filesByRel = analyzeAll();
  // 文件图（含环检测）：A 引用 B 的顶层名字，且 B 的求值可能晚于 A 的顶层语句。
  const edges = new Map();
  for (const f of filesByRel.values()) edges.set(f.rel, new Set([...f.imports.values()].map((i) => i.target)));
  const onCycle = new Set();
  const stateOf = new Map();
  const stack = [];
  const dfs = (n) => {
    stateOf.set(n, 1);
    stack.push(n);
    for (const t of edges.get(n) || []) {
      if (!stateOf.has(t)) dfs(t);
      else if (stateOf.get(t) === 1) stack.slice(stack.indexOf(t)).forEach((x) => onCycle.add(x));
    }
    stack.pop();
    stateOf.set(n, 2);
  };
  for (const rel of files) if (!stateOf.has(rel)) dfs(rel);

  const offenders = [];
  for (const f of filesByRel.values()) {
    // 顶层语句（不在任何函数体里）里的引用 = 模块求值期就会执行
    const isFunc = (t) => t === 'FunctionDeclaration' || t === 'FunctionExpression' || t === 'ArrowFunctionExpression';
    const insideFunc = new WeakSet();
    const mark = (node, depth) => {
      if (!node || typeof node.type !== 'string') return;
      const d = isFunc(node.type) ? depth + 1 : depth;
      if (d > 0) insideFunc.add(node);
      for (const key of Object.keys(node)) {
        if (['loc', 'range', 'parent', 'start', 'end'].includes(key)) continue;
        const v = node[key];
        if (Array.isArray(v)) v.forEach((c) => mark(c, d));
        else if (v && typeof v.type === 'string') mark(v, d);
      }
    };
    mark(f.ast, 0);
    const walk = (scope) => {
      for (const ref of scope.references) {
        const r = ref.resolved;
        const isImport = r && r.scope.type === 'module' && r.defs.some((d) => d.type === 'ImportBinding');
        if (!isImport || insideFunc.has(ref.identifier)) continue;
        const target = f.imports.get(ref.identifier.name)?.target;
        if (!target) continue;
        const kind = filesByRel.get(target).topLevel.get(ref.identifier.name);
        // 只有"环上的 const/let/class"真的会 TDZ；function 声明会被提升，var 是 undefined 也不抛。
        // ⚠ 这条只看**顶层语句直接引用**：顶层调用某个函数、那个函数里再读 state，它看不见
        // （2026-10-01 白屏就是这种形态）—— 那种情况靠 test/ui-real-modules.test.mjs 用真模块
        // 语义加载整棵树来抓，两条一起才是完整的网。
        if (onCycle.has(f.rel) && onCycle.has(target) && ['const', 'let', 'class'].includes(kind)) {
          offenders.push(`${f.rel}:${ref.identifier.loc.start.line} 顶层语句读 ${ref.identifier.name}（${target} 的 ${kind}，两文件在同一个环上）`);
        }
      }
      scope.childScopes.forEach(walk);
    };
    walk(f.sm.globalScope);
  }
  assert.deepEqual(offenders, [], `模块求值期会踩 TDZ（浏览器里直接白屏）：\n${offenders.join('\n')}`);
});

test('再没有文件靠改写全局包裹渲染入口（要接管请走 QARegistry）', () => {
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // 有意保留的两个对外面：registry 的 QARegistry、i18n 的 QAText（都是 window.x = 显式赋值）
  const allowed = new Set([
    ['core/registry.js', 'window.QARegistry'],
    ['i18n/zh-CN.js', 'window.QAText']
  ].map(([rel, text]) => `${rel}:${text}`));
  const offenders = [];
  for (const rel of files) {
    const code = stripComments(fs.readFileSync(path.join(UI, rel), 'utf8'));
    // ⚠️ `=(?!=)`：只认赋值。原来的 `\s*=` 会把 `typeof window.addEventListener === 'function'`
    // 里的 `===` 当成"往 window 上挂东西"（2026-10-17 咬到一次假阳性；当时为了绕开它把函数
    // 检查删了，反而让 render-test 的窗口桩抛错 —— 修判据，别修被测代码）
    for (const m of code.matchAll(/window\.[A-Za-z_$][\w$]*\s*=(?!=)/g)) {
      const hit = `${rel}:${m[0].replace(/\s*=$/, '')}`;
      if (!allowed.has(hit)) offenders.push(hit);
    }
  }
  assert.deepEqual(offenders, [], `这些位置还在往 window 上挂东西：\n${offenders.join('\n')}`);
  // 判据自检：赋值要抓到、比较不许误报（两个方向都钉住，免得下次又被"改宽/改窄"骗过）
  const probe = (src) => [...src.matchAll(/window\.[A-Za-z_$][\w$]*\s*=(?!=)/g)].map((m) => m[0].replace(/\s*=$/, ''));
  assert.deepEqual(probe('window.QARegistry = {};'), ['window.QARegistry'], '赋值要被抓到');
  assert.deepEqual(probe("typeof window.addEventListener === 'function'"), [], '`===` 不是赋值');
});

// 只约束插件页，保留其余页面自己的拆分节奏。按物理行计，含模板、注释和空行。
const pluginEntry = 'pages/plugins.js';
const pluginFiles = files.filter(file => /^pages\/plugins?(?:[-/].+)?\.js$/.test(file));

test('插件页入口 ≤250 行，局部模块各 ≤500 行', () => {
  assert.ok(pluginFiles.includes(pluginEntry));
  for (const file of pluginFiles) {
    const text = fs.readFileSync(path.join(UI, file), 'utf8');
    const lines = text.split(/\r?\n/).length - Number(text.endsWith('\n'));
    assert.ok(lines <= (file === pluginEntry ? 250 : 500), file + ' 行数超限 ' + lines);
  }
});

test('插件页局部依赖单向可达，新增模块按依赖顺序装入旧 VM', { skip: SKIP }, () => {
  const graph = analyzeAll();
  const visited = new Set();
  const active = new Set();
  const owners = new Map();
  function walk(file) {
    assert.ok(!active.has(file), '插件页循环依赖 ' + [...active, file].join(' → '));
    if (visited.has(file)) return;
    active.add(file);
    const node = graph.get(file);
    for (const name of node.topLevel.keys()) {
      assert.ok(!owners.has(name), [file, owners.get(name), name].join(' / '));
      owners.set(name, file);
    }
    for (const { target } of node.imports.values()) {
      if (!pluginFiles.includes(target)) continue;
      walk(target);
      // 既有 settings 仅在调用时访问 pending 的函数，历史顺序继续兼容。
      if (file === 'pages/plugin-settings.js' && target === 'pages/plugin-pending.js') continue;
      assert.ok(files.indexOf(target) < files.indexOf(file), target + ' 必须先于 ' + file);
    }
    active.delete(file);
    visited.add(file);
  }
  walk(pluginEntry);
  assert.deepEqual([...visited].sort(), [...pluginFiles].sort());
  assert.deepEqual([...graph.get(pluginEntry).exported].sort(), [
    'bindPluginsSection', 'capText', 'loadPluginsPage', 'refreshPlugins', 'renderPluginsPage'
  ]);
});

// Only the settings renderer and its extracted units belong to this limit.
// Binding, saving and the rest of the console keep their own lifecycle.
const settingsEntry = 'pages/settings.js';
const settingsUnits = [
  'api-form', 'cards', 'list-dialogs', 'message-access', 'model-dialogs',
  'price-dialog', 'search-memory', 'sections', 'sidebar', 'system',
  'thinking', 'thinking-controls', 'time'
].map(name => 'pages/settings-' + name + '.js');

test('设置渲染入口 ≤250 行，拆出的模块各 ≤500 行，清单不重不漏', () => {
  for (const name of [settingsEntry, ...settingsUnits]) {
    assert.equal(files.filter(file => file === name).length, 1, name);
    const body = fs.readFileSync(path.join(UI, name), 'utf8');
    const lines = body.split(/\r?\n/).length - Number(body.endsWith('\n'));
    assert.ok(lines <= (name === settingsEntry ? 250 : 500), name + ' 行数超限 ' + lines);
  }
});

test('设置子模块全部可达，无反向依赖、顶层调用或旧 VM 重名', { skip: SKIP }, () => {
  const graph = analyzeAll();
  const deps = name => graph.get(name).ast.body
    .filter(n => n.type === 'ImportDeclaration').map(n => resolveSource(name, n.source.value));
  const seen = new Set();
  function walk(name) {
    if (seen.has(name)) return;
    seen.add(name);
    const unit = name !== settingsEntry;
    for (const dest of deps(name)) {
      if (unit) {
        assert.ok(dest !== settingsEntry, name + ' 反向引用了设置入口');
        assert.ok(settingsUnits.includes(dest) || /^core\/(api|dom|icons|constants|segment|nav-pill)\.js$/.test(dest),
          name + ' 引入了非叶子依赖 ' + dest);
      }
      if (!settingsUnits.includes(dest)) continue;
      assert.ok(files.indexOf(dest) < files.indexOf(name), '先加载依赖 ' + dest + ' 再加载 ' + name);
      walk(dest);
    }
  }
  walk(settingsEntry);
  assert.deepEqual([...seen].sort(), [settingsEntry, ...settingsUnits].sort());
  const owners = new Set();
  for (const f of graph.values()) {
    if (!seen.has(f.rel)) continue;
    for (const name of f.topLevel.keys()) {
      assert.ok(!owners.has(name), f.rel + ' 旧 VM 重名 ' + name);
      owners.add(name);
    }
    if (f.rel === settingsEntry) continue;
    for (const n of f.ast.body) {
      if (n.type === 'VariableDeclaration') {
        for (const declarator of n.declarations) {
          const v = declarator.init;
          assert.ok(v?.type === 'Literal' || (v?.type === 'ObjectExpression' &&
            v.properties.every(p => p.type === 'Property' && !p.computed && p.value.type === 'Literal')));
        }
      } else if (n.type === 'ImportDeclaration') {
        assert.ok(n.specifiers.length, f.rel + ' 顶层副作用导入');
      } else {
        assert.ok(n.type === 'FunctionDeclaration' || (n.type === 'ExportNamedDeclaration' && !n.declaration));
      }
    }
  }
  for (const f of graph.values()) {
    if (seen.has(f.rel)) continue;
    for (const name of f.topLevel.keys()) {
      assert.ok(!owners.has(name), f.rel + ' 与设置页在旧 VM 中重名 ' + name);
    }
  }
  const entry = graph.get(settingsEntry);
  assert.ok(entry.ast.body.some(n => n.type === 'ImportDeclaration' &&
    !n.specifiers.length && resolveSource(settingsEntry, n.source.value) === 'pages/vision-scan.js' &&
    n.source.value === './' + path.posix.basename('pages/vision-scan.js')));
  const signatures = {
    resolveTheme: 1, startListPoller: 0, selectSettingsSection: 1, resetMenuReveal: 0,
    renderSettingsImpl: 0, renderTimeRuleEditor: 0, syncThinkingUi: 3, openModelPicker: 0,
    openModelAddModal: 3, openModelDeleteModal: 0, openWhitelistPicker: 1,
    openBlocklistModal: 0, syncPriceDialogBilling: 0, openPriceDialog: 0
  };
  assert.deepEqual([...entry.exported].sort(), Object.keys(signatures).sort());
  for (const [name, arity] of Object.entries(signatures)) {
    const fn = entry.ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name);
    assert.ok(fn && !fn.generator, name);
    assert.equal(fn.async, ['selectSettingsSection', 'openWhitelistPicker'].includes(name), name);
    assert.equal(fn.params.length, name === 'openPriceDialog' ? 1 : arity, name);
    if (name === 'openPriceDialog') {
      const [arg] = fn.params;
      assert.equal(arg.type, 'AssignmentPattern');
      assert.deepEqual(arg.left.properties.map(p => p.key.name), ['model', 'vendor']);
      assert.equal(arg.right.type, 'ObjectExpression');
      assert.equal(arg.right.properties.length, 0);
    } else assert.ok(fn.params.every(p => p.type === 'Identifier'), name);
  }
  // 计入无绑定的 import。检查从任何子模块出发都不能回到入口。
  const visited = new Set();
  function audit(name) {
    assert.notEqual(name, settingsEntry);
    if (visited.has(name)) return;
    visited.add(name);
    for (const target of deps(name)) audit(target);
  }
  for (const name of settingsUnits) audit(name);
});

// 入口与本轮子模块。按磁盘枚举，避免遗漏未写进 index.html 的孤立文件。
const appShell = 'app.js';
const appUnits = fs.readdirSync(path.join(UI, 'pages'))
  .filter(name => /^app-.*\.js$/.test(name)).map(name => 'pages/' + name);

test('应用入口 ≤250 行，拆出的模块各 ≤500 行，脚本清单不重不漏', () => {
  assert.ok(appUnits.length);
  for (const name of [appShell, ...appUnits]) {
    assert.equal(files.filter(file => file === name).length, 1, name);
    const text = fs.readFileSync(path.join(UI, name), 'utf8');
    const lines = text.split(/\r?\n/).length - Number(text.endsWith('\n'));
    assert.ok(lines <= (name === appShell ? 250 : 500), name + ' 行数超限 ' + lines);
  }
});

test('入口仍以同名函数声明导出 25 个接口，保留同步性、位置参数、默认值与透传参数', { skip: SKIP }, () => {
  const entry = analyzeAll().get(appShell);
  const signatures = {
    applyAppearance: 'pref = {}', applyTheme: 'pref', closeModelModal: 'overlay',
    currentAppearance: '', currentThinkingRaw: 'c', cycleTheme: 'ev', getAppearancePref: '', getThemePref: '',
    loadFriendFeaturePage: '...args', loadIdentityFeaturePage: 'options = {}',
    loadIncidentFeaturePage: 'options = {}', loadSettings: '',
    modelModalShell: "{ head, body, foot = '', danger = false }", refreshStatus: '...args',
    renderBanner: '', renderControlHub: 'data = {}', renderExperimentalSettingsSection: 'c',
    renderLifecycleOverview: '...args', renderSettings: '...args',
    renderThinkingSeg: 'id, stops, cur, service, withOn',
    setAppearance: 'patch = {}, ev = null, { reveal = false } = {}',
    showSettingsSection: 'section, anchor', switchTab: 'name', thinkingStops: 'c', updateProgressElapsed: 'update = {}'
  };
  const asyncNames = ['loadIdentityFeaturePage', 'loadIncidentFeaturePage', 'loadSettings', 'showSettingsSection'];
  for (const node of entry.ast.body.filter(n => n.type.startsWith('Export'))) {
    assert.equal(node.type, 'ExportNamedDeclaration');
    assert.equal(node.declaration, null);
    for (const spec of node.specifiers) assert.equal(spec.local.name, spec.exported.name);
  }
  assert.deepEqual([...entry.exported].sort(), Object.keys(signatures).sort());
  // 比较参数语法树，含默认值和解构，忽略行号、空白与引号。参数形式也唯一确定了 length。
  const shape = nodes => JSON.parse(JSON.stringify(nodes, (key, value) =>
    ['loc', 'start', 'end', 'range', 'raw'].includes(key) ? undefined : value));
  for (const [name, params] of Object.entries(signatures)) {
    const fn = entry.ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name);
    assert.ok(fn && !fn.generator, name);
    assert.equal(fn.async, asyncNames.includes(name), name);
    const expected = espree.parse('function f(' + params + ') {}', { ecmaVersion: 2024 });
    assert.deepEqual(shape(fn.params), shape(expected.body[0].params), name);
  }
});

test('入口子模块顶层仅有声明、被动字面量与具名导入导出，旧 VM 无顶层重名', { skip: SKIP }, () => {
  const graph = analyzeAll();
  const units = new Set([appShell, ...appUnits]);
  function passive(node) {
    if (node.type === 'Literal') return true;
    if (node.type === 'ArrayExpression') return node.elements.every(item => !item || passive(item));
    return node.type === 'ObjectExpression' && node.properties.every(p => p.type === 'Property' &&
      !p.computed && p.kind === 'init' && !p.method && passive(p.value));
  }
  const owners = new Map();
  for (const file of units) {
    const f = graph.get(file);
    for (const name of f.topLevel.keys()) {
      assert.ok(!owners.has(name), [file, owners.get(name), name].join(' / '));
      owners.set(name, file);
    }
    if (file === appShell) continue;
    for (const node of f.ast.body) {
      const where = file + ':' + node.loc.start.line;
      if (node.type === 'FunctionDeclaration') continue;
      if (node.type === 'ImportDeclaration') {
        assert.ok(node.specifiers.length && node.specifiers.every(s => s.local.name === s.imported.name), where);
      } else if (node.type === 'ExportNamedDeclaration') {
        assert.ok(!node.source && !node.declaration && node.specifiers.every(s => s.local.name === s.exported.name), where);
      } else {
        assert.equal(node.type, 'VariableDeclaration', where);
        for (const d of node.declarations) assert.ok(d.id.type === 'Identifier' && (!d.init || passive(d.init)), where);
      }
    }
  }
  for (const f of graph.values()) {
    if (units.has(f.rel)) continue;
    for (const name of f.topLevel.keys()) assert.ok(!owners.has(name), f.rel + ' 与入口模块重名 ' + name);
  }
});

test('入口子图按依赖顺序全可达，无直接或间接环，不扩大原 43 节点强连通分量', { skip: SKIP }, () => {
  const graph = analyzeAll();
  const edges = new Map();
  const reverse = new Map(files.map(file => [file, []]));
  for (const [file, f] of graph) {
    const targets = f.ast.body.filter(n => n.type === 'ImportDeclaration')
      .map(n => resolveSource(file, n.source.value));
    edges.set(file, targets);
    for (const target of targets) reverse.get(target).push(file);
  }
  function closure(map, start) {
    const reached = new Set(map.get(start));
    for (const current of reached) for (const dest of map.get(current)) reached.add(dest);
    return reached;
  }
  const seen = new Set([appShell]);
  for (const file of seen) {
    for (const target of edges.get(file)) {
      if (!appUnits.includes(target)) continue;
      assert.ok(files.indexOf(target) < files.indexOf(file), '先加载依赖 ' + target + ' 再加载 ' + file);
      seen.add(target);
    }
  }
  assert.deepEqual([...seen].sort(), [appShell, ...appUnits].sort());
  // 检查经由旧模块绕回的路径，不能只看新文件间的局部有向图。
  for (const name of appUnits) assert.ok(!closure(edges, name).has(name), name + ' 位于依赖环中');
  const original = new Set([
    'app.js', 'core/dom-util.js', 'core/format.js', 'core/lifecycle-labels.js', 'core/state.js',
    'pages/chat-decisions.js', 'pages/chat.js', 'pages/features.js', 'pages/key-toggles.js',
    'pages/life-feed.js', 'pages/living-memory.js', 'pages/memory-hub.js', 'pages/memory.js',
    'pages/model-replacement.js', 'pages/moments.js', 'pages/overview.js', 'pages/persona.js',
    'pages/platform.js', 'pages/plugin-actions.js', 'pages/plugin-bindings.js', 'pages/plugin-browse.js',
    'pages/plugin-catalog.js', 'pages/plugin-controls.js', 'pages/plugin-detail.js', 'pages/plugin-navigation.js',
    'pages/plugin-pending.js', 'pages/plugin-refresh.js', 'pages/plugin-requests.js', 'pages/plugin-settings.js',
    'pages/plugins.js', 'pages/sessions.js', 'pages/settings-appearance.js', 'pages/settings-bind.js',
    'pages/settings-magpie.js', 'pages/settings-review.js', 'pages/settings-save.js', 'pages/settings-voice.js',
    'pages/settings.js', 'pages/skills.js', 'pages/snowluma.js', 'pages/status.js', 'pages/usage.js', 'pages/vision-scan.js'
  ]);
  assert.equal(original.size, 43);
  const toEntry = closure(reverse, appShell);
  for (const name of closure(edges, appShell)) {
    if (toEntry.has(name)) assert.ok(original.has(name), name + ' 扩大了入口强连通分量');
  }
});

const featureShell = 'pages/features.js';
const featureParts = files.filter(name => name.startsWith('pages/features/'));

test('功能页入口 ≤250 行，子模块各 ≤500 行，独立核对模块清单', () => {
  const disk = fs.readdirSync(path.join(UI, 'pages/features'), { recursive: true })
    .filter(name => name.endsWith('.js')).map(name => 'pages/features/' + name.split(path.sep).join('/'));
  assert.ok(disk.length > 0);
  assert.deepEqual([...featureParts].sort(), disk.sort());
  for (const name of [featureShell, ...featureParts]) {
    assert.equal(files.filter(f => f === name).length, 1, name);
    const text = fs.readFileSync(path.join(UI, name), 'utf8');
    const lines = text.split(/\r?\n/).length - Number(text.endsWith('\n'));
    assert.ok(lines <= (name === featureShell ? 250 : 500), name + ' 行数超限 ' + lines);
  }
});

test('功能页保留 10 个同名函数声明、同步与异步类型、参数顺序和默认值', { skip: SKIP }, () => {
  const entry = analyzeAll().get(featureShell);
  const signatures = {
    loadAssetObservatory: '{ refreshStickers = false } = {}',
    loadExperimentalFeatureStatuses: '', loadSlangFeaturePage: '',
    loadFriendOpportunities: 'status', loadFriendProposals: 'status', loadIncomingFriendRequests: 'status',
    renderAssetObservatory: '', renderFriendFeaturePageImpl: 'c, status',
    renderIdentityFeaturePageImpl: 'status, identities, memories, options = {}',
    renderIncidentFeaturePageImpl: 'c, status, incidents = [], options = {}'
  };
  assert.deepEqual([...entry.exported].sort(), Object.keys(signatures).sort());
  const shape = nodes => JSON.parse(JSON.stringify(nodes, (key, value) =>
    ['loc', 'start', 'end', 'range', 'raw'].includes(key) ? undefined : value));
  for (const [name, params] of Object.entries(signatures)) {
    const fn = entry.ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name);
    assert.ok(fn && !fn.generator, name);
    assert.equal(fn.async, name.startsWith('load'), name);
    const expected = espree.parse('function f(' + params + ') {}', { ecmaVersion: 2024 });
    assert.deepEqual(shape(fn.params), shape(expected.body[0].params), name);
  }
});

test('功能页叶模块无求值副作用，无旧 VM 重名，无孤立或间接成环，保留原导入次序', { skip: SKIP }, () => {
  const graph = analyzeAll();
  const units = new Set([featureShell, ...featureParts]);
  const deps = file => graph.get(file).ast.body.filter(x => x.type === 'ImportDeclaration')
    .map(x => resolveSource(file, x.source.value));
  const original = ['app.js', 'core/api.js', 'core/constants.js', 'core/dom-util.js', 'core/dom.js',
    'core/icons.js', 'core/format.js', 'core/zip-images.js', 'core/state.js'];
  assert.deepEqual(deps(featureShell).filter(n => !units.has(n)), original);
  const owners = new Map();
  const seen = new Set([featureShell]);
  for (const file of seen) {
    const f = graph.get(file);
    for (const name of f.topLevel.keys()) {
      assert.ok(!owners.has(name), [file, owners.get(name), name].join(' / '));
      owners.set(name, file);
    }
    for (const node of f.ast.body) {
      if (node.type === 'FunctionDeclaration') continue;
      if (node.type === 'ImportDeclaration') {
        assert.ok(node.specifiers.length && node.specifiers.every(s => s.local.name === s.imported.name), file);
      } else {
        assert.equal(node.type, 'ExportNamedDeclaration', file);
        assert.ok(!node.source && !node.declaration && node.specifiers.every(s => s.local.name === s.exported.name), file);
      }
    }
    for (const target of deps(file)) {
      if (units.has(target)) {
        assert.ok(files.indexOf(target) < files.indexOf(file), '依赖顺序 ' + target + ' 与 ' + file);
        seen.add(target);
      } else assert.ok(original.includes(target), file + ' 新增依赖 ' + target);
    }
  }
  assert.deepEqual([...seen].sort(), [...units].sort());
  for (const f of graph.values()) {
    if (units.has(f.rel)) continue;
    for (const name of f.topLevel.keys()) assert.ok(!owners.has(name), f.rel + ' 与功能页重名 ' + name);
  }
  for (const file of featureParts) {
    const reached = new Set(deps(file));
    for (const current of reached) for (const dest of deps(current)) reached.add(dest);
    assert.ok(!reached.has(file), file + ' 位于依赖环中');
  }
});

const bindingShell = 'pages/settings-bind.js';
const bindingParts = files.filter(name => name.startsWith('pages/settings-bind/'));

test('设置绑定入口 ≤250 行，子模块各 ≤500 行，独立核对模块清单', () => {
  const disk = fs.readdirSync(path.join(UI, 'pages/settings-bind'), { recursive: true })
    .filter(name => name.endsWith('.js')).map(name => 'pages/settings-bind/' + name.split(path.sep).join('/'));
  assert.ok(disk.length > 0);
  assert.deepEqual([...bindingParts].sort(), disk.sort());
  for (const name of [bindingShell, ...bindingParts]) {
    assert.equal(files.filter(f => f === name).length, 1, name);
    const text = fs.readFileSync(path.join(UI, name), 'utf8');
    const lines = text.split(/\r?\n/).length - Number(text.endsWith('\n'));
    assert.ok(lines <= (name === bindingShell ? 250 : 500), name + ' 行数超限 ' + lines);
  }
});

test('设置绑定保留 4 个同名函数声明、同步与异步类型、参数顺序和默认值', { skip: SKIP }, () => {
  const entry = analyzeAll().get(bindingShell);
  const signatures = {
    bindSettingsEvents: 'c', bindCrossSectionControls: '', captureTimeControlRule: '', isSplitThinking: 'c'
  };
  assert.deepEqual([...entry.exported].sort(), Object.keys(signatures).sort());
  const shape = nodes => JSON.parse(JSON.stringify(nodes, (key, value) =>
    ['loc', 'start', 'end', 'range', 'raw'].includes(key) ? undefined : value));
  for (const [name, params] of Object.entries(signatures)) {
    const fn = entry.ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name);
    assert.ok(fn && !fn.generator, name);
    assert.equal(fn.async, false, name);
    const expected = espree.parse('function f(' + params + ') {}', { ecmaVersion: 2024 });
    assert.deepEqual(shape(fn.params), shape(expected.body[0].params), name);
  }
});

test('设置绑定叶模块无求值副作用，无旧 VM 重名，无孤立或间接成环，保留原导入次序', { skip: SKIP }, () => {
  const graph = analyzeAll();
  const units = new Set([bindingShell, ...bindingParts]);
  const deps = file => graph.get(file).ast.body.filter(x => x.type === 'ImportDeclaration')
    .map(x => resolveSource(file, x.source.value));
  const original = [
    'core/daily-writer.js', 'app.js', 'core/api.js', 'pages/model-replacement.js',
    'core/constants.js', 'core/dom-util.js', 'pages/key-toggles.js', 'core/dom.js',
    'core/format.js', 'core/state.js', 'pages/features.js', 'pages/moments.js',
    'pages/memory.js', 'pages/moments.js', 'core/session-picker.js', 'pages/persona.js',
    'pages/settings-save.js', 'pages/settings-review.js', 'pages/settings-magpie.js', 'pages/settings-voice.js',
    'pages/chat.js', 'pages/search-test.js', 'pages/settings-extensions.js', 'pages/settings.js',
    'pages/status.js', 'pages/usage.js'
  ];
  const ownersOfShell = files.filter(f => deps(f).includes(bindingShell));
  assert.deepEqual(ownersOfShell.sort(), ['pages/settings-save.js', 'pages/settings.js']);
  assert.deepEqual(deps(bindingShell).filter(n => !units.has(n)), original);
  const owners = new Map();
  const seen = new Set([bindingShell]);
  for (const file of seen) {
    const f = graph.get(file);
    for (const name of f.topLevel.keys()) {
      assert.ok(!owners.has(name), [file, owners.get(name), name].join(' / '));
      owners.set(name, file);
    }
    assert.equal(f.ast.body[0].directive, 'use strict', file);
    for (const node of f.ast.body.slice(1)) {
      if (node.type === 'FunctionDeclaration') continue;
      if (node.type === 'VariableDeclaration') {
        assert.equal(node.kind, 'const');
        assert.ok(node.declarations.every(d => d.id.type === 'Identifier' && d.init?.type === 'Literal'), file);
        continue;
      }
      if (node.type === 'ImportDeclaration') {
        assert.ok(node.specifiers.length && node.specifiers.every(s => s.local.name === s.imported.name), file);
      } else {
        assert.equal(node.type, 'ExportNamedDeclaration', file);
        assert.ok(!node.source && !node.declaration && node.specifiers.every(s => s.local.name === s.exported.name), file);
      }
    }
    if (file !== bindingShell) assert.ok(!deps(file).includes(bindingShell));
    for (const target of deps(file)) {
      if (units.has(target)) {
        assert.ok(files.indexOf(target) < files.indexOf(file), '依赖顺序 ' + target + ' 与 ' + file);
        seen.add(target);
      } else assert.ok(original.includes(target), file + ' 新增依赖 ' + target);
    }
  }
  assert.deepEqual([...seen].sort(), [...units].sort());
  for (const f of graph.values()) {
    if (units.has(f.rel)) continue;
    for (const name of f.topLevel.keys()) assert.ok(!owners.has(name), f.rel + ' 与设置绑定重名 ' + name);
  }
  for (const file of bindingParts) {
    const reached = new Set(deps(file));
    for (const current of reached) for (const dest of deps(current)) reached.add(dest);
    assert.ok(!reached.has(file), file + ' 位于依赖环中');
  }
});

test('设置绑定事件、ASR 注册与回收、模型请求和回执等待边界', { skip: SKIP }, () => {
  const graph = analyzeAll();
  const counts = { events: {}, cleanup: {}, property: 0, timers: 0, requests: 0, waits: 0 };
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee.property?.name === 'addEventListener') {
        const type = node.arguments[0].value;
        counts.events[type] = (counts.events[type] || 0) + 1;
      }
      if (callee.property?.name === 'removeEventListener') {
        const type = node.arguments[0].value;
        counts.cleanup[type] = (counts.cleanup[type] || 0) + 1;
      }
      if (callee.name === 'api' || (callee.object?.name === 'renderChannelFeeds'
          && callee.property?.name === 'refreshGlobal')) counts.requests++;
      if (callee.name === 'setTimeout') counts.timers++;
    }
    if (node.type === 'AssignmentExpression' && node.left.property?.name === 'onchange') counts.property++;
    if (node.type === 'AwaitExpression') counts.waits++;
    for (const [key, value] of Object.entries(node)) {
      if (key !== 'parent' && key !== 'loc' && key !== 'range') visit(value);
    }
  }
  for (const file of [bindingShell, ...bindingParts]) {
    const { timers, waits } = counts;
    visit(graph.get(file).ast);
    // 服务提交不再排 500ms 整页重载。连通性与列表共用的处理器等待 action，
    // 两处具体请求各自等待响应，确保 finally 在当前任务完成后才释放按钮。
    if (file === 'pages/settings-bind/provider-rows.js') assert.equal(counts.timers - timers, 0);
    if (file === 'pages/settings-bind/connectivity.js') assert.equal(counts.waits - waits, 3);
  }
  assert.deepEqual(counts, {
    // 试听和试画共用一组可回收的编辑及页面监听，并等待播放器确认。
    events: { click: 55, change: 29, input: 14, keydown: 2, pagehide: 2, visibilitychange: 1 },
    cleanup: { input: 2, change: 2, pagehide: 2, visibilitychange: 1 }, property: 2, timers: 2, requests: 23, waits: 45
  });
});

const saveShell = 'pages/settings-save.js';
const saveParts = files.filter(name => name.startsWith('pages/settings-save/'));

test('保存入口最多 250 行，子模块最多 500 行，每份脚本在清单中恰好登记一次', () => {
  const names = fs.readdirSync(path.join(UI, 'pages/settings-save'), { recursive: true })
    .filter(name => name.endsWith('.js')).map(name => 'pages/settings-save/' + name.split(path.sep).join('/'));
  assert.ok(names.length > 0);
  assert.deepEqual([...saveParts].sort(), names.sort());
  for (const name of [saveShell, ...saveParts]) {
    assert.equal(files.filter(f => f === name).length, 1, name);
    const text = fs.readFileSync(path.join(UI, name), 'utf8');
    const lines = text.split(/\r?\n/).length - Number(text.endsWith('\n'));
    assert.ok(lines <= (name === saveShell ? 250 : 500), name + ' 行数超限 ' + lines);
  }
});

test('保存入口保留同步采集、异步保存和原始默认参数', { skip: SKIP }, () => {
  const entry = analyzeAll().get(saveShell);
  assert.deepEqual([...entry.exported].sort(), ['collectConfigDraft', 'saveConfig']);
  const shape = nodes => JSON.parse(JSON.stringify(nodes, (key, value) =>
    ['loc', 'start', 'end', 'range', 'raw'].includes(key) ? undefined : value));
  for (const [name, params] of [['collectConfigDraft', ''], ['saveConfig', '{ quiet = false } = {}']]) {
    const fn = entry.ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name);
    assert.ok(fn && !fn.generator, name);
    assert.equal(fn.async, name === 'saveConfig', name);
    const expected = espree.parse('function f(' + params + ') {}', { ecmaVersion: 2024 });
    assert.deepEqual(shape(fn.params), shape(expected.body[0].params), name);
  }
});

test('保存依赖在入口按原顺序装配，子模块只导出同步函数，无孤立、回边或新增旧 VM 重名', { skip: SKIP }, () => {
  const graph = analyzeAll();
  const deps = file => graph.get(file).ast.body.filter(x => x.type === 'ImportDeclaration')
    .map(x => resolveSource(file, x.source.value));
  const original = [
    'core/daily-writer.js', 'app.js', 'core/api.js', 'core/appearance.js', 'core/constants.js',
    'core/dom-util.js', 'core/dom.js', 'core/format.js', 'core/state.js', 'core/session-picker.js',
    'pages/persona-per-chat.js', 'pages/platform.js', 'pages/persona.js', 'pages/settings-bind.js',
    'pages/key-toggles.js', 'pages/settings-review.js', 'pages/settings.js'
  ];
  assert.deepEqual(deps(saveShell), [...original, ...saveParts]);
  assert.deepEqual(files.filter(f => deps(f).includes(saveShell)).sort(), ['pages/moments.js', 'pages/settings-bind.js']);
  const owners = new Map();
  for (const file of [saveShell, ...saveParts]) {
    const unit = graph.get(file);
    for (const name of unit.topLevel.keys()) {
      assert.ok(!owners.has(name), [owners.get(name), file, name].join(' / '));
      owners.set(name, file);
    }
    const body = unit.ast.body;
    assert.equal(body[0].directive, 'use strict', file);
    assert.ok(body.at(-1).type === 'ExportNamedDeclaration' && !body.at(-1).source && !body.at(-1).declaration, file);
    if (file !== saveShell) assert.ok(files.indexOf(file) < files.indexOf(saveShell), file);
    for (const node of body.slice(1, -1)) {
      if (file === saveShell && node.type === 'ImportDeclaration') continue;
      assert.equal(node.type, 'FunctionDeclaration', file);
      if (file !== saveShell) assert.ok(!node.async && !node.generator, file);
    }
  }
  const collisions = [];
  for (const unit of graph.values()) {
    if (unit.rel === saveShell || saveParts.includes(unit.rel)) continue;
    for (const name of unit.topLevel.keys()) {
      if (owners.has(name)) collisions.push([unit.rel, owners.get(name), name]);
    }
  }
  // 旧版 VM 把各个脚本放在同一上下文。冻结原有的同名声明和顺序，禁止子模块引入冲突。
  assert.deepEqual(collisions, [['pages/living-memory.js', saveShell, 'saveConfig']]);
  assert.ok(files.indexOf('pages/living-memory.js') < files.indexOf(saveShell));
});

test('草稿读取与密钥分流的静态边界不丢项，叶模块不接管网络和异步回执', { skip: SKIP }, () => {
  const graph = analyzeAll();
  const counts = { val: 0, chk: 0, enteredCredential: 0, structuredClone: 0, replace: 0 };
  function visit(node, file) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Property' && node.key?.name === '__replace__') counts.replace++;
    if (node.type === 'CallExpression') {
      const name = node.callee.name;
      if (Object.hasOwn(counts, name)) counts[name]++;
      if (file !== saveShell) assert.ok(!['api', 'fetch', 'setTimeout', 'setInterval'].includes(name), file);
    }
    if (file !== saveShell) assert.notEqual(node.type, 'AwaitExpression', file);
    for (const [key, value] of Object.entries(node)) {
      if (!['parent', 'loc', 'range'].includes(key)) visit(value, file);
    }
  }
  for (const file of [saveShell, ...saveParts]) visit(graph.get(file).ast, file);
  assert.deepEqual(counts, { val: 223, chk: 92, enteredCredential: 16, structuredClone: 3, replace: 14 });
});
