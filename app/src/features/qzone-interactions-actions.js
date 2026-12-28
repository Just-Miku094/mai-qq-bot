import { cleanText } from './qzone-interactions-policy.js';
import { save } from './qzone-interactions-state.js';
import { watchPost } from './qzone-interactions-queue.js';
import { replyToComment, postComment, likePost } from './qzone-interactions-protocol.js';

async function pauseBetweenActions(manager, cfg, count) {
  if (!count) return;
  const min = Math.min(cfg.actionDelayMinMs, cfg.actionDelayMaxMs);
  const max = Math.max(cfg.actionDelayMinMs, cfg.actionDelayMaxMs);
  const ms = Math.round(min + manager.random() * (max - min));
  if (ms > 0) await manager.sleep(ms);
}

export async function executePlan(manager, plan, batch, cfg, signal, run) {
  const feedMap = new Map(batch.feeds.map((item) => [item.id, item.state]));
  const replyMap = new Map(batch.replies.map((item) => [item.id, item.state]));
  let writes = 0;
  for (const action of plan.replyActions) {
    // 窗口关闭/手动停止后不再发起新的写入：未尝试的条目保持 unread，
    // 留给下一个活跃窗口重试；catch 里的 unknown 只覆盖"在途中止"。
    if (signal?.aborted) break;
    const item = replyMap.get(action.id);
    item.decision = action.action;
    item.reason = action.reason;
    item.updatedAt = manager.now();
    if (action.action === 'skip') {
      item.status = 'reviewed';
      continue;
    }
    await pauseBetweenActions(manager, cfg, writes++);
    // ⚠️ 动作间隔是一次**不感知 abort 的 setTimeout**：中止正好落在这一步时，循环头那次
    // 检查已经过去了。下面 replyComment 带着已中止的 signal 会立刻抛错，被 catch 里的
    // `signal.aborted` 分支记成 unknown —— 而这条**根本没发出去**，本该保持 unread 留给
    // 下个窗口重试（与 docs/QZONE_INTERACTIONS.md 的不变量、以及本文件「写入前中止」
    // 那条用例直接矛盾）。所以等待**之后**必须再查一次（2026-10-04 全面复审 P2）。
    if (signal?.aborted) break;
    item.status = 'acting';
    item.replyContent = action.content;
    save(manager);
    try {
      const result = await replyToComment(manager, item, action, signal);
      item.status = 'replied';
      item.replyCommentId = result.commentId || '';
      item.updatedAt = manager.now();
      watchPost(manager, item.post, {
        conversationActive: true,
        lastDetailPollAt: manager.now()
      });
      run.actions.push({ type: 'reply', key: item.key, status: 'done' });
    } catch (error) {
      if (signal?.aborted) {
        // 走到这里说明中止发生在请求**在途**时（发出前的中止已被循环头拦截）：
        // 无法确认服务端是否已写入，按模块自身不变量（docs/QZONE_INTERACTIONS.md
        // 「写入发起后中断 → unknown，永不自动重试」）记 unknown 等人工核对。
        // 原来恢复成 unread 会把可能已发出的回复在下一轮再发一遍（5aaa134 引入的回归）。
        // break 是兜底：正常情况下循环头已经拦住了后续条目。
        item.status = 'unknown';
        item.error = 'aborted';
        item.updatedAt = manager.now();
        run.actions.push({ type: 'reply', key: item.key, status: 'unknown', error: 'aborted' });
        save(manager);
        break;
      }
      item.status = 'unknown';
      item.error = cleanText(error?.message ?? error, 500);
      item.updatedAt = manager.now();
      run.actions.push({ type: 'reply', key: item.key, status: 'unknown', error: item.error });
    }
    save(manager);
  }
  for (const action of plan.feedActions) {
    // 同 reply 循环：中止后不再发起新写入，未尝试条目保持 unread 可重试。
    if (signal?.aborted) break;
    const item = feedMap.get(action.id);
    item.decision = action.action;
    item.reason = action.reason;
    item.updatedAt = manager.now();
    if (action.action === 'skip') {
      item.status = 'reviewed';
      continue;
    }
    const wantsComment = action.action === 'comment' || action.action === 'like_comment';
    const wantsLike = action.action === 'like' || action.action === 'like_comment';
    if (wantsComment) {
      await pauseBetweenActions(manager, cfg, writes++);
      // 同 reply 循环：间隔等待不感知 abort，这里必须再查一次，否则"根本没发出去"
      // 的评论会被下面的 catch 记成 unknown（2026-10-04 全面复审 P2）。
      if (signal?.aborted) {
        // 等待期间中止：还没到 acting，条目保持 unread，下个活跃窗口可以重试。
        item.status = 'unread';
        item.commentContent = '';
        item.updatedAt = manager.now();
        save(manager);
        break;
      }
      // 过了等待与中止检查才落 acting：硬杀/掉电发生在等待中时，磁盘上仍是 unread，
      // 不会在下次启动时被误判成“可能已经发出”的 unknown（回复循环同口径）。
      item.status = 'acting';
      item.commentContent = action.content;
      save(manager);
      try {
        const result = await postComment(manager, item, action, signal);
        item.commentStatus = 'done';
        item.commentId = String(result?.comment_id || '');
        watchPost(manager, item.post, { ownComment: action.content });
        run.actions.push({ type: 'comment', key: item.key, status: 'done' });
      } catch (error) {
        if (signal?.aborted) {
          // 同上：在途中止按 unknown 处理，绝不回到 unread 重来 —— 否则已发出的评论会被
          // 下一轮重新决策、重复发布（like_comment 里评论已 done 后点赞被中止的场景尤其如此）。
          // break：signal 已中止，后面未尝试的条目保持 unread 留待重试。
          item.commentStatus = 'unknown';
          item.status = 'unknown';
          item.error = 'aborted';
          run.actions.push({ type: 'comment', key: item.key, status: 'unknown', error: 'aborted' });
          save(manager);
          break;
        }
        item.commentStatus = 'unknown';
        item.status = 'unknown';
        item.error = cleanText(error?.message ?? error, 500);
        run.actions.push({ type: 'comment', key: item.key, status: 'unknown', error: item.error });
        save(manager);
        continue;
      }
    }
    if (wantsLike && !item.post.isLiked) {
      await pauseBetweenActions(manager, cfg, writes++);
      // 同上：间隔等待不感知 abort，这里必须再查一次（2026-10-04 全面复审 P2）
      if (signal?.aborted) {
        // 等待期间中止：评论阶段可能已经成功（like_comment），只有“评论没发过”才回 unread；
        // 否则回 unread 会让下一轮重复评论（模型看不到自己已评论过）。
        if (item.commentStatus === 'done') {
          item.status = 'reviewed';   // 保住评论成果；点赞这一下丢了就算了（低价值、不会重复）
        } else {
          item.status = 'unread';     // 本次确实什么都没发出去 → 留给下个活跃窗口
          item.commentContent = '';
        }
        item.updatedAt = manager.now();
        save(manager);
        break;
      }
      // 同评论分支：过了等待与中止检查才落 acting，硬杀时不会把没尝试的点赞误标 unknown。
      item.status = 'acting';
      item.commentContent = action.content;
      save(manager);
      try {
        await likePost(manager, item, signal);
        item.likeStatus = 'done';
        run.actions.push({ type: 'like', key: item.key, status: 'done' });
      } catch (error) {
        if (signal?.aborted) {
          // 同上：点赞在途中止记 unknown；commentStatus 保持原值 —— 评论可能已经成功，
          // 不能因为点赞中止就被抹掉或跟着重做。break：未尝试的条目保持 unread 留待重试。
          item.likeStatus = 'unknown';
          item.status = 'unknown';
          item.error = 'aborted';
          run.actions.push({ type: 'like', key: item.key, status: 'unknown', error: 'aborted' });
          save(manager);
          break;
        }
        item.likeStatus = 'unknown';
        item.status = 'unknown';
        item.error = cleanText(error?.message ?? error, 500);
        run.actions.push({ type: 'like', key: item.key, status: 'unknown', error: item.error });
        save(manager);
        continue;
      }
    }
    item.status = 'reviewed';
    item.updatedAt = manager.now();
    save(manager);
  }
  try {
    manager.socialTopology?.ingestQzoneRun({
      feeds: batch.feeds,
      replies: batch.replies,
      feedActions: plan.feedActions,
      replyActions: plan.replyActions,
      memory: manager.memory,
      scheduleWake: manager.scheduleWake,
      now: manager.now()
    });
  } catch { /* 社交拓扑归档失败不影响空间主流程 */ }
}
