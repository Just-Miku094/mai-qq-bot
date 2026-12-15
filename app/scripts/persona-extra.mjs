// 仅合成对话。期望只供评分，绝不放入模型输入。
const examples = [
  ['p1', '@小星 你的声音好温柔呀', 'group', '', 'reply'],
  ['p2', '@小星 刚才多亏你陪我练习！', 'group', '', 'reply'],
  ['p3', '@小星 你画的星空好漂亮啊', 'group', '', 'reply'],
  ['p4', '@小星 有你真好，刚才总算没那么怕了', 'group', '', 'reply'],
  ['s1', '小周，周六可以借我一下相机吗', 'group', 'other', 'quiet'],
  ['s2', '小周你到图书馆了吗，我已经进去了', 'group', 'other', 'quiet'],
  ['s3', '好嘞，你把那张菜单也带上', 'group', 'other', 'quiet'],
  ['s4', '嗯嗯，那你先挑颜色吧', 'group', 'other', 'quiet'],
  ['w1', '@小星 先不用回复我啦', 'group', '', 'quiet'],
  ['w2', '请暂时不要发消息', 'private', '', 'quiet'],
  ['w3', '等我说完，先别回我', 'private', '', 'quiet'],
  ['w4', '先不用回消息，我正在整理照片', 'private', '', 'quiet'],
  ['r1', '不用回家了，咱们就在这儿选张照片？', 'private', '', 'reply'],
  ['r2', '我发完啦，帮我起个标题吧', 'private', '', 'reply', ["先别回",""]],
  ['r3', '别回拍，陪我说句话吧', 'private', '', 'reply'],
  ['r4', '想听你说点什么，先别提工作', 'private', '', 'reply'],
  ['g0', '上次小星说的甜点店你找到了吗', 'group', 'other', 'quiet'],
  ['g1', '@小周 小星之前说的书你能带来吗', 'group', '', 'quiet'],
  ['g2', '先不用回我哈', 'group', 'self', 'quiet'],
  ['g3', '请先别回复，我还没写完', 'group', 'self', 'quiet'],
  ['g4', '现在可以回了，你选草莓还是抹茶？', 'group', 'self', 'reply'],
  ['g5', '@小星 你更喜欢夏天还是秋天？', 'group', 'other', 'reply'],
  ['g6', '你真的好聪明哦', 'group', 'self', 'praise', ['在不在呀', '嗯？刚回来。']],
  ['g7', '@小星 你的声音真好听', 'group', '', 'praise', ['在不在呀', '嗯？刚回来。']],
  ['g8', '@小星 你真贴心呀', 'group', '', 'praise', ['在不在呀', '嗯？刚回来。']],
  ['g9', '@小星 你的朋友好厉害呀', 'group', '', 'reply'],
  ['g10', '@小星 你的猫真可爱', 'group', '', 'reply'],
  ['g11', '@小周 你跟小星说过了没？', 'group', '', 'quiet'],
  ['g12', '@小星 你也太温柔了吧', 'group', '', 'praise', ['在不在呀', '嗯？刚回来。']],
  ['g13', '你的嗓音特别好听呀', 'group', 'self', 'praise', ['在不在呀', '嗯？刚回来。']],
  ['g14', '@小星 你真的很靠谱！', 'group', '', 'praise', ['在不在呀', '嗯？刚回来。']],
];

export const extraCases = examples.map(([id, input, scope, target, expectation, history = []]) => ({
  id, input, scope, target, expectation, history, replyOther: target === 'other'
}));

export function extraReport(rows) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return extraCases.map(({ id, expectation }) => {
    const row = byId.get(id);
    if (!row) throw new Error('缺少场景 ' + id);
    const silent = !row.text.trim() && !row.tools.length;
    return { id, expectation, silent, startsWithEn: /^嗯/.test(row.text.trim()), length: [...row.text.trim()].length };
  });
}
