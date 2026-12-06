import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shapeBubbles } from '../src/llm/bubble-shape.js';

test('把一段长回复按句拆成 1–3 条气泡', () => {
  const out = shapeBubbles('今天好累。老板又临时加活，地铁还坐过站。回去只想躺着。明天再说吧。', { maxBubbles: 3, maxChars: 20 });
  assert.ok(out.length >= 1 && out.length <= 3);
  assert.ok(out.every((text) => text.length <= 20 || /。/.test(text) === false));
  assert.equal(out.join('').includes('今天好累'), true);
});

test('已经分好的数组不改变顺序；超过上限时并进最后一条', () => {
  assert.deepEqual(shapeBubbles(['一', '二', '三'], { maxBubbles: 3 }), ['一', '二', '三']);
  assert.deepEqual(shapeBubbles(['一', '二', '三', '四'], { maxBubbles: 3 }), ['一', '二', '三四']);
});

test('代码块和 URL 不被拆开', () => {
  const code = '```js\nconst x = 1;\nconsole.log(x);\n```';
  const url = 'https://example.com/a/b?x=1&y=2';
  const out = shapeBubbles([`先看这个 ${url}`, code], { maxBubbles: 3, maxChars: 20 });
  assert.ok(out.some((text) => text.includes(url)));
  assert.ok(out.some((text) => text.includes('const x = 1;')));
});

test('短句原样保留，不为了凑条数硬拆', () => {
  assert.deepEqual(shapeBubbles('在的', { maxBubbles: 3, maxChars: 60 }), ['在的']);
  assert.deepEqual(shapeBubbles('', { maxBubbles: 3 }), []);
});

test('splitForFloor 按逗号拆成两条时剥离前条末尾孤立逗号或分号', () => {
  const out = shapeBubbles('要是真的做成今天这样子，怕是早就叉腰站起来吹一通了。', {
    maxBubbles: 3, minBubbles: 2, maxChars: 60
  });
  assert.equal(out.length, 2);
  assert.equal(/[，,；;]$/.test(out[0]), false, `不应该在前条末尾保留孤立逗号: ${out[0]}`);
});

test('多元素长数组走 chunk 合并时在元素边界保留换行不粘连', () => {
  const out = shapeBubbles([
    '2. 历史性消除绝对贫困，全面建成小康社会，充分彰显了中国特色社会主义制度集中力量办大事的优越性。',
    '另外两道是什么题，接着发过来吧'
  ], { maxBubbles: 3, maxChars: 60 });
  const joined = out.join('\n');
  assert.equal(joined.includes('优越性。另外两道'), false, '两个数组元素之间不允许无分隔粘连');
  assert.ok(out.length <= 3);
});

test('超长句贴近 60 字上限时不切出 1~3 字孤尾气泡', () => {
  const line = '如果是指刚才截图里的配置窗口先点上面的选项然后直接往右拉滑块，应该很快就能看到实际变化就行';
  const out = shapeBubbles(line, { maxBubbles: 3, maxChars: 42 });
  assert.ok(out.every((b) => b.length > 3), `不应出现过短孤尾气泡: ${JSON.stringify(out)}`);
});
