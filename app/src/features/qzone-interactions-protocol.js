/** 取一页好友动态；接口失败与返回结构异常都算失败，由 discoverFeeds 决定是否重试。 */
export async function fetchFeeds(manager, cfg, signal) {
  const data = await manager.onebot.call(
    'get_qzone_feeds',
    { page_num: 1, count: cfg.feedFetchCount },
    30000,
    signal
  );
  if (!Array.isArray(data?.feeds)) throw new Error('好友动态接口返回格式无效');
  return data;
}

export function readOwnPosts(manager, selfId, cfg, signal) {
  return manager.onebot.call(
    'get_qzone_msg_list',
    { target_uin: Number(selfId), pos: 0, num: cfg.ownPostCount },
    30000,
    signal
  );
}

export function readDetail(manager, post, signal) {
  return manager.qzoneWeb.getPostDetail(post.uin, post.tid, signal);
}

function findRoot(item) {
  if (item.rootComment) return item.rootComment;
  if (!item.comment.parentTid) return item.comment;
  return (item.context || []).find((comment) =>
    !comment.parentTid
    && String(comment.tid || comment.commentId) === String(item.comment.parentTid)
  ) || null;
}

export function replyToComment(manager, item, action, signal) {
  return manager.qzoneWeb.replyComment({
    ownerUin: item.post.uin,
    tid: item.post.tid,
    comment: item.comment,
    rootComment: findRoot(item),
    content: action.content,
    signal
  });
}

export function postComment(manager, item, action, signal) {
  return manager.onebot.call('comment_qzone', {
    tid: item.post.tid,
    target_uin: Number(item.post.uin),
    content: action.content
  }, 30000, signal);
}

export function likePost(manager, item, signal) {
  return manager.onebot.call('like_qzone', {
    tid: item.post.tid,
    target_uin: Number(item.post.uin),
    abstime: Number(item.post.time) || 0
  }, 30000, signal);
}
