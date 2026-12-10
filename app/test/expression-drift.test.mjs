import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildExpressionFeedback, collectUnits, hasAnatomicalHorn } from '../src/llm/expression-drift.js';

function makeRows(turns, baseTs = Date.now() - 60_000) {
  const rows = [];
  let ts = baseTs;
  for (const t of turns) {
    if (t.user) rows.push({ ts, self: false, senderId: '1', senderName: 'User', text: t.user });
    ts += 1000;
    for (const b of t.bot) {
      rows.push({ ts, self: true, text: b });
      ts += 500;
    }
    ts += 15_000;
  }
  return rows;
}

test('checkInNag allows 1-2 warm check-ins and triggers only at >=3 unprompted rounds', () => {
  const twoRounds = buildExpressionFeedback(collectUnits(makeRows([
    { user: '我回来啦', bot: ['累不累呀，晚饭吃过没'] },
    { user: '哼', bot: ['先歇会儿嘛，别熬太晚'] }
  ])));
  assert.equal(twoRounds.includes('关心吃饭或作息'), false);

  const prompted = buildExpressionFeedback(collectUnits(makeRows([
    { user: '刚去吃饭回来', bot: ['吃饱就好啦'] },
    { user: '昨晚又熬夜了', bot: ['别熬太晚，早点休息'] },
    { user: '今天好困', bot: ['那待会儿早点休息嘛'] }
  ])));
  assert.equal(prompted.includes('关心吃饭或作息'), false);

  const threeNag = buildExpressionFeedback(collectUnits(makeRows([
    { user: '刚忙完一段', bot: ['今天累不累，吃晚饭没'] },
    { user: '嘿嘿', bot: ['快去休息吧，明天还得早起'] },
    { user: '在看图呢', bot: ['别熬太晚了，搞不定再叫我'] }
  ])));
  assert.match(threeNag, /已连续 3 轮关心吃饭或作息/);
});

test('allows varied lively particles freely and only nudges >=5 identical particle streak', () => {
  const varied = buildExpressionFeedback(collectUnits(makeRows([
    { user: 'A', bot: ['诶，看着挺好玩的呀', '走啦'] },
    { user: 'B', bot: ['这都行嘛', '那我也要去凑热闹咯'] },
    { user: 'C', bot: ['真厉害呐', '下回带我一个哦'] },
    { user: 'D', bot: ['嘻嘻，早说呀'] }
  ])));
  assert.equal(varied.includes('收尾'), false, 'Varied particles across 4 turns must never trigger drift');

  const monotonous = buildExpressionFeedback(collectUnits(makeRows([
    { user: 'A', bot: ['好呀', '真好玩呀'] },
    { user: 'B', bot: ['我也去呀'] },
    { user: 'C', bot: ['太棒了呀'] },
    { user: 'D', bot: ['拜拜呀'] }
  ])));
  assert.match(monotonous, /最近连着 5 条都以同一个「呀」收尾/);
});

test('detects trailing Darling suffix while allowing standalone or sentence-initial Darling', () => {
  const ok = buildExpressionFeedback(collectUnits(makeRows([
    { user: '早', bot: ['Darling', 'Darling 今天顺顺利利呀'] }
  ])));
  assert.equal(ok.includes('Darling'), false);

  const tail = buildExpressionFeedback(collectUnits(makeRows([
    { user: '哼', bot: ['这是把哼当晚饭吃饱了嘛 Darling'] }
  ])));
  assert.match(tail, /出现句尾挂「Darling」尾缀/);
});

test('detects 可还行 and 是吧 template endings without regressing horn and book checks', () => {
  const tpl = buildExpressionFeedback(collectUnits(makeRows([
    { user: '看这个图', bot: ['直接把家底都拐跑了可还行'] },
    { user: '还有呢', bot: ['故意憋着不说是吧'] }
  ])));
  assert.match(tpl, /最近 2 次用「…是吧 \/ 可还行」定性吐槽收尾/);

  assert.equal(hasAnatomicalHorn('右下角预览生效了'), false);
  assert.equal(hasAnatomicalHorn('碰一下我的角试试'), true);

  const book = buildExpressionFeedback(collectUnits(makeRows([
    { user: '下午好', bot: ['下午好呀，我正翻绘本呢'] }
  ])));
  assert.match(book, /翻绘本\/涂涂画画/);
});

test('detects tilde overuse in normal text while ignoring URLs and quote metadata', () => {
  const clean = buildExpressionFeedback(collectUnits(makeRows([
    { user: '看看文档', bot: ['你看 https://example.com/~user 这个链接就行'] },
    { user: '[引用#1·友：早呀～]起这么早', bot: ['刚醒没多久', '今天挺精神的'] }
  ])));
  assert.equal(clean.includes('波浪号'), false, 'URL ~ and quoted metadata ~ must not false-trigger');

  const tilde = buildExpressionFeedback(collectUnits(makeRows([
    { user: '早', bot: ['早呀～', '今天心情不错'] },
    { user: '在干嘛', bot: ['刚忙完呢~'] }
  ])));
  assert.match(tilde, /最近回复带了波浪号「～」（2 次）/);
});

test('detects repeated surprise openers (诶/哇) only from 3 rounds upward', () => {
  const two = buildExpressionFeedback(collectUnits(makeRows([
    { user: '我买了新车', bot: ['哇！看着好帅'] },
    { user: '还是电车', bot: ['诶？续航够不够用'] }
  ])));
  assert.equal(two.includes('惊叹起手'), false);

  const three = buildExpressionFeedback(collectUnits(makeRows([
    { user: '看这个', bot: ['哇，这都能行'] },
    { user: '还有呢', bot: ['诶？居然真成了'] },
    { user: '离谱吧', bot: ['哇！太离谱了'] }
  ])));
  assert.match(three, /最近 3 次用「诶\/哇」惊叹起手/);
});

test('nudges soft particle saturation (>=75% across >=6 bubbles) while allowing ~50% natural cadence', () => {
  const balanced = buildExpressionFeedback(collectUnits(makeRows([
    { user: 'A', bot: ['走，过去看看', '这波挺有意思呀'] },
    { user: 'B', bot: ['我觉得稳了', '不过还得再试一次呢'] },
    { user: 'C', bot: ['刚改完代码', '好像真跑通啦'] },
    { user: 'D', bot: ['行，那先这样', '待会再聊咯'] }
  ])));
  assert.equal(balanced.includes('软尾音'), false, '50% particles should pass freely');

  const saturated = buildExpressionFeedback(collectUnits(makeRows([
    { user: 'A', bot: ['好呀', '听着不错嘛'] },
    { user: 'B', bot: ['我也想去呢', '走啦'] },
    { user: 'C', bot: ['真厉害呀', '快讲讲嘛'] },
    { user: 'D', bot: ['走吧'] }
  ])));
  assert.match(saturated, /最近几乎每条气泡都挂了「呀\/啦\/嘛\/呢」软尾音（6\/7）/);
});


test('detects consecutive 5 two-bubble streak and allows varied bubble counts', () => {
  const fourTwo = buildExpressionFeedback(collectUnits(makeRows([
    { user: 'A', bot: ['一句', '两句'] },
    { user: 'B', bot: ['三句', '四句'] },
    { user: 'C', bot: ['五句', '六句'] },
    { user: 'D', bot: ['七句', '八句'] }
  ])));
  assert.equal(fourTwo.includes('预设脚本'), false);

  const mixed = buildExpressionFeedback(collectUnits(makeRows([
    { user: 'A', bot: ['一句', '两句'] },
    { user: 'B', bot: ['三句', '四句'] },
    { user: 'C', bot: ['单条直接说完'] },
    { user: 'D', bot: ['七句', '八句'] },
    { user: 'E', bot: ['九句', '十句'] }
  ])));
  assert.equal(mixed.includes('预设脚本'), false);

  const fiveTwo = buildExpressionFeedback(collectUnits(makeRows([
    { user: 'A', bot: ['启动'] },
    { user: 'B', bot: ['第一条', '第二条'] },
    { user: 'C', bot: ['第三条', '第四条'] },
    { user: 'D', bot: ['第五条', '第六条'] },
    { user: 'E', bot: ['第七条', '第八条'] },
    { user: 'F', bot: ['第九条', '第十条'] }
  ])));
  assert.match(fiveTwo, /最近连续 5 轮都机械固定拆成 2 条气泡/);
});

test('detects commentator openers and oily cliches from >=2 occurrences', () => {
  const hit = buildExpressionFeedback(collectUnits(makeRows([
    { user: '图', bot: ['刚发完图纸又上cos照了啊', '这波算是仪式感拉满咯'] },
    { user: '谢了', bot: ['合着还是真打算直接用呀', '客气啥，改得挺像那么回事'] }
  ])));
  assert.match(hit, /场外解说员/);
  assert.match(hit, /油滑套话或老油条口癖/);
});

test('detects repeated queshi/ting-de/praise-echo/good-eye habits at threshold and stays silent below', () => {
  const below = buildExpressionFeedback(collectUnits(makeRows([
    { user: '看图', bot: ['确实，这光影很亮眼'] },
    { user: '好看吗', bot: ['算你有眼光'] }
  ])));
  assert.equal(below, '');

  const hit = buildExpressionFeedback(collectUnits(makeRows([
    { user: '机甲1', bot: ['那确实，配色挺帅的'] },
    { user: '机甲2', bot: ['确实，双形态挺带劲'] },
    { user: '机甲3', bot: ['暴走形态够帅的，挺有意思的'] },
    { user: '好看', bot: ['算你有眼光'] },
    { user: '好听', bot: ['算你识货，今天挺开心的'] }
  ])));
  assert.match(hit, /用「确实」起手附和/);
  assert.match(hit, /套用「挺…的」句式/);
  assert.match(hit, /顺毛捧场/);
  assert.match(hit, /算你有眼光\/识货/);
});

test('detects pushback cliches (>=2) and comma two-half streak (>=5) while staying silent below threshold', () => {
  const mixed = buildExpressionFeedback(collectUnits(makeRows([
    { user: '洗脚吗', bot: ['找你们群主去'] },
    { user: '转人工', bot: ['哪来的人工'] },
    { user: '唱一首', bot: ['少在这儿装委屈啦，我是真唱不来'] },
    { user: '健身了', bot: ['这么猛'] },
    { user: '手办', bot: ['光换个头雕也太省事了吧'] }
  ])));
  assert.doesNotMatch(mixed, /架盾推挡腔/);
  assert.doesNotMatch(mixed, /逗号两半句/);

  const streak = buildExpressionFeedback(collectUnits(makeRows([
    { user: '洗脚吗', bot: ['自己找群主喊去，少来逗我'] },
    { user: '转人工', bot: ['偏不转，你能拿我怎么样'] },
    { user: 'api', bot: ['哪来的什么 api，听不懂你在说啥'] },
    { user: '再问', bot: ['别惦记啦，没有这东西'] },
    { user: '装哭', bot: ['想得倒美，我是真唱不来'] }
  ])));
  assert.match(streak, /架盾推挡腔/);
  assert.match(streak, /逗号两半句/);
});
