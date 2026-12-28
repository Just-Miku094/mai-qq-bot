import { interactionError, cleanText } from './qzone-interactions-policy.js';

export function openAiTools(defs) {
  return defs.map((def) => ({
    type: 'function',
    function: {
      name: def.name,
      description: def.description,
      parameters: def.parameters
    }
  }));
}

export function actionCounts(plan) {
  const counts = { likes: 0, comments: 0, replies: 0 };
  for (const item of plan.feedActions) {
    if (item.action === 'like' || item.action === 'like_comment') counts.likes += 1;
    if (item.action === 'comment' || item.action === 'like_comment') counts.comments += 1;
  }
  counts.replies = plan.replyActions.filter((item) => item.action === 'reply').length;
  return counts;
}

export function sanitizePlan(raw, batch, cfg) {
  const fail = (message) => {
    throw interactionError('QZONE_INTERACTION_DECISION_INVALID', message, 422);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('提交参数必须为 JSON 对象');
  if (!Array.isArray(raw.feedActions) || !Array.isArray(raw.replyActions)) {
    fail('feedActions 和 replyActions 必须为数组');
  }
  const feedIds = new Set(batch.feeds.map((item) => item.id));
  const replyIds = new Set(batch.replies.map((item) => item.id));
  const seenFeed = new Set();
  const seenReply = new Set();
  const feedActions = raw.feedActions.map((item) => {
    const id = String(item?.id || '');
    const action = String(item?.action || '');
    if (!feedIds.has(id) || seenFeed.has(id)) fail('feedActions 含未知或重复 id');
    if (!['skip', 'like', 'comment', 'like_comment'].includes(action)) {
      fail('好友动态 action 必须为 skip、like、comment 或 like_comment');
    }
    if ((!cfg.allowLikes && ['like', 'like_comment'].includes(action))
      || (!cfg.allowComments && ['comment', 'like_comment'].includes(action))) {
      fail('提交了当前设置不允许的好友动态操作');
    }
    const content = cleanText(item?.content, 1000);
    if (content.length > cfg.commentMaxChars) {
      fail(`评论不能超过 ${cfg.commentMaxChars} 个字符`);
    }
    if (/@\{uin:/i.test(content)) fail('评论正文不能直接包含 QQ 原生回复标记');
    if (['comment', 'like_comment'].includes(action) && !content) fail('评论内容不能为空');
    if (['skip', 'like'].includes(action) && content) fail('不评论时 content 必须为空');
    seenFeed.add(id);
    return { id, action, content, reason: cleanText(item?.reason, 200) };
  });
  const replyActions = raw.replyActions.map((item) => {
    const id = String(item?.id || '');
    const action = String(item?.action || '');
    if (!replyIds.has(id) || seenReply.has(id)) fail('replyActions 含未知或重复 id');
    if (!['skip', 'reply'].includes(action)) fail('评论回复 action 必须为 skip 或 reply');
    if (!cfg.allowReplies && action === 'reply') fail('当前设置不允许回复评论');
    const content = cleanText(item?.content, 1000);
    if (content.length > cfg.replyMaxChars) {
      fail(`回复不能超过 ${cfg.replyMaxChars} 个字符`);
    }
    if (/@\{uin:/i.test(content)) fail('回复正文不能直接包含 QQ 原生回复标记');
    if (action === 'reply' && !content) fail('回复内容不能为空');
    if (action === 'skip' && content) fail('不回复时 content 必须为空');
    seenReply.add(id);
    return { id, action, content, reason: cleanText(item?.reason, 200) };
  });
  if (seenFeed.size !== feedIds.size || seenReply.size !== replyIds.size) {
    fail('必须为本批次每个条目提交一次决定');
  }
  const counts = actionCounts({ feedActions, replyActions });
  if (counts.likes > cfg.maxLikesPerRun) fail(`本轮点赞不能超过 ${cfg.maxLikesPerRun} 条`);
  if (counts.comments > cfg.maxCommentsPerRun) fail(`本轮评论不能超过 ${cfg.maxCommentsPerRun} 条`);
  if (counts.replies > cfg.maxRepliesPerRun) fail(`本轮回复不能超过 ${cfg.maxRepliesPerRun} 条`);
  return { feedActions, replyActions };
}
