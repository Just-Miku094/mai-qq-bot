import { getConfig } from '../core/config.js';
import { cappedByTokenSaver, tokenSaverCapsOf } from '../core/token-saver.js';
import { estimateQzoneTokens } from '../onebot/qzone-feed.js';
import { buildQzoneInteractionPrompt } from '../llm/qzone-interaction-prompt.js';
import { openAiTools, actionCounts, sanitizePlan } from './qzone-interactions-plan.js';
import { publicPost, publicReply } from './qzone-interactions-projection.js';

export function buildBatch(manager, kind, cfg) {
  const feeds = kind === 'reply' ? [] : manager.state.feeds
    .filter((item) => item.status === 'unread')
    .sort((a, b) => Number(b.post?.time || b.discoveredAt) - Number(a.post?.time || a.discoveredAt));
  const replies = kind === 'feed' ? [] : manager.state.comments
    .filter((item) => item.status === 'unread')
    .sort((a, b) => Number(b.comment?.time || b.discoveredAt) - Number(a.comment?.time || a.discoveredAt));
  const candidates = [
    ...replies.map((item) => ({ type: 'reply', item })),
    ...feeds.map((item) => ({ type: 'feed', item }))
  ].slice(0, cfg.maxBatchItems);
  const root = getConfig();
  const systemPrompt = buildQzoneInteractionPrompt(root.persona, { accountNickname: manager.onebot?.selfNickname || '' });
  const tools = openAiTools([submitToolDef([], [], cfg)]);
  // 与主运行同口径：省 Token 模式夹住单次预算上限
  const hardLimit = Math.min(
    Math.max(16000, Number(root.api?.contextWindowTokens) || 1000000),
    Math.max(20000, cappedByTokenSaver(Number(root.api?.maxRunTokens) || 160000, tokenSaverCapsOf(root)?.maxRunTokens))
  );
  const budget = Math.max(4000, hardLimit - 8192);
  const selected = [];
  let estimatedTokens = estimateQzoneTokens(systemPrompt) + estimateQzoneTokens(tools) + 500;
  for (const candidate of candidates) {
    const publicItem = candidate.type === 'feed'
      ? publicPost(candidate.item.post)
      : publicReply(candidate.item);
    const cost = estimateQzoneTokens(publicItem) + 80;
    if (estimatedTokens + cost > budget) break;
    selected.push({ ...candidate, publicItem });
    estimatedTokens += cost;
  }
  return {
    feeds: selected.filter((item) => item.type === 'feed')
      .map((item, index) => ({ id: `feed-${index + 1}`, state: item.item, data: item.publicItem })),
    replies: selected.filter((item) => item.type === 'reply')
      .map((item, index) => ({ id: `reply-${index + 1}`, state: item.item, data: item.publicItem })),
    deferredFeeds: feeds.length - selected.filter((item) => item.type === 'feed').length,
    deferredReplies: replies.length - selected.filter((item) => item.type === 'reply').length,
    estimatedTokens,
    budget
  };
}

export function submitToolDef(feeds, replies, cfg) {
  return {
    name: 'submit_qzone_interactions',
    description: '提交本批好友动态互动和评论回复决定。',
    parameters: {
      type: 'object',
      properties: {
        feedActions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              action: { type: 'string', enum: ['skip', 'like', 'comment', 'like_comment'] },
              content: { type: 'string', maxLength: cfg.commentMaxChars },
              reason: { type: 'string' }
            },
            required: ['id', 'action', 'content', 'reason']
          }
        },
        replyActions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              action: { type: 'string', enum: ['skip', 'reply'] },
              content: { type: 'string', maxLength: cfg.replyMaxChars },
              reason: { type: 'string' }
            },
            required: ['id', 'action', 'content', 'reason']
          }
        }
      },
      required: ['feedActions', 'replyActions']
    },
    execute: async (args) => ({
      content: JSON.stringify({
        accepted: true,
        counts: actionCounts(sanitizePlan(args, { feeds, replies }, cfg))
      })
    })
  };
}
