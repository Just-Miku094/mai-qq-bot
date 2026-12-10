import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanFriendVerificationText,
  formatAmbiguousFriendPendingReply,
  formatZeroTwoFriendRequestNotice,
  parseNaturalFriendDecisionCommand,
  computeSafePrivateAllowPatch
} from '../src/identity/friend-request-ux.js';

test('cleanFriendVerificationText strips QQ VIP binary color tags and control chars', () => {
  const dirty = '我是来自群聊“<$ÿĀ\u0011\u0016>ANIME.CLUB...”的群内唯一认证猛一（在线求烧0）';
  const cleaned = cleanFriendVerificationText(dirty);
  assert.equal(cleaned, '我是来自群聊“ANIME.CLUB...”的群内唯一认证猛一（在线求烧0）');
  assert.equal(cleaned.includes('<$'), false);
  assert.equal(/[\x00-\x1f]/.test(cleaned), false);

  assert.equal(cleanFriendVerificationText('   \u0000\u0011  '), '');
});

test('formatZeroTwoFriendRequestNotice uses natural Zero Two tone without robotic experimental header', () => {
  const req = {
    id: 'fr_123456abcdef',
    userId: '300300300',
    primaryName: '阿猛',
    comment: '我是来自群聊“<$ÿĀ\u0011\u0016>ANIME.CLUB...”的群友'
  };
  const noticeSingle = formatZeroTwoFriendRequestNotice(
    req,
    { sharedGroups: [{ groupId: '900100100', count: 12 }], totalGroupMessages: 12 },
    { pendingCount: 1, openAllPrivate: true }
  );
  assert.equal(noticeSingle.includes('【实验功能'), false);
  assert.match(noticeSingle, /Darling/);
  assert.match(noticeSingle, /300300300/);
  assert.match(noticeSingle, /900100100/);
  assert.match(noticeSingle, /聊过 12 句/);
  assert.equal(noticeSingle.includes('<$'), false);
  assert.match(noticeSingle, /直接回我「同意」或「拒绝」/);

  const noticeMulti = formatZeroTwoFriendRequestNotice(
    req,
    { sharedGroups: [] },
    { pendingCount: 3, openAllPrivate: true }
  );
  assert.match(noticeMulti, /3 条申请待定/);
  assert.match(noticeMulti, /同意 300300300/);
});

test('parseNaturalFriendDecisionCommand handles bare, remark, UIN, quoted, legacy, ambiguity, and zero-pending', () => {
  const req1 = { id: 'fr_aaaaaaaaaaaa', userId: '100010001', primaryName: '小阳', comment: '加个好友' };
  const req2 = { id: 'fr_bbbbbbbbbbbb', userId: '200020002', primaryName: '浮世', comment: '群里来的' };

  // 0 pending -> never hijacks normal chat
  assert.equal(parseNaturalFriendDecisionCommand('同意', { pendingRequests: [] }), null);
  assert.equal(parseNaturalFriendDecisionCommand('拒绝', { pendingRequests: [] }), null);

  // 1 pending -> bare short replies & remark work
  assert.deepEqual(
    parseNaturalFriendDecisionCommand('同意', { pendingRequests: [req1] }),
    { kind: 'decide', requestId: 'fr_aaaaaaaaaaaa', decision: 'approve', remark: '' }
  );
  assert.deepEqual(
    parseNaturalFriendDecisionCommand('拒绝', { pendingRequests: [req1] }),
    { kind: 'decide', requestId: 'fr_aaaaaaaaaaaa', decision: 'reject', remark: '' }
  );
  assert.deepEqual(
    parseNaturalFriendDecisionCommand('同意备注 小太阳', { pendingRequests: [req1] }),
    { kind: 'decide', requestId: 'fr_aaaaaaaaaaaa', decision: 'approve', remark: '小太阳' }
  );
  assert.deepEqual(
    parseNaturalFriendDecisionCommand('同意备注：小太阳', { pendingRequests: [req1] }),
    { kind: 'decide', requestId: 'fr_aaaaaaaaaaaa', decision: 'approve', remark: '小太阳' }
  );

  // 2 pending -> bare reply returns ambiguous instead of guessing
  const amb = parseNaturalFriendDecisionCommand('同意', { pendingRequests: [req1, req2] });
  assert.equal(amb?.kind, 'ambiguous');
  assert.equal(amb?.decision, 'approve');
  const ambMsg = formatAmbiguousFriendPendingReply([req1, req2]);
  assert.match(ambMsg, /100010001/);
  assert.match(ambMsg, /200020002/);

  // 2 pending -> QQ UIN + remark disambiguates cleanly
  assert.deepEqual(
    parseNaturalFriendDecisionCommand('同意 200020002 浮世酱', { pendingRequests: [req1, req2] }),
    { kind: 'decide', requestId: 'fr_bbbbbbbbbbbb', decision: 'approve', remark: '浮世酱' }
  );

  // 6-digit admin/inbox short code is NOT captured by UIN matcher
  assert.equal(
    parseNaturalFriendDecisionCommand('同意 123456', { pendingRequests: [req1, req2] }),
    null
  );

  // Quoted notification bubble (with and without nickname parentheses) disambiguates even with multiple pending
  const quotedWithParen = 'Darling，有人来敲门想加我好友啦～\n· 对方：浮世（200020002）\n· 留言：「群里来的」';
  assert.deepEqual(
    parseNaturalFriendDecisionCommand('好呀', { pendingRequests: [req1, req2], quotedText: quotedWithParen }),
    { kind: 'decide', requestId: 'fr_bbbbbbbbbbbb', decision: 'approve', remark: '' }
  );
  const quotedBareUin = 'Darling，有人来敲门想加我好友啦～\n· 对方：200020002\n· 留言：「群里来的」';
  assert.deepEqual(
    parseNaturalFriendDecisionCommand('加吧 浮世喵', { pendingRequests: [req1, req2], quotedText: quotedBareUin }),
    { kind: 'decide', requestId: 'fr_bbbbbbbbbbbb', decision: 'approve', remark: '浮世喵' }
  );

  // Legacy full command remains supported
  assert.deepEqual(
    parseNaturalFriendDecisionCommand('同意好友申请 fr_aaaaaaaaaaaa', { pendingRequests: [req1, req2] }),
    { kind: 'decide', requestId: 'fr_aaaaaaaaaaaa', decision: 'approve', remark: '' }
  );
});

test('computeSafePrivateAllowPatch protects empty=allowAll, auto-heals legacy [ownerUin], and clears deny.private', () => {
  // Case 1: allow.private = [], allowAllWhenEmpty = true -> keep [] and produce empty patch
  const r1 = computeSafePrivateAllowPatch(
    { allowAllWhenEmpty: true, allow: { private: [] }, deny: { private: ['99999'] } },
    '300300300',
    { clearDeny: true, ownerUin: '100100100' }
  );
  assert.equal(r1.mode, 'kept_open_all');
  assert.equal(r1.patch.allow, undefined);
  assert.equal(r1.clearedDeny, false);
  assert.equal(r1.healedLegacyOwnerOnly, false);

  // Case 1b: allowAllWhenEmpty omitted (defaults true) & applicant in deny.private -> keep [] AND clear deny
  const r1b = computeSafePrivateAllowPatch(
    { allow: { private: [] }, deny: { private: ['300300300', '200200200'] } },
    '300300300',
    { clearDeny: true, ownerUin: '100100100' }
  );
  assert.equal(r1b.mode, 'kept_open_all');
  assert.equal(r1b.patch.allow, undefined);
  assert.equal(r1b.clearedDeny, true);
  assert.deepEqual(r1b.patch.deny.private, ['200200200']);

  // Case 2: Legacy single-entry [ownerUin] with allowAllWhenEmpty !== false -> auto-heal back to []
  const r2 = computeSafePrivateAllowPatch(
    { allowAllWhenEmpty: true, allow: { private: ['100100100'] }, deny: { private: [] } },
    '300300300',
    { clearDeny: true, ownerUin: '100100100' }
  );
  assert.equal(r2.mode, 'kept_open_all');
  assert.equal(r2.healedLegacyOwnerOnly, true);
  assert.deepEqual(r2.patch.allow.private, []);

  // Case 3: Explicit whitelist mode (allowAllWhenEmpty: false) -> appends new user
  const r3 = computeSafePrivateAllowPatch(
    { allowAllWhenEmpty: false, allow: { private: [] }, deny: { private: [] } },
    '300300300',
    { clearDeny: true, ownerUin: '100100100' }
  );
  assert.equal(r3.mode, 'added');
  assert.deepEqual(r3.patch.allow.private, ['300300300']);

  // Case 4: Custom multi-user whitelist -> appends new user without breaking existing entries
  const r4 = computeSafePrivateAllowPatch(
    { allowAllWhenEmpty: true, allow: { private: ['11111', '22222'] }, deny: { private: [] } },
    '300300300',
    { clearDeny: true, ownerUin: '100100100' }
  );
  assert.equal(r4.mode, 'added');
  assert.deepEqual(r4.patch.allow.private, ['11111', '22222', '300300300']);
});
