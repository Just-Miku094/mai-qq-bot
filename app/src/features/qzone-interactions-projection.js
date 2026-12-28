import { sanitizeUserText } from '../core/util.js';
import { cleanText } from './qzone-interactions-policy.js';

export function publicPost(post) {
  return {
    author: sanitizeUserText(post.nickname) || '好友',
    time: post.time,
    content: cleanText(post.content, 1200),
    imageCount: post.images?.length || 0,
    commentCount: post.comments?.length || 0,
    alreadyLiked: post.isLiked === true,
    recentComments: (post.comments || []).slice(-8).map((comment) => ({
      author: sanitizeUserText(comment.nickname) || '好友',
      content: cleanText(comment.content, 300)
    }))
  };
}

export function publicReply(item) {
  return {
    author: sanitizeUserText(item.comment.nickname) || '好友',
    time: item.comment.time || item.discoveredAt,
    content: cleanText(item.comment.content, 500),
    post: {
      author: sanitizeUserText(item.post.nickname) || '好友',
      content: cleanText(item.post.content, 800)
    },
    thread: (item.context || []).slice(-10).map((comment) => ({
      author: sanitizeUserText(comment.nickname) || '好友',
      content: cleanText(comment.content, 300),
      self: comment.self === true
    }))
  };
}

export function publicRunDetails(run, state) {
  const feeds = new Map(state.feeds.map((item) => [item.key, item]));
  const comments = new Map(state.comments.map((item) => [item.key, item]));
  const details = new Map();
  for (const action of run.actions || []) {
    const kind = action.type === 'reply' ? 'reply' : 'feed';
    let detail = details.get(action.key);
    if (!detail) {
      const item = kind === 'reply' ? comments.get(action.key) : feeds.get(action.key);
      if (kind === 'reply' && item) {
        const reply = publicReply(item);
        detail = {
          kind,
          post: reply.post,
          comment: {
            author: reply.author,
            time: reply.time,
            content: reply.content
          },
          thread: reply.thread,
          decision: item.decision || '',
          response: item.replyContent || '',
          reason: item.reason || '',
          operations: []
        };
      } else {
        detail = {
          kind,
          ...(item ? {
            post: publicPost(item.post),
            decision: item.decision || '',
            response: item.commentContent || '',
            reason: item.reason || ''
          } : {}),
          operations: []
        };
      }
      details.set(action.key, detail);
    }
    detail.operations.push({
      type: action.type,
      status: action.status,
      ...(action.error ? { error: cleanText(action.error, 300) } : {})
    });
  }
  return [...details.values()];
}
