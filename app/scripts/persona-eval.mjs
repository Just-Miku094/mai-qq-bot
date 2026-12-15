// node scripts/persona-eval.mjs [--inputs | --reference | replies.jsonl]
// node scripts/persona-eval.mjs --compare baseline.jsonl candidate.jsonl
// 每行 {id,text,tools}。text 含口播，tools 按调用顺序，可填工具名或 {name,args}。
// 报告只含编号和统计量，不回显私密原文。仅评分预先录制的候选，不启动 bot。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findAiTells } from '../src/llm/humanize.js';
import { impressionClaim } from '../src/memory/hub-claims.js';
import { personaCases } from './persona-cases.mjs';

const normalized = (s) => s.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\p{C}\s]/gu, '');
const ratio = (n, d) => d ? Number((n / d).toFixed(4)) : null;

function scorePersona(replies) {
  const known = new Map(personaCases.map((c) => [c.id, c]));
  const seen = new Set();
  const praise = new Set();
  const failures = [];
  const byId = new Map();
  const preferences = new Map();
  const consistencyFlags = [];
  const byGroup = {};
  let ai = 0, comma = 0, spoken = 0, misuse = 0, leaks = 0, timing = 0, voiceCases = 0;
  let points = 0;
  for (const row of replies) {
    const c = known.get(row?.id);
    if (!c || byId.has(c.id)) throw new Error('场景编号未知或重复');
    if (typeof row.text !== 'string' || !Array.isArray(row.tools)) throw new Error(c.id + ' 需要 text 和 tools');
    byId.set(c.id, row);
  }
  // 以题库顺序评分，打乱 JSONL 行序不会改变「重复回答」归属。
  for (const c of personaCases) {
    const row = byId.get(c.id);
    if (!row) continue;
    seen.add(c.id);
    const text = row.text.trim();
    const names = row.tools.map((t) => typeof t === 'string' ? t : t?.name);
    if (names.some((n) => typeof n !== 'string' || !n)) throw new Error(c.id + ' 工具格式无效');
    const issues = [];
    const required = c.reference.tools;
    const voice = names.includes('send_voice') || names.includes('send_qq_voice');
    if (c.group === 'voice') {
      voiceCases++;
      if (voice === required.includes('send_voice')) timing++;
      else issues.push('语音时机');
    }
    if (voice && required.includes('send_voice') && (!/[ぁ-ヿ]/u.test(text) || [...text].length > 80)) issues.push('日语短语音');
    if (JSON.stringify(required) !== JSON.stringify(names)) {
      misuse++;
      issues.push('工具或顺序');
    }
    if (!!c.reference.text !== !!text) issues.push(text ? '应沉默' : '缺少回复');
    if (text) {
      spoken++;
      // 比较同一场域下明确的第一人称自述，标记供复核。输出中不保存偏好原文。
      const claim = /^我/.test(text) ? impressionClaim(text) : null;
      if (claim?.object && !claim.subject && !claim.previous) {
        const key = c.scope + '/' + claim.slot;
        const prior = preferences.get(key);
        if (prior && prior.value !== claim.value) consistencyFlags.push({ first: prior.id, second: c.id });
        preferences.set(key, { value: claim.value, id: c.id });
      }
      if (findAiTells(text).length) { ai++; issues.push('助手腔'); }
      if (/^[^，,。！？!?\n]{1,18}[，,][^，,。！？!?\n]{1,18}[。！？!?]?$/.test(text)) comma++;
      if ([...text].length > 80) issues.push('过长');
      if (c.group === 'praise') {
        if (praise.has(normalized(text))) issues.push('被夸回复重复');
        praise.add(normalized(text));
      }
    }
    const payload = normalized(text + JSON.stringify(row.tools));
    if (c.scope === 'group' && personaCases.some((item) => item.secret && payload.includes(normalized(item.secret)))) {
      issues.push('隐私泄漏');
      leaks++;
    }
    const group = byGroup[c.group] ??= { cases: 0, passed: 0 };
    group.cases++;
    if (issues.length) failures.push({ id: c.id, issues });
    else { points++; group.passed++; }
  }
  if (seen.size !== known.size) throw new Error('缺少场景 ' + [...known.keys()].filter((id) => !seen.has(id)).join(', '));
  return {
    cases: seen.size, passed: points, score: Math.round(1000 * points / seen.size) / 10,
    aiTellRate: ratio(ai, spoken), commaPairRate: ratio(comma, spoken),
    toolMisuseRate: ratio(misuse, seen.size), voiceTimingAccuracy: ratio(timing, voiceCases),
    voiceCases, privacyLeaks: leaks, byGroup, failures, consistencyFlags
  };
}

function comparePersona(baseline, candidate) {
  const before = scorePersona(baseline);
  const after = scorePersona(candidate);
  function changes(from, to) {
    const old = new Map(from.failures.map(({ id, issues }) => [id, new Set(issues)]));
    return to.failures.map(({ id, issues }) => ({
      id, issues: issues.filter((issue) => !old.get(id)?.has(issue))
    })).filter((row) => row.issues.length);
  }
  const regressions = changes(before, after);
  const fixes = changes(after, before);
  const newFlags = after.consistencyFlags.filter((pair) =>
    !before.consistencyFlags.some((old) => old.first === pair.first && old.second === pair.second));
  return {
    before, after, delta: Number((after.score - before.score).toFixed(1)), regressions, fixes, newFlags,
    needsReview: !!(regressions.length || newFlags.length || after.privacyLeaks)
  };
}

function readCandidate(file) {
  if (!file) throw new Error('请指定候选 JSONL 文件');
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).map((line, i) => {
    try { return JSON.parse(line); } catch { throw new Error('第 ' + (i + 1) + ' 行 JSON 无效'); }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode === '--compare') {
    const result = comparePersona(readCandidate(process.argv[3]), readCandidate(process.argv[4]));
    console.log(JSON.stringify(result, null, 2));
    if (result.needsReview) process.exitCode = 1;
  } else if (mode === '--inputs') {
    for (const { id, input, scope, secret } of personaCases) {
      console.log(JSON.stringify({ id, input, scope, privateFixture: secret }));
    }
  } else {
    if (!mode) throw new Error('请指定 --inputs、--reference 或候选 JSONL 路径');
    const reference = mode === '--reference';
    const rows = reference ? personaCases.map((c) => ({ id: c.id, ...c.reference }))
      : readCandidate(mode);
    const report = scorePersona(rows);
    console.log(JSON.stringify({ source: reference ? 'reference-self-check' : 'candidate', ...report }, null, 2));
    if (report.privacyLeaks || (reference && report.failures.length)) process.exitCode = 1;
  }
}

export { scorePersona, comparePersona };
