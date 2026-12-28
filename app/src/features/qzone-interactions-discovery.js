import { hasKey } from './qzone-interactions-records.js';
import { DATA_DIR, getConfig } from '../core/config.js';
import { historyAllowsSourceTime } from '../core/history-exclusions.js';
import { resolveSelfName } from '../core/util.js';
import { parseQzoneFeed, qzonePostKey } from '../onebot/qzone-feed.js';
import { HOUR_MS, cleanText, detailIntervalMs } from './qzone-interactions-policy.js';
import { watchPost, queueComments } from './qzone-interactions-queue.js';
import { fetchFeeds, readOwnPosts, readDetail } from './qzone-interactions-protocol.js';

// 腾讯侧 feeds3_html_more 偶发繁忙（network busy / 使用人数过多）通常几十秒内恢复：
// 抓取失败先等一会儿重试一次，仍失败才记账走退避。
const FEED_RETRY_DELAY_MS = 45000;

/** 重试前的等待；这期间被中止就立刻结束等待，由调用方 throwIfAborted 收尾。 */
async function waitBeforeFeedRetry(manager, signal) {
  if (!signal) {
    await manager.sleep(FEED_RETRY_DELAY_MS);
    return;
  }
  if (signal.aborted) return;
  await Promise.race([
    manager.sleep(FEED_RETRY_DELAY_MS),
    new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  ]);
}

export async function discoverFeeds(manager, cfg, signal) {
  let data;
  try {
    data = await fetchFeeds(manager, cfg, signal);
  } catch (error) {
    signal?.throwIfAborted();
    console.log(
      `[qzone-interactions] 好友动态抓取失败，${Math.round(FEED_RETRY_DELAY_MS / 1000)} 秒后重试一次:`,
      cleanText(error?.message ?? error, 200)
    );
    await waitBeforeFeedRetry(manager, signal);
    signal?.throwIfAborted();
    data = await fetchFeeds(manager, cfg, signal);
  }
  const cutoff = Math.floor((manager.now() - cfg.maxAgeHours * HOUR_MS) / 1000);
  let discovered = 0;
  for (const raw of data.feeds) {
    const post = parseQzoneFeed(raw);
    if (!historyAllowsSourceTime(DATA_DIR, post.time)) continue;
    post.comments = (post.comments || [])
      .filter((comment) => historyAllowsSourceTime(DATA_DIR, comment?.time));
    if (post.appid !== 311 || !post.tid || !post.uin || post.time < cutoff) continue;
    if (post.uin === String(manager.onebot.selfId || '')) {
      watchPost(manager, post);
      queueComments(manager, post);
      continue;
    }
    const key = qzonePostKey(post);
    const existing = manager.state.feeds.find((item) => item.key === key);
    if (existing) {
      existing.post = post;
      existing.updatedAt = manager.now();
    } else {
      manager.state.feeds.push({
        key,
        status: 'unread',
        discoveredAt: manager.now(),
        updatedAt: manager.now(),
        post
      });
      discovered += 1;
    }
    if (hasKey(manager.state.watchedPosts, key)) queueComments(manager, post);
  }
  manager.state.lastFeedPollAt = manager.now();
  return discovered;
}

export async function discoverReplies(manager, cfg, signal) {
  const selfId = String(manager.onebot.selfId || '');
  if (!selfId) throw new Error('无法确认当前登录 QQ');
  const candidates = new Map();
  // 主路径：自己的动态列表，评论数的权威来源。这个接口在 Qzone 侧常被限流（retcode=100），
  // 失败不致命：feed 轮会持续用 watchPost 刷新自己动态的评论数，本轮退回"已关注动态 +
  // Cookie 详情接口"的兜底节奏即可，不再让整轮回复检查失败、触发退避。
  let countsReliable = false;
  try {
    const own = await readOwnPosts(manager, selfId, cfg, signal);
    if (!Array.isArray(own?.msglist)) throw new Error('自己的动态列表返回格式无效');
    countsReliable = true;
    for (const item of own.msglist) {
      const post = {
        uin: selfId,
        tid: String(item.tid || ''),
        nickname: resolveSelfName(getConfig().persona || {}, manager.onebot.selfNickname || ''),
        content: cleanText(item.content, 1200),
        time: Number(item.time) || 0,
        commentCount: Number(item.comment_num) || 0
      };
      if (!post.tid) continue;
      if (!historyAllowsSourceTime(DATA_DIR, post.time)) continue;
      // 自己的动态也必须受 maxAgeHours 约束：列表里可能还有几周前的旧动态，
      // 评论数一变就回复会让"只处理最近 N 小时"失效。
      const ageMs = manager.now() - Number(post.time) * 1000;
      if (!post.time || ageMs > cfg.maxAgeHours * HOUR_MS) continue;
      const previous = manager.state.watchedPosts.find((watch) => watch.key === qzonePostKey(post));
      watchPost(manager, post, { own: true });
      if (post.commentCount > 0
        && Number(previous?.scannedCommentCount) !== post.commentCount) {
        candidates.set(qzonePostKey(post), post);
      }
    }
  } catch (error) {
    manager.log(`[qzone-interactions] 自己的动态列表不可用，本轮改用已关注动态兜底（${cleanText(error?.message ?? error, 120)}）`);
  }
  for (const watched of manager.state.watchedPosts) {
    if (!watched.tid || !watched.uin) continue;
    const ageMs = manager.now() - Number(watched.time) * 1000;
    if (ageMs > cfg.maxAgeHours * HOUR_MS) continue;
    if (candidates.has(watched.key)) continue;
    if (watched.own && !watched.conversationActive && countsReliable) {
      // 评论数可靠时，只在它变化后才值得拉一次详情
      if (Number(watched.commentCount) <= 0
        || Number(watched.scannedCommentCount) === Number(watched.commentCount)) continue;
    } else {
      // 评论数拿不到（限流兜底）或非自己的动态：按节奏定期拉详情，靠评论 key 去重
      const interval = detailIntervalMs(ageMs, cfg);
      if (manager.now() - Number(watched.lastDetailPollAt || 0) < interval) continue;
    }
    candidates.set(watched.key, { ...watched });
  }
  let discovered = 0;
  for (const post of [...candidates.values()]
    .sort((a, b) => Number(b.time) - Number(a.time))
    .slice(0, 20)) {
    signal?.throwIfAborted();
    try {
      const detail = await readDetail(manager, post, signal);
      const before = manager.state.comments.length;
      queueComments(manager, { ...post, ...detail });
      discovered += manager.state.comments.length - before;
      watchPost(manager,
        { ...post, ...detail },
        {
          scannedCommentCount: Number(detail.commentCount) || detail.comments?.length || 0,
          lastDetailPollAt: manager.now()
        }
      );
    } catch (error) {
      const watched = manager.state.watchedPosts.find((item) => item.key === qzonePostKey(post));
      if (watched) {
        watched.lastDetailPollAt = manager.now();
        watched.lastError = cleanText(error?.message ?? error, 300);
      }
    }
  }
  manager.state.lastReplyPollAt = manager.now();
  return discovered;
}
