// 入站好友请求体验增强模块（2026-12-10）：
//   1. 清洗 QQ 彩色群名二进制控制标签（如 <$ÿĀ\x11\x16>）与乱码；
//   2. 本地 0ms 查询申请人与 02 的同群互动上下文（熟面孔识别）；
//   3. 以 02 自然口吻生成私聊通知，告别生硬「实验功能·编号」工单腔；
//   4. 支持多种零门槛审批口令（裸「同意/拒绝」、引用气泡回复、「同意 QQ号 [备注]」、兼容旧 fr_xxx 编号）；
//   5. 统一私聊「留空=全员放行」保护逻辑，绝不再把单个新好友误塞进 allow.private 锁死其他人。

function stripCq(text) {
  return String(text || '').replace(/\[CQ:[^\]]*\]/g, '').trim();
}

/** 清洗 QQ 好友验证消息与昵称里的彩色群名二进制标签（<$ÿĀ...>）与不可见控制字符。 */
export function cleanFriendVerificationText(raw, maxLen = 300) {
  return String(raw ?? '')
    .replace(/<\$[\s\S]{0,20}?>/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffd]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/** 查询申请人在本地群聊库里的互动背景，帮助 02 辨认是否为同群熟面孔。 */
export function lookupApplicantContext({ userId, storeDb = null, identityStore = null } = {}) {
  const uin = String(userId || '').trim();
  const sharedGroups = [];
  let totalGroupMessages = 0;
  let latestGroupName = '';

  if (uin && storeDb?.prepare) {
    try {
      const rows = storeDb.prepare(`
        SELECT chat_key, COUNT(*) AS cnt, MAX(sender_name) AS last_name
        FROM messages
        WHERE sender_id = ? AND chat_key LIKE 'group:%'
        GROUP BY chat_key
        ORDER BY cnt DESC
        LIMIT 3
      `).all(uin);
      for (const r of rows) {
        const groupId = String(r.chat_key || '').replace(/^group:/, '');
        const count = Number(r.cnt) || 0;
        if (groupId && count > 0) {
          sharedGroups.push({ groupId, count });
          totalGroupMessages += count;
          if (!latestGroupName && r.last_name) {
            latestGroupName = cleanFriendVerificationText(r.last_name, 40);
          }
        }
      }
    } catch { /* 读上下文失败不影响通知 */ }
  }

  if (!latestGroupName && uin && identityStore?.getPerson) {
    try {
      const person = identityStore.getPerson(uin);
      if (person?.primaryName) latestGroupName = cleanFriendVerificationText(person.primaryName, 40);
    } catch { /* noop */ }
  }

  return { sharedGroups, totalGroupMessages, latestGroupName };
}

/** 生成 02 自然口吻的新好友申请通知（替代生硬的【实验功能·收到好友请求】）。 */
export function formatZeroTwoFriendRequestNotice(
  request,
  context = {},
  { pendingCount = 1, openAllPrivate = true } = {}
) {
  const userId = String(request?.userId || '').trim();
  const rawName = cleanFriendVerificationText(request?.primaryName || context?.latestGroupName || '', 40);
  const displayName = rawName && rawName !== userId ? `${rawName}（${userId}）` : userId;
  const comment = cleanFriendVerificationText(request?.comment || '', 180);

  const lines = [
    'Darling，有人来敲门想加我好友啦～',
    `· 对方：${displayName}`
  ];

  if (Array.isArray(context?.sharedGroups) && context.sharedGroups.length > 0) {
    const groupsText = context.sharedGroups.map((g) => g.groupId).join('、');
    lines.push(`· 印象：同群熟面孔（群 ${groupsText} · 聊过 ${Number(context.totalGroupMessages) || 0} 句）`);
  }

  lines.push(`· 留言：${comment ? `「${comment}」` : '（没写验证留言）'}`);

  if (Number(pendingCount) > 1) {
    lines.push(`这会儿有 ${Number(pendingCount)} 条申请待定，引用这条回「同意 / 拒绝」，或回「同意 ${userId}」我就知道是哪位啦～`);
  } else {
    const policyNote = openAllPrivate ? '' : '（通过后会自动放行私聊）';
    lines.push(`直接回我「同意」或「拒绝」就行${policyNote}，想顺手加备注可以回「同意备注 备注名」，也能去控制台「好友管理」点一下。`);
  }

  return lines.join('\n');
}

function decisionOfVerb(verb) {
  const v = String(verb || '').trim();
  if (/^(拒绝|不同意|不加|算了)$/.test(v)) return 'reject';
  return 'approve';
}

function extractTargetFromQuotedText(quotedText) {
  const q = String(quotedText || '');
  if (!/(?:加我好友|好友请求|好友申请|fr_[a-f0-9]{12})/i.test(q)) return null;
  const fr = /\b(fr_[a-f0-9]{12})\b/i.exec(q);
  if (fr) return { requestId: fr[1].toLowerCase(), userId: '' };
  const uin = /[（(](\d{5,15})[）)]/.exec(q) || /(?:对方[：:]\s*|QQ\s*[:：]?\s*)(\d{5,15})/i.exec(q);
  if (uin) return { requestId: '', userId: uin[1] };
  return null;
}

/**
 * 解析管理员在私聊里对入站好友请求的自然审批指令。
 * 返回：
 *   - { kind: 'decide', requestId, decision, remark }
 *   - { kind: 'ambiguous', decision, pendingRequests }
 *   - { kind: 'not_found', uin }
 *   - null（不是好友审批指令，继续交给后续逻辑/正常聊天）
 */
export function parseNaturalFriendDecisionCommand(rawText, { pendingRequests = [], quotedText = '' } = {}) {
  const text = stripCq(rawText);
  if (!text) return null;
  const pending = Array.isArray(pendingRequests) ? pendingRequests : [];

  // 1. 显式 fr_ 编号（完全向后兼容「同意好友申请 fr_xxx」以及简写「同意 fr_xxx [备注]」）
  const frMatch = /^\/?(同意|批准|通过|拒绝)(?:好友(?:申请)?)?\s+(fr_[a-f0-9]{12})(?:\s+(.{1,40}))?$/i.exec(text);
  if (frMatch) {
    return {
      kind: 'decide',
      requestId: frMatch[2].toLowerCase(),
      decision: decisionOfVerb(frMatch[1]),
      remark: cleanFriendVerificationText(frMatch[3] || '', 40)
    };
  }

  // 2. 显式申请人 QQ 号（7~15 位数字，刻意避开 6 位 admin/inbox 短码）
  const uinMatch = /^\/?(同意|批准|通过|拒绝)(?:好友(?:申请)?)?\s+(\d{7,15})(?:\s+(.{1,40}))?$/i.exec(text);
  if (uinMatch) {
    const decision = decisionOfVerb(uinMatch[1]);
    const uin = uinMatch[2];
    const remark = cleanFriendVerificationText(uinMatch[3] || '', 40);
    const hit = pending.find((r) => String(r?.userId || '') === uin);
    if (!hit) return { kind: 'not_found', uin };
    return { kind: 'decide', requestId: hit.id, decision, remark };
  }

  // 3. 引用某条好友申请通知气泡直接短回（「同意」「好呀」「加吧」「拒绝」「不加」等）
  const quotedTarget = extractTargetFromQuotedText(quotedText);
  if (quotedTarget) {
    const quoteReply = /^\/?(同意|批准|通过|好|好呀|好嘞|加吧|通过吧|可以|行|拒绝|不同意|不加|算了)(?:\s+(?:备注[:：\s]?)?(.{1,40}))?$/i.exec(text);
    if (quoteReply) {
      const decision = decisionOfVerb(quoteReply[1]);
      const remark = decision === 'approve' ? cleanFriendVerificationText(quoteReply[2] || '', 40) : '';
      const hit = quotedTarget.requestId
        ? pending.find((r) => String(r?.id || '').toLowerCase() === quotedTarget.requestId)
        : pending.find((r) => String(r?.userId || '') === quotedTarget.userId);
      if (hit) return { kind: 'decide', requestId: hit.id, decision, remark };
      if (quotedTarget.userId) return { kind: 'not_found', uin: quotedTarget.userId };
    }
  }

  // 4. 无编号快捷回复：仅当当前确有待审好友申请时生效（无待审绝不劫持日常聊天的「同意/拒绝」）
  if (!pending.length) return null;

  const bareExact = /^\/?(同意|批准|通过|拒绝|不同意)$/.exec(text);
  const remarkCmd = /^\/?(同意|批准|通过)\s*备注[:：\s]+(.{1,40})$/.exec(text);
  const friendKeyword = /^\/?(同意|批准|通过|拒绝)好友(?:申请)?(?:\s+(?:备注[:：\s]*)?(.{1,40}))?$/.exec(text);
  let decision = '';
  let remark = '';
  if (bareExact) {
    decision = decisionOfVerb(bareExact[1]);
  } else if (remarkCmd) {
    decision = decisionOfVerb(remarkCmd[1]);
    remark = cleanFriendVerificationText(remarkCmd[2] || '', 40);
  } else if (friendKeyword) {
    decision = decisionOfVerb(friendKeyword[1]);
    remark = decision === 'approve' ? cleanFriendVerificationText(friendKeyword[2] || '', 40) : '';
  } else {
    return null;
  }

  if (pending.length === 1) {
    return { kind: 'decide', requestId: pending[0].id, decision, remark };
  }
  return { kind: 'ambiguous', decision, pendingRequests: pending };
}

/** 格式化多人同时待审时的友好歧义提示。 */
export function formatAmbiguousFriendPendingReply(pendingRequests = []) {
  const list = (Array.isArray(pendingRequests) ? pendingRequests : []).slice(0, 6).map((r) => {
    const name = cleanFriendVerificationText(r?.primaryName || '', 24);
    return `· ${name && name !== r.userId ? `${name}（${r.userId}）` : r.userId}`;
  });
  return `Darling，这会儿有 ${pendingRequests.length} 个人都在等通过呢：\n${list.join('\n')}\n引用对应那条通知回「同意 / 拒绝」，或者回「同意 QQ号」我就去办～`;
}

/**
 * 计算私聊白名单安全更新补丁：
 *   - 只要 allowAllWhenEmpty !== false 且原名单为空（或仅残留历史遗留的 [ownerUin] 单人项），
 *     绝不写入单个新好友 QQ（且自愈清空遗留单人项），保住「留空 = 全员放行」语义！
 */
export function computeSafePrivateAllowPatch(currentConfig, userId, { clearDeny = true, ownerUin = '' } = {}) {
  const id = String(userId || '').trim();
  if (!/^\d{1,15}$/.test(id)) throw new Error('好友 QQ 号无效');
  const toList = (arr) => (Array.isArray(arr) ? arr.map((x) => String(x || '').trim()).filter(Boolean) : []);
  const rawAllow = toList(currentConfig?.allow?.private);
  const owner = String(ownerUin || currentConfig?.admin?.ownerUin || '').trim();
  const allowAllOn = currentConfig?.allowAllWhenEmpty !== false;
  const onlyOwnerLegacy = Boolean(allowAllOn && owner && rawAllow.length === 1 && rawAllow[0] === owner);
  const existingAllow = onlyOwnerLegacy ? [] : rawAllow;
  const keepOpenAll = allowAllOn && existingAllow.length === 0;

  const patch = {};
  if (keepOpenAll) {
    if (onlyOwnerLegacy) {
      patch.allow = { ...(currentConfig?.allow || {}), private: [] };
    }
  } else {
    patch.allow = { ...(currentConfig?.allow || {}), private: [...new Set([...existingAllow, id])] };
  }

  let clearedDeny = false;
  if (clearDeny) {
    const prevDeny = toList(currentConfig?.deny?.private);
    const nextDeny = prevDeny.filter((item) => item !== id);
    if (nextDeny.length !== prevDeny.length) {
      patch.deny = { ...(currentConfig?.deny || {}), private: nextDeny };
      clearedDeny = true;
    }
  }

  return {
    patch,
    mode: keepOpenAll ? 'kept_open_all' : 'added',
    clearedDeny,
    healedLegacyOwnerOnly: onlyOwnerLegacy
  };
}
