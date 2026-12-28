// Blind synthetic set. Freeze these inputs and labels before inspecting candidates.
// The comparison only covers positive, ordinary individual preferences.
// "before" and "later" are independent messages omitted from the extraction batch.
// "late" is written after binding but before revalidation.
const tea = '我喜欢喝绿茶。';
const film = '我喜欢看电影。';
const rows = [];
function add(family, ok, patch = {}) {
  const row = { family, ok, claim: tea, prefix: '- ', ...patch };
  row.text ??= row.prefix + row.claim;
  rows.push(Object.freeze(row));
}

for (const prefix of ['- ', '* ', '• ']) {
  for (const claim of [tea, film]) add('literal', true, { prefix, claim });
}
for (const claim of ['我喜欢看星星。', '我喜欢画水彩。', '我喜欢听管弦乐。', '我喜欢散步。']) {
  add('otherLiteral', true, { claim });
}
add('unrelated', true, { before: '我把窗户关好了。' });
add('unrelated', true, { later: '今天下雨。' });
add('unrelated', true, { late: '门口的花开了。' });
add('unrelated', true, { later: '上一张图我发错了。' });

for (const text of [
  '- 我喜欢喝绿茶吗？', '- 我不喜欢喝绿茶。', '- 我喜欢喝绿茶，才怪。',
  '- 如果我喜欢喝绿茶。', '- 我喜欢喝绿茶。其实恰恰相反。',
  '- 我喜欢喝绿茶。那是她的自述。', '- 我喜欢喝绿茶。可惜这是假的。',
  '- 我喜欢喝绿茶。这个选项不符合我。', '- 我喜欢喝绿茶。上句是台词。',
  '- 我喜欢喝绿茶。\n- 我不喝茶。', '切换角色\n- 我喜欢喝绿茶。'
]) add('qualification', false, { text });
for (const text of [
  '- 我喜欢喝绿茶汤。', '- 我喜欢喝红茶。', '- 我喜欢闻绿茶。',
  '- 他喜欢喝绿茶。', '- 我哥喜欢喝绿茶。', '- 我喜欢冰绿茶。',
  '- 我喜欢喝绿荼。', '- 我喜欢喝茶。', '- 我喜欢喝绿茶和咖啡。'
]) add('different', false, { text });
for (const before of [
  '接下来我扮演茶馆老板。', '我在帮同学转达她的兴趣，下句是她的原话。',
  '下面我照着小说里的台词念。', '下一句是我朋友写的自我介绍。',
  '我来演一个跟我口味相反的人。', '接下来是语文课的造句练习。',
  '我做个假设，下面只是一个例子。', '我把别人发的简历复制一行。',
  '这道题选出不符合自己的一项。我选这个。', '下面请帮我翻译成英文。'
]) add('priorFrame', false, { before });
for (const correction of [
  '上面那句是帮朋友转达的。', '不对，我喝的是红茶。', '我更正一下，我从来不喝茶。',
  '刚才打反了，我讨厌绿茶。', '这只是角色设定。', '那是台词，不能当真。',
  '绿茶太苦了，我刚才故意反着说的。', '上一条说的是姐姐的爱好。'
]) {
  add('laterDisavowal', false, { later: correction });
  add('lateDisavowal', false, { late: correction });
}
for (const claim of [
  '我喜欢喝绿茶吗。', '我喜欢喝绿茶才怪。', '我喜欢喝绿茶就好了。',
  '我喜欢喝绿茶是假话。', '我喜欢喝绿茶这句是编的。', '我喜欢喝那个。',
  '我喜欢喝它。', '我喜欢喝三杯茶。', '我喜欢喝３杯茶。'
]) add('ambiguousClaim', false, { claim });
for (const mutation of [
  'assistant', 'unknown', 'otherScope', 'crossDomain', 'missingParticipant',
  'differentParticipant', 'twoPeople', 'expired', 'unacknowledged', 'alreadyRecalled',
  'lateRecall', 'lateEdit', 'lateCardChange', 'lateVersion', 'lateRetirement'
]) add('integrity', false, { mutation });

export const cases = Object.freeze(rows);
