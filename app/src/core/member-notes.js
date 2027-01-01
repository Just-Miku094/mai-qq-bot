import { isDeepStrictEqual as equal } from 'node:util';
import { isPlainObject } from './config-merge.js';
import { sanitizeUserText } from './util.js';

function invalid() {
  throw Object.assign(new Error('请核对 QQ 号和备注，单条限 200 字，最多 2000 条。'), { httpStatus: 400, code: 'NOTE_INVALID' });
}

// 先构造用户要求的完整结果，再与现有配置规划器归一化后的表比较。
// 不能只检查本人的键，数字键排序可能把另一个人的备注挤出上限。
export function prepareMemberNotes(current, change) {
  if (!isPlainObject(change)) invalid();
  const replace = Object.hasOwn(change, '__replace__');
  if (replace && (Object.keys(change).length !== 1 || !isPlainObject(change.__replace__))) invalid();
  const notes = replace ? {} : { ...(current.memberNotes || {}) };
  for (const [key, value] of Object.entries(replace ? change.__replace__ : change)) {
    if (!/^\d{1,15}$/.test(key) || typeof value !== 'string' || value.trim().length > 200) invalid();
    const cleaned = sanitizeUserText(value.trim()).trim();
    if (cleaned) notes[key] = cleaned;
    else if (value.trim()) invalid();
    else delete notes[key];
  }
  return { __replace__: notes };
}

export function verifyMemberNotes(patch, planned) {
  if (Object.hasOwn(patch, 'memberNotes') && !equal(patch.memberNotes.__replace__, planned.memberNotes)) invalid();
}
