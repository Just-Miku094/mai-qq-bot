// 总览、用量和设置共用一次刷新。/api/status 的轻量轮询始终只读取缓存。
import { api } from './api.js';
import { QARegistry } from './registry.js';
import { state } from './state.js';

const quotaTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
});

const QUOTA_MESSAGES = {
  quota_login_required: '请在服务器检查 agy 登录后再手动刷新',
  quota_cli_unavailable: '请检查本机 agy 程序路径和 ACP 设置',
  quota_cooldown: '查询间隔未满，请稍后再试',
  quota_rate_limited: '额度查询受限，请稍后重试',
  quota_timeout: '额度查询超时，请重试',
  no_quota_info: '上游未返回额度，请稍后重试',
  quota_unavailable: '额度服务暂时不可用，请稍后重试',
  console_unreachable: '同步失败，请检查控制台连接后重试',
  console_denied: '控制台登录已失效或无刷新权限'
};

function quotaStamp(q) {
  return Number(q?.attemptedAt || q?.fetchedAt) || 0;
}

function quotaSyncInfo(q, hold = state.status?.proTurbo?.acpHold) {
  const sync = state.quotaRefresh;
  const code = sync.error || q?.lastError || (q?.available === false ? q.reason || 'quota_unavailable' : '');
  const stamp = Number(q?.fetchedAt);
  const date = stamp > 0 ? new Date(stamp) : null;
  const time = date && Number.isFinite(date.getTime())
    ? quotaTime.format(date)
    : '';
  const cached = time ? ' · 上次同步 ' + time : '';
  if (hold) {
    const until = Number(hold.retryAt);
    const limited = until > 0 && Number.isFinite(new Date(until).getTime());
    const action = hold.code === 'ACP_STATE_UNREADABLE' || hold.persisted === false
      ? '请检查本机暂停记录'
      : hold.code === 'ACP_ACCESS_DENIED' ? '请检查官方登录与权限' : '请在官方客户端完成验证';
    const label = limited ? 'ACP 限流' : 'ACP 已暂停';
    const text = limited ? label + ' · ' + quotaTime.format(new Date(until)) + ' 后可接收新请求'
      : label + ' · ' + action + '，再到设置的模型 API 手动恢复';
    return { warning: true, blocked: true, label, text: text + cached };
  }
  if (sync.pending) return { busy: true, text: '正在同步额度…' + cached };
  if (code) return { warning: true, text: (QUOTA_MESSAGES[code] || QUOTA_MESSAGES.quota_unavailable) + cached };
  if (sync.notice) return { text: sync.notice + cached };
  if (q?.stale) return { warning: true, text: '旧记录，请手动刷新' + cached };
  return { text: time ? '上次同步 ' + time + ' · 仅手动更新' : (q?.available ? '上次查询结果' : '点击「刷新额度」查询，平时只读本机记录') };
}

function quotaResetLabel(bucket) {
  if (!bucket) return '暂无数据';
  const label = bucket.resetCountdown;
  if (label === '已到重置窗口') return '已到重置时间';
  if (label && label !== '未知') return label + '后重置';
  if (Number.isFinite(bucket.minutesToReset)) return bucket.minutesToReset + ' 分钟后重置';
  return '未提供重置时间';
}

// 状态请求可能在点刷新之前发出、之后才返回。只保护额度，其他状态仍用新响应。
function reconcileQuotaPoll(next, previous) {
  const current = state.status?.proTurbo;
  const fresh = next?.proTurbo;
  if (!fresh?.isAcp || !current?.isAcp) return next;
  if (current.quota !== previous && quotaStamp(current.quota) > quotaStamp(fresh.quota)) {
    fresh.quota = current.quota;
  }
  if (quotaStamp(fresh.quota) > quotaStamp(current.quota)) {
    state.quotaRefresh.error = '';
    state.quotaRefresh.notice = '';
  }
  return next;
}

function acceptQuota(pt) {
  if (!pt?.quota) return false;
  if (!state.status) state.status = {};
  const current = state.status.proTurbo;
  if (current && current.isAcp !== pt.isAcp) return false;
  if (quotaStamp(pt.quota) < quotaStamp(current?.quota)) return false;
  state.status.proTurbo = { ...current, ...pt };
  state.quotaRefresh.error = '';
  return true;
}

function refreshProQuota() {
  if (state.status?.proTurbo?.acpHold) return;
  const sync = state.quotaRefresh;
  if (sync.pending) return sync.pending;
  sync.error = '';
  sync.notice = '';
  sync.pending = api('/api/maibot/pro-turbo/refresh', {
    method: 'POST', body: JSON.stringify({ manual: true }),
    signal: typeof AbortSignal !== 'undefined' ? AbortSignal.timeout?.(20_000) : undefined
  }).then(result => {
    const pt = result?.proTurbo;
    if (pt?.acpHold && state.status?.proTurbo) {
      state.status.proTurbo.acpHold = pt.acpHold;
      return;
    }
    if (!pt?.quota) {
      sync.error = 'quota_unavailable';
      return;
    }
    if (pt.quota.throttled) {
      sync.notice = '查询间隔未满，请稍后再试';
      if (pt.quota.lastError || pt.quota.stale) sync.error = pt.quota.lastError || 'quota_cooldown';
      return;
    }
    if (acceptQuota(pt) && result.ok === false && !pt.quota.lastError && !pt.quota.stale) {
      sync.error = pt.quota.reason || 'quota_unavailable';
    }
  }).catch(error => {
    if (error?.status === 401 || error?.status === 403) sync.error = 'console_denied';
    else sync.error = error?.name === 'TimeoutError' ? 'quota_timeout' : 'console_unreachable';
  }).finally(() => {
    sync.pending = null;
    QARegistry.after('proQuota');
  });
  QARegistry.after('proQuota');
  return sync.pending;
}

export { acceptQuota, quotaSyncInfo, quotaResetLabel, reconcileQuotaPoll, refreshProQuota };
