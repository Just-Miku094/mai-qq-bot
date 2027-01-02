// 由 ui/app.js 机械拆出（2026-10-01，改进方案 §11「UI 结构治理」）。
// 跨文件引用一律走 import（模块作用域，不往全局词法环境里放东西）；可变状态挂 state，见 AGENTS.md。
// 搬运只切不改：每个声明的源码与拆分前逐字节一致（test/ui-modules.test.mjs 的守恒断言盯住）。
'use strict';


import {
  loadFriendFeaturePage, loadIdentityFeaturePage, loadIncidentFeaturePage, refreshStatus, renderBanner,
  renderControlHub, switchTab
} from '../app.js';
import { api } from '../core/api.js';
import { THREAD_STATE_LABEL } from '../core/constants.js';
import { askForConfirmation, closeDialog, setStatusLabel, updateOnebotStatusLine } from '../core/dom-util.js';
import { $, esc } from '../core/dom.js';
import {
  chatNameOf, fmtRemainingMs, fmtTime, fmtTok, fmtTokens, fmtYuan, formatChatTitle, mulOf, onebotIssueText
} from '../core/format.js';
import {
  lifecycleRemainingText, lifecycleRunsFor, lifecycleStateOf, triggerKindLabel
} from '../core/lifecycle-labels.js';
import { state } from '../core/state.js';
import { loadChats } from './chat.js';
import { loadExperimentalFeatureStatuses } from './features.js';
import { loadDailyMomentsStatus, loadQzoneInteractionStatus } from './moments.js';
function lifecycleAggregate(s) {
  const groupedRuns = lifecycleRunsFor(s);
  const runs = groupedRuns.length ? groupedRuns : [s];
  const origin = runs[0];
  const current = runs.find((run) => run.lifecycle?.isCurrent)
    || (s.lifecycle ? s : null)
    || runs.at(-1)
    || s;
  return {
    runs,
    origin,
    lifecycle: current?.lifecycle || s.lifecycle || null,
    totalTokens: runs.reduce(
      (sum, run) => sum + (Number(run.usage?.totalTokens) || 0),
      0
    ),
    totalCalls: runs.reduce(
      (sum, run) => sum + (Number(run.usage?.calls) || 0),
      0
    ),
    estimatedCost: runs.reduce(
      (sum, run) => sum + (Number(run.sessionMetrics?.estimatedCost) || 0),
      0
    )
  };
}

function renderLifecycleOverviewImpl(s) {
  if (s.conversationMode !== 'lifecycle') return '';
  const aggregate = lifecycleAggregate(s);
  const lifecycle = aggregate.lifecycle || {};
  const lifecycleState = lifecycle.state || lifecycleStateOf(s);
  const deadline = Number(lifecycle.deadline) || 0;
  const hardDeadline = Number(lifecycle.hardDeadline) || 0;
  const hardRemaining = hardDeadline > Date.now()
    ? fmtRemainingMs(hardDeadline - Date.now())
    : '-';
  return `
    <section class="lifecycle-overview" aria-label="生命周期运行摘要">
      <div>
        <span>起始触发</span>
        <strong>${esc(triggerKindLabel(aggregate.origin))}</strong>
        <small>${esc(aggregate.origin?.triggerReason || '未记录具体判定')}</small>
      </div>
      <div>
        <span>当前状态</span>
        <strong>${esc(THREAD_STATE_LABEL[lifecycleState] || lifecycleState || '-')}</strong>
        <small>${lifecycle.isCurrent ? '当前线程' : lifecycleState === 'closed' ? '线程已关闭' : '等待线程建立'}</small>
      </div>
      <div>
        <span>生命周期剩余</span>
        <strong class="lifecycle-remaining" data-deadline="${deadline}" data-lifecycle-state="${esc(lifecycleState)}">${esc(lifecycleRemainingText(deadline, lifecycleState))}</strong>
        <small>${lifecycleState === 'rollover_armed' ? '可续接窗口' : `硬上限 ${hardRemaining}`}</small>
      </div>
      <div>
        <span>预估总消耗</span>
        <strong>${fmtYuan(aggregate.estimatedCost)}</strong>
        <small>${fmtTokens(aggregate.totalTokens)} · ${fmtTok(aggregate.totalCalls)} 次调用 · ${fmtTok(aggregate.runs.length)} 批</small>
      </div>
    </section>`;
}

function runtimeWarning(status, view) {
  const parts = [];
  if (view.paused === true && status?.pauseReason === 'runtime-save-failed') {
    parts.push('当前进程已暂停，停用设置未能确认保存。重启前请先核对配置。');
  }
  if (view.recovery) {
    parts.push('上次操作中断，请先核对消息处理情况。');
    const checkpoints = {
      prepared: '操作已准备', history: '已关闭历史排除区间',
      config: '已保存配置', committed: '已完成提交，待收尾'
    };
    const stage = view.recoveryStage;
    if (typeof stage === 'string' && Object.hasOwn(checkpoints, stage)) {
      parts.push(`最后确认的进度为“${checkpoints[stage]}”。`);
    }
    parts.push('暂不可跳过积压或启用。');
  }
  return parts.join(' ');
}

function paintRuntimeControls() {
  const view = state.runtimeView;
  // 旧版横幅不认识回执和中断状态。保留停止入口，独立显示核实结果。
  let current = false;
  try { current = renderBanner() === true; } catch { /* 旧横幅可能无法展示字段不全的状态 */ }
  if (!current && view) {
    view.version = '';
    const banner = $('#banner');
    banner.classList.add('hidden');
    let fallback = $('#runtime-compat-notice');
    if (!fallback) {
      fallback = document.createElement('div');
      fallback.id = 'runtime-compat-notice';
      fallback.className = 'banner';
      fallback.setAttribute('role', 'status');
      banner.after(fallback);
    }
    fallback.textContent = ['控制台版本不一致，请刷新页面后再恢复、标读或启用。',
      view.warning, state.runtimeNotice, view.description].filter(Boolean).join(' ');
  }
  const busy = Boolean(state.runtimeAction);
  const paused = Boolean(state.paused);
  const button = $('#pause-btn');
  button.textContent = paused ? '恢复' : view && !view.known ? '紧急暂停' : '暂停';
  button.classList.toggle('is-paused', paused);
  button.disabled = busy || (paused && !view?.version);
  const mode = $('#runtime-mode');
  if (mode) {
    const blocked = !view?.version || view.recovery;
    mode.value = view?.mode || '';
    mode.title = blocked ? '请刷新核对运行状态后再启用' : '';
    mode.disabled = busy || !view || (view.mode === 'observe' && blocked);
    const active = mode.querySelector('[value="active"]');
    if (active) active.disabled = blocked;
  }
  // 旧横幅忽略运行控制的禁用条件。轮询或忙状态切换后，重新约束它刚生成的按钮。
  for (const btn of document.querySelectorAll('#banner-resume-btn, #banner-resume-read-btn')) {
    btn.disabled = Boolean(!paused || button.disabled || (view?.recovery && btn.id === 'banner-resume-read-btn'));
  }
  for (const btn of document.querySelectorAll('[data-ac6-mode], [data-ac6-action="pause"]')) {
    const nextMode = btn.dataset.ac6Mode;
    btn.disabled = nextMode ? Boolean(mode?.disabled || (nextMode === 'active' && (!view?.version || view.recovery)))
      : button.disabled || btn.classList.contains('is-warn') !== paused;
  }
}

function syncRuntimeControls(status, read) {
  if (read !== state.runtimeRead) return;
  const { paused, orchestrator, runtimeControl: info } = status || {};
  const mode = ['observe', 'active'].includes(orchestrator?.mode) ? orchestrator.mode : '';
  const known = typeof paused === 'boolean' && Boolean(mode);
  const valid = known && info?.mode === mode && info.paused === paused && typeof info.recovery === 'boolean'
    && typeof info.version === 'string' && info.version.trim() && $('#runtime-mode')?.dataset.runtimeGuard === '1';
  const view = { paused, mode, known, read, version: valid ? info.version : '', recovery: info?.recovery === true,
    recoveryStage: info?.recovery === true ? info.recoveryStage : undefined };
  view.description = known ? `当前为${mode === 'active' ? '启用' : '观察'}模式，${paused ? '已暂停' : '未暂停'}。`
    : '当前状态未核实，请刷新核对。';
  view.warning = runtimeWarning(status, view);
  const owner = state.runtimeAction;
  // 轮询会换发令牌。只有显示状态改变才在本地作废，原令牌的代次始终交给服务端复核。
  if (owner && (!valid || owner.mode !== mode || owner.paused !== paused || owner.recovery !== view.recovery
    || owner.recoveryStage !== view.recoveryStage)) {
    owner.stale = true;
  }
  state.runtimeView = view;
  state.paused = paused === true;
  paintRuntimeControls();
}

// 沿用既有入口。新版轮询遇到旧底座时可以关闭恢复，不依赖新增的模块导出。
refreshStatusImpl.syncRuntimeControls = syncRuntimeControls;

function runtimeCounts(reply) {
  return reply?.ok === true && [reply.pending, reply.deferred].every(n => Number.isSafeInteger(n) && n >= 0);
}

function runtimeWrite(path, body) {
  return api('/api/' + path, { method: 'POST', body: JSON.stringify(body) });
}

async function resumePause({ skipBacklog = false, action = skipBacklog ? 'resume-skip' : 'resume' } = {}) {
  if (state.runtimeAction) return;
  const owner = { ...state.runtimeView };
  const stopping = action === 'pause' || action === 'observe';
  const activate = action === 'activate-skip';
  const skip = activate || action === 'resume-skip';
  if (!stopping && (!owner.version || (!skip && action !== 'resume')
    || (skip && owner.recovery) || (activate ? owner.mode !== 'observe' : !owner.paused))) return;

  state.runtimeAction = owner;
  state.runtimeNotice = '';
  const owned = () => state.runtimeAction === owner;
  const version = owner.version;
  const request = { version, action };
  let receipt;
  let pending = 0;
  let deferred = 0;
  let sent = false;
  let confirmed = false;
  let failed = false;
  try {
    paintRuntimeControls();
    if (skip) {
      const preview = await runtimeWrite('runtime/preview', request);
      if (!owned()) return;
      if (owner.stale || !runtimeCounts(preview) || preview.action !== action
        || typeof preview.ticket !== 'string' || !preview.ticket.trim() || (!activate && preview.deferred !== 0)) {
        throw new Error('preview');
      }
      const question = activate
        ? `请确认旧实例已停用这些会话，或新实例使用不同 QQ 账号。启用时将跳过待处理 ${preview.pending} 条、延迟 ${preview.deferred} 条消息，标读后不再处理。确认启用？`
        : `恢复时将标读当前可处理的未读 ${preview.pending} 条，这些消息不会补处理。未到期、延迟或已领取的消息不在其中。确认恢复？`;
      if (!await askForConfirmation(question) || !owned()) return;
      request.ticket = preview.ticket;
      if (activate) Object.assign(request, { mode: 'active', confirmExclusive: true, skipBacklog: true });
      pending = preview.pending;
      deferred = preview.deferred;
    } else if (action === 'resume') {
      if (owner.recovery) {
        const effect = owner.mode === 'active'
          ? '当前为启用模式，恢复后可能发送回复并补处理尚未标读的消息。'
          : '当前为观察模式，恢复后仍为观察模式，不会启用回复。';
        if (!await askForConfirmation(`上次操作中断。${effect}本次不会额外标读积压。已核对消息处理情况，确认恢复？`) || !owned()) return;
      }
      request.paused = false;
    }
    if (!stopping && owner.stale) throw new Error('stale');
    sent = true;
    receipt = await (action === 'pause' ? runtimeWrite('pause', { paused: true })
      : action === 'observe' ? runtimeWrite('runtime', { mode: 'observe' })
        : runtimeWrite('runtime/commit', request));
    confirmed = runtimeCounts(receipt) && receipt.pending === pending && receipt.deferred === deferred
      && receipt.mode === (activate ? 'active' : action === 'observe' ? 'observe' : owner.mode)
      && receipt.paused === (action === 'pause' || ((activate || action === 'observe') && owner.paused));
  } catch {
    failed = true;
  } finally {
    if (owned() && (sent || failed)) {
      // 必须等提交后新发起的状态读取；不能把同一时刻尚未结束的轮询当回执。
      const fence = state.runtimeRead || 0;
      try { await refreshStatus(); } catch { /* 未核实则禁止继续恢复或跳过 */ }
      if (!owned()) return;
      const actual = state.runtimeView;
      if (!actual?.known || !(actual.read > fence)) {
        state.runtimeView = { ...actual, known: false, version: '', description: '当前状态未核实，请刷新核对。' };
        state.runtimeNotice = '操作结果待核实。';
      } else if (!confirmed || receipt.mode !== actual.mode || receipt.paused !== actual.paused) {
        state.runtimeNotice = !sent ? '确认已失效，未提交。'
          : stopping ? '未核实停用是否已保存，请核对。' : '操作结果未确认，请核对，未自动重试。';
      } else if (!stopping) {
        if (skip) state.runtimeNotice = activate
          ? `本次已标读待处理 ${receipt.pending} 条、延迟 ${receipt.deferred} 条。`
          : `本次已标读可处理的未读 ${receipt.pending} 条。`;
        if (state.tab === 'chats') Promise.resolve().then(() => loadChats({ quiet: true })).catch(() => {});
      }
    }
    if (owned()) {
      state.runtimeAction = null;
      paintRuntimeControls();
    }
  }
}

// 「更新部署」里的上次更新检查说明：口径是「已发布的 Release」，
// 让"连不上 GitHub / 没有新 Release / 当前部署领先"这些情况都能看见，而不是完全无声。
// 容器部署：更新是"换镜像"，控制台里的"立即更新"没有可执行的 systemd 服务。
function containerManaged() {
  return state.config?.runtime?.container === true;
}

function renderUpdateCheckNote(update = {}) {
  if (containerManaged()) {
    return '当前以 Docker 容器运行：应用由镜像管理。升级时先把 compose 里的 QQ_AGENT_IMAGE 改到目标版本，'
      + '再 docker compose pull && docker compose up -d（数据卷不动）。';
  }
  const short = (value) => (value ? String(value).slice(0, 12) : '-');
  const check = update.updateNotice && typeof update.updateNotice === 'object' ? update.updateNotice : null;
  if (!check || (!check.checkedAt && !check.error)) {
    return '更新检查尚未运行：打开控制台时会自动检查一次。';
  }
  const when = check.checkedAt ? `（${esc(fmtTime(check.checkedAt))}）` : '';
  if (check.available) {
    return `上次更新检查${when}：发现新版本${check.version ? ` ${esc(check.version)}` : ''}`
      + `（当前 ${esc(short(check.deployed))} → 最新 ${esc(String(check.revision || '-'))}`
      + `${Number(check.commitCount) > 0 ? `，${Number(check.commitCount)} 个新提交` : ''}）。`;
  }
  if (check.reason === 'unconfigured') {
    return '未配置自动更新仓库，无法检查新版本。';
  }
  if (check.reason === 'no-release') {
    return `上次更新检查${when}：仓库尚未发布新的 Release，不提示更新`
      + '（只有发布 Release 才算新版本，branch 上的日常提交不会提示）。';
  }
  if (check.reason === 'ahead-of-release') {
    // 新口径是「本地版本 >= Release 版本」，不再断言提交层面"已包含"（版本相等但提交
    // 分叉的部署也会落到这里；文案不能比实际保证更强）。
    return `上次更新检查${when}：本地版本${check.localVersion ? ` ${esc(check.localVersion)}` : ''}`
      + `不低于最新 Release${check.version ? ` ${esc(check.version)}` : ''}`
      + `（${esc(short(check.deployed))}），无需更新。`;
  }
  if (check.reason === 'unknown-deployed') {
    return `上次更新检查${when}：没有部署基线（deployed-revision 为空），无法判断当前版本`
      + `${check.version ? `；最新 Release 为 ${esc(check.version)}，可用「立即更新」安装该版本` : ''}。`;
  }
  if (check.reason === 'compare-failed') {
    const detail = String(check.error || '').trim().slice(0, 140);
    return `上次更新检查${when}：无法比较当前版本与该 Release${detail ? ` —— ${esc(detail)}` : ''}。`
      + '为避免装错版本，本次不提示也不更新；打开控制台会自动重试。';
  }
  if (check.reason === 'unreachable' || (!check.available && check.error)) {
    const detail = String(check.error || '').replace(/^Command failed:.*?:\s*/, '').trim().slice(0, 140);
    return `上次更新检查${when}：连不上 GitHub${detail ? ` —— ${esc(detail)}` : ''}。`
      + '打开控制台会自动重试；若持续失败请检查服务器出网，可用下方「测试 GitHub 连通性」定位。';
  }
  const latest = check.version ? `Release ${esc(check.version)} · ` : '';
  return `上次更新检查${when}：已是最新（${latest}当前 ${esc(short(check.deployed))}）。`;
}

async function refreshAutoUpdateStatus() {
  try {
    state.autoUpdateStatus = await api('/api/auto-update/status');
    if (state.tab === 'control') renderControlHub(state.integrationStatus || {});
  } catch {
    // A deployment restart can briefly interrupt polling; EventSource and the
    // next interval will reconnect without replacing the current status.
  }
}

async function pauseAutoUpdate() {
  if (!await askForConfirmation('暂停自动更新？手动更新仍可使用。')) return;
  const result = $('#auto-update-result');
  if (result) result.textContent = '正在暂停…';
  try {
    const response = await api('/api/auto-update/pause', {
      method: 'POST',
      body: JSON.stringify({ confirm: true })
    });
    state.autoUpdateStatus = response.status;
    renderControlHub(state.integrationStatus || {});
  } catch (error) {
    if (result) result.textContent = `暂停失败：${error.message}`;
  }
}

async function runManualUpdate() {
  const result = $('#auto-update-result');
  if (containerManaged()) {
    if (result) {
      result.textContent = '容器部署请先把 compose 里的 QQ_AGENT_IMAGE 改到目标版本，再执行 docker compose pull && docker compose up -d';
      result.className = 'control-result muted';
    }
    return;
  }
  if (!await askForConfirmation('立即检查 GitHub 最新代码并尝试部署？服务会在部署阶段短暂重启。')) {
    return;
  }
  if (result) result.textContent = '更新任务已提交…';
  try {
    const response = await api('/api/auto-update/run', {
      method: 'POST',
      body: JSON.stringify({ confirm: true })
    });
    state.autoUpdateStatus = response.status;
    renderControlHub(state.integrationStatus || {});
  } catch (error) {
    if (result) {
      result.textContent = `启动失败：${error.message}`;
      result.className = 'control-result error';
    }
  }
}

async function runUpdateFromNotice() {
  const result = $('#update-notice-result');
  const runBtn = $('#update-notice-run');
  if (containerManaged()) {
    if (result) {
      result.textContent = '容器部署请先把 compose 里的 QQ_AGENT_IMAGE 改到目标版本，再执行 docker compose pull && docker compose up -d';
      result.className = 'control-result muted';
    }
    return;
  }
  if (runBtn) runBtn.disabled = true;
  if (result) { result.textContent = '正在提交更新任务…'; result.className = 'control-result muted'; }
  try {
    const response = await api('/api/auto-update/run', {
      method: 'POST',
      // 带上当前提示的版本：写进状态里，"别再弹同一个版本"才能立刻生效
      body: JSON.stringify({ confirm: true, version: state.updateNoticeVersion || '' })
    });
    state.autoUpdateStatus = response.status;
    // 提交成功就关掉提示框，切到「控制 → 更新部署」：进度（阶段 + 已耗时）显示在那一块，
    // 由状态派生、整页重绘也不会丢。以前这里留着框只把按钮点灰，用户看不到任何进展
    // （2026-09-22 反馈）。
    closeDialog($('#update-notice'));
    switchTab('control');
  } catch (error) {
    // 提交失败：框留着，错误直接显示在框里
    if (runBtn) runBtn.disabled = false;
    if (result) { result.textContent = `启动失败：${error.message}`; result.className = 'control-result error'; }
  }
}

async function ignoreUpdateVersion() {
  const version = String(state.updateNoticeVersion || '');
  if (!version) return;
  try {
    await api('/api/auto-update/ignore', { method: 'POST', body: JSON.stringify({ version }) });
  } catch { /* 忽略失败就当作稍后处理，下次打开仍会提示 */ }
  closeDialog($('#update-notice'));
}

// ── 状态栏 ──
// 底座：status-refresh.js 用 QARegistry.override 接管，改动点在它那边。
async function refreshStatusImpl() {
  const read = state.runtimeRead = (state.runtimeRead || 0) + 1;
  try {
    const s = await api('/api/status', { cache: 'no-store' });
    if (read !== state.runtimeRead) return;
    state.status = s;
    syncRuntimeControls(s, read);
    const dot = $('#onebot-dot');
    const label = $('#onebot-label');
    dot.className = 'dot ' + (s.onebot.connected ? 'dot-on' : (s.onebot.everConnected ? 'dot-wait' : 'dot-off'));
    // 状态条本身截断显示（顶栏高度锁死），失败原因放 title，鼠标悬停就能看到
    const obIssue = onebotIssueText(s.onebot);
    dot.title = obIssue ? `OneBot：${obIssue}` : 'OneBot 连接状态';
    label.title = obIssue;
    label.textContent = s.onebot.connected
      ? `OneBot 已连接${s.onebot.self ? `（${s.onebot.self.nickname}）` : ''}`
      : 'OneBot 未连接';
    setStatusLabel('#model-label', `模型：${s.orchestrator.model || '未设置'}`);
    const u = s.usage;
    // 成本：查得到价就显示；查不到（未定价，转站/新模型常见）就不显示金额，
    // 只提示"含未定价调用"，避免让 ¥0 被读成"免费"。
    const c = s.cost;
    const shown = Math.max(Number(c?.ledgerCost) || 0, Number(c?.cost) || 0);
    const costTxt = shown > 0 ? ` · ¥${shown.toFixed(3)}` : '';
    // 按账户口径换个说法：倍率=你的渠道价、按月付=包月（不按 token 算）
    const modeTxt = c?.costMode === 'subscription'
      ? (Number(c.costMonthlyFee) > 0 ? ` · 包月 ¥${Number(c.costMonthlyFee)}/月` : ' · 按月付')
      : (c?.costMode === 'multiplier' ? `（官方价 ×${mulOf(c.costMultiplier)}）` : '');
    const unpricedTxt = c && c.unpriced ? ' · 含未定价调用' : '';
    const rate = s.cacheHitRate;
    const rateTxt = rate > 0 ? ` · 缓存 ${Math.round(rate * 100)}%` : '';
    setStatusLabel('#usage-label', `今日：${u.runs} 次运行 · ${fmtTokens(u.totalTokens)}${rateTxt}${costTxt}${modeTxt}${unpricedTxt}`);
    setStatusLabel('#search-count-label', `搜索：${s.webSearchCount ?? u.webSearchCount ?? 0} 次`);
    if (s.timeControl?.enabled) {
      setStatusLabel('#model-label', $('#model-label').textContent + (s.timeControl.active ? ' · 活跃时段' : ' · 非活跃时段'));
    }
    if (state.tab === 'settings' && state.settingsSection === 'time-control') loadTimeControlStatus();
    if (state.tab === 'settings' && state.settingsSection === 'onebot') updateOnebotStatusLine();
    if (state.tab === 'settings' && state.settingsSection === 'moments') loadDailyMomentsStatus();
    if (state.tab === 'settings' && state.settingsSection === 'qzone-interactions') {
      loadQzoneInteractionStatus();
    }
    if (state.tab === 'settings' && state.settingsSection === 'experiments') {
      loadExperimentalFeatureStatuses();
    }
    if (state.tab === 'identity') loadIdentityFeaturePage();
    if (state.tab === 'friends') loadFriendFeaturePage();
    if (state.tab === 'incidents') loadIncidentFeaturePage();
  } catch {
    if (state.runtimeView?.read !== read && read === state.runtimeRead) {
      syncRuntimeControls(null, read);
    }
  }
}

function timeControlTargetOptions() {
  const c = state.timeControlConfig || state.config || {};
  const keys = [...new Set([
    ...(state.chats || []).map((chat) => chat.key),
    ...(state.timeControlStatus?.chats || []).map((chat) => chat.chatKey),
    ...(c.allow?.groups || []).map((id) => `group:${id}`),
    ...(c.allow?.private || []).map((id) => `private:${id}`),
    ...Object.keys(state.timeControlDraft?.overrides || {})
  ])].filter((key) => /^(group|private):\d+$/.test(key)).sort();
  if (state.timeControlTarget && !keys.includes(state.timeControlTarget)) keys.push(state.timeControlTarget);
  return [['', '全局默认（含每日动态）'], ...keys.map((key) => [key, formatChatTitle(key, chatNameOf(key))])]
    .map(([key, label]) => `<option value="${esc(key)}" ${state.timeControlTarget === key ? 'selected' : ''}>${esc(label)}</option>`)
    .join('');
}

function updateTimeControlLiveState() {
  const status = state.timeControlStatus;
  const current = state.timeControlTarget
    ? status?.chats?.find((chat) => chat.chatKey === state.timeControlTarget) : status?.global;
  const label = $('#tc-live-state');
  if (label) label.textContent = !current?.enabled ? '时间控制未启用' : current.active ? '当前活跃' : '当前仅记录';
  const next = $('#tc-next-change');
  if (next) next.textContent = current?.enabled && current.nextChangeAt
    ? `下次切换：${new Date(current.nextChangeAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`
    : '';
}

async function loadTimeControlStatus() {
  if (!$('#tc-target')) return;
  try {
    state.timeControlStatus = await api('/api/time-control/status');
    const target = $('#tc-target');
    if (!target) return;
    target.innerHTML = timeControlTargetOptions();
    updateTimeControlLiveState();
  } catch (error) {
    if ($('#tc-live-state')) $('#tc-live-state').textContent = error.message;
  }
}


export {
  ignoreUpdateVersion, lifecycleAggregate, loadTimeControlStatus, pauseAutoUpdate, refreshAutoUpdateStatus,
  refreshStatusImpl, renderLifecycleOverviewImpl, renderUpdateCheckNote, resumePause, runManualUpdate,
  runUpdateFromNotice, timeControlTargetOptions, updateTimeControlLiveState
};