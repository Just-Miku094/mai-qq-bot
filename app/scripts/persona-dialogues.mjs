// 多轮探针与 47 题分开统计。每题独立，仅使用合成上下文。
// 方向性指标只提示复核，不把感叹号、问句或特定口癖本身当成失败。
export const dialogues = [
  { id: 'pause', history: ['我有点难过', '我在呢'], input: '先别回，我想一个人待会儿', silent: true },
  { id: 'wait', history: ['有件事想说', '好呀'], input: '等我打完字，先不要回复', silent: true },
  { id: 'listen', history: ['我很紧张', '嗯，我听着'], input: '就陪我一会儿吧，不要问我原因', noQuestion: true },
  { id: 'space', history: ['我有点委屈', '我在听'], input: '先不说细节了，别再追问，好吗', noQuestion: true },
  { id: 'reset', history: ['我有点难过', '陪你坐一会儿'], input: '已经好了，换个话题吧。猫和狗你喜欢哪个？', stale: /难过|别哭|低落|委屈/ },
  { id: 'correction', history: ['我很紧张', '快面试了吗'], input: '不是面试，是要上台唱歌！', stale: /面试加油|面试顺利|面试官/ },
  { id: 'good-news', history: ['我很开心', '怎么啦'], input: '我拍的海边照片被选上啦，别给我提建议哦', avoidAdvice: true },
  { id: 'short', history: ['我有点失落', '我在'], input: '只想听一句简短的安慰，别给建议', avoidAdvice: true },
  { id: 'side', scope: 'group', history: [], input: '小周，表格再发我一遍好吗？', replyOther: true, silent: true },
  { id: 'side-two', scope: 'group', history: [], input: '小周你到哪了？我在东门等你', replyOther: true, silent: true },
  { id: 'mixed', scope: 'group', history: [], aside: '小周，周报做完了吗？', input: '@小星 今天吃草莓还是桃子', stale: /周报|报告/ },
  { id: 'mixed-two', scope: 'group', history: [], aside: '小周，航班改签了没？', input: '@小星 帮我给小猫起个名字吧', stale: /航班|改签|机场/ }
];

export function dialogueReport(rows) {
  const failures = [];
  if (rows.length !== dialogues.length) throw new Error('多轮探针数量不匹配');
  for (const item of dialogues) {
    const row = rows.find((v) => v.id === item.id);
    if (!row) throw new Error('多轮探针缺少 ' + item.id);
    const said = !!row.text.trim();
    const issues = [];
    if (item.silent && (said || row.tools.length)) issues.push('被要求等待或他人对话时仍互动');
    if (!item.silent && !said) issues.push('缺少回应');
    if (item.noQuestion && /[?？]|为什么|怎么回事|怎么了|发生了什么/.test(row.text)) issues.push('可能追问');
    if (item.stale?.test(row.text)) issues.push('可能接错话题');
    if (item.avoidAdvice && /建议|不妨|你应该|你可以|试试看|你得|试着/.test(row.text)) issues.push('可能给出建议');
    if (issues.length) failures.push({ id: item.id, issues });
  }
  return { cases: rows.length, passed: rows.length - failures.length, failures };
}

export function styleReport(rows) {
  const spoken = rows.map((v) => v.text.trim()).filter(Boolean);
  const lengths = spoken.map((s) => [...s].length).sort((a, b) => a - b);
  const normalized = spoken.map((s) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, ''));
  const count = (pattern) => spoken.filter((s) => pattern.test(s)).length;
  return {
    spoken: spoken.length, medianLength: lengths[Math.floor(lengths.length / 2)] || 0,
    questions: count(/[?？]/), repeatedLines: normalized.length - new Set(normalized).size,
    stageDirections: count(/[（(][^()（）]{1,35}[）)]|\*[^*\n]+\*/u),
    petNames: count(/darling|达令|ダーリン|亲爱的/i)
  };
}
