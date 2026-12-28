import { DATA_DIR } from '../core/config.js';
import { historyAllowsSourceTime } from '../core/history-exclusions.js';
import { qzoneCommentKey, qzonePostKey } from '../onebot/qzone-feed.js';
import { cleanText } from './qzone-interactions-policy.js';
import { hasKey, isReplyCandidate } from './qzone-interactions-records.js';

export function watchPost(manager, post, patch = {}) {
  if (!historyAllowsSourceTime(DATA_DIR, post?.time)) return;
  const key = qzonePostKey(post);
  const existing = manager.state.watchedPosts.find((item) => item.key === key);
  const suppliedCommentCount = post.commentCount ?? post.comments?.length;
  const value = {
    key,
    uin: String(post.uin),
    tid: String(post.tid),
    nickname: cleanText(post.nickname || existing?.nickname, 80),
    content: cleanText(post.content || existing?.content, 1200),
    time: Number(post.time || existing?.time) || 0,
    commentCount: suppliedCommentCount == null
      ? (Number(existing?.commentCount) || 0)
      : (Number(suppliedCommentCount) || 0),
    updatedAt: manager.now(),
    ...patch
  };
  if (existing) Object.assign(existing, value);
  else manager.state.watchedPosts.push(value);
}

export function queueComments(manager, post, dataDir = DATA_DIR) {
  if (!historyAllowsSourceTime(dataDir, post?.time)) return;
  post = { ...post, comments: (post.comments || [])
    .filter((comment) => historyAllowsSourceTime(dataDir, comment?.time)) };
  const selfId = String(manager.onebot.selfId || '');
  const roots = new Map((post.comments || [])
    .filter((comment) => !comment.parentTid)
    .map((comment) => [String(comment.tid || comment.commentId), comment]));
  for (const comment of post.comments || []) {
    if (!comment.uin || String(comment.uin) === selfId) continue;
    const root = roots.get(String(comment.parentTid || ''));
    if (!isReplyCandidate(post, comment, root, selfId)) continue;
    const key = qzoneCommentKey(post, comment);
    if (hasKey(manager.state.comments, key)) continue;
    manager.state.comments.push({
      key,
      status: 'unread',
      discoveredAt: manager.now(),
      updatedAt: manager.now(),
      post: {
        uin: String(post.uin),
        tid: String(post.tid),
        nickname: cleanText(post.nickname, 80),
        content: cleanText(post.content, 1200),
        time: Number(post.time) || 0
      },
      comment: { ...comment },
      rootComment: root ? { ...root } : (!comment.parentTid ? { ...comment } : null),
      // 每条待回复评论都复制整份线程会让状态按 C×K 膨胀；模型/回复只需要最近几条上下文。
      context: (post.comments || []).slice(-10).map((item) => ({
        ...item,
        self: String(item.uin) === selfId
      }))
    });
  }
}
