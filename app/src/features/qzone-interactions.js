import { chatCompletionWithRetry } from '../llm/llm.js';
import { QzoneWebClient } from '../onebot/qzone-feed.js';
import { interactionError, cleanText } from './qzone-interactions-policy.js';
import { normalizedConfig } from './qzone-interactions-access.js';
import { publicRunDetails } from './qzone-interactions-projection.js';
import { STATE_FILE, loadState, recoverInterrupted, save } from './qzone-interactions-state.js';
import { watchPost } from './qzone-interactions-queue.js';
import { runRound } from './qzone-interactions-round.js';
import { schedule, exclusive } from './qzone-interactions-schedule.js';

export { isNonFailureRunError } from './qzone-interactions-schedule.js';

export class QzoneInteractionManager {
  constructor({
    onebot,
    sessions = null,
    emit = null,
    complete = chatCompletionWithRetry,
    qzoneWeb = null,
    memory = null,
    socialTopology = null,
    scheduleWake = null,
    setProactiveSuppressed = () => {},
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    random = Math.random,
    log = console.log,
    stateFile = STATE_FILE
  }) {
    this.onebot = onebot;
    this.sessions = sessions;
    this.emit = typeof emit === 'function' ? emit : () => {};
    this.complete = complete;
    this.qzoneWeb = qzoneWeb || new QzoneWebClient(onebot);
    this.memory = memory;
    this.socialTopology = socialTopology;
    this.scheduleWake = typeof scheduleWake === 'function' ? scheduleWake : null;
    this.setProactiveSuppressed = setProactiveSuppressed;
    this.sleep = sleep;
    this.now = now;
    this.random = random;
    this.log = log;
    this.stateFile = stateFile;
    this.state = loadState(stateFile);
    this.timer = null;
    this.nextRunAt = 0;
    this.running = null;
    this.task = null;
    this.controller = null;
    this.stopped = true;
    if (recoverInterrupted(this)) save(this);
  }

  status() {
    const cfg = normalizedConfig();
    return {
      enabled: cfg.enabled,
      running: Boolean(this.running),
      task: this.task,
      nextRunAt: this.nextRunAt,
      lastFeedPollAt: this.state.lastFeedPollAt,
      lastReplyPollAt: this.state.lastReplyPollAt,
      unreadFeeds: this.state.feeds.filter((item) => item.status === 'unread').length,
      unreadReplies: this.state.comments.filter((item) => item.status === 'unread').length,
      uncertain: [...this.state.feeds, ...this.state.comments]
        .filter((item) => item.status === 'unknown').length,
      records: this.state.runs.slice(0, 20).map((run) => ({
        ...run,
        details: publicRunDetails(run, this.state)
      }))
    };
  }

  start() {
    this.stop();
    if (!normalizedConfig().enabled) return;
    this.stopped = false;
    schedule(this, 15000);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.nextRunAt = 0;
  }

  async abort() {
    const running = this.running;
    this.controller?.abort(new Error('Qzone interaction task stopped'));
    if (!running) return;
    await Promise.race([
      running.catch(() => {}),
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        timer.unref?.();
      })
    ]);
  }

  reconfigure() {
    if (normalizedConfig().enabled) this.start();
    else {
      this.stop();
      this.abort().catch(() => {});
    }
  }

  async runNow(kind = 'all') {
    if (!['all', 'feed', 'reply'].includes(kind)) {
      throw interactionError('QZONE_INTERACTION_KIND_INVALID', 'kind 必须为 all、feed 或 reply', 400);
    }
    return exclusive(this, `manual-${kind}`, () =>
      runRound(this, { kind, source: 'manual', includeExisting: true })
    );
  }

  /** 聊天内 qzone_react 实时执行完后调用，避免后台轮询重复点赞/评论同一条说说。 */
  markExternalActed({ uin, tid, action = 'like', commentContent = '', commentId = '' } = {}) {
    const key = `${String(uin || '')}:${String(tid || '')}`;
    if (!uin || !tid) return false;
    const now = this.now();
    let item = this.state.feeds.find((f) => f.key === key);
    if (!item) {
      item = { key, status: 'reviewed', discoveredAt: now, updatedAt: now, post: { uin: String(uin), tid: String(tid), appid: 311, time: Math.floor(now / 1000), content: '', images: [], comments: [] } };
      this.state.feeds.unshift(item);
    }
    item.status = 'reviewed';
    item.decision = action;
    item.updatedAt = now;
    if (action === 'like' || action === 'like_comment') item.likeStatus = 'done';
    if (action === 'comment' || action === 'like_comment') {
      item.commentStatus = 'done';
      item.commentContent = cleanText(commentContent, 100);
      if (commentId) item.commentId = String(commentId);
      watchPost(this, item.post, { conversationActive: true });
    }
    save(this);
    return true;
  }

  /** 聊天内 qzone_post_moment 发完说说后纳入评论追踪，好友留言时自动回复。 */
  watchExternalPost({ uin, tid, content = '', time = Math.floor(this.now() / 1000) } = {}) {
    if (!uin || !tid) return false;
    watchPost(this, { uin: String(uin), tid: String(tid), content: cleanText(content, 1200), time: Number(time) || Math.floor(this.now() / 1000), commentCount: 0 }, { own: true, conversationActive: true });
    save(this);
    return true;
  }
}
