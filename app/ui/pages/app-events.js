import { $ } from '../core/dom.js';

function queueStatusRefresh({ state, refreshStatus }) {
  if (state.statusRefreshTimer) return;
  state.statusRefreshTimer = setTimeout(() => {
    state.statusRefreshTimer = null;
    refreshStatus({ light: true });
  }, 1500);
}

// ── SSE ──
function subscribeConsoleEvents({
  state, pendingSessionDetail, applySessionUpdate,
  scheduleChatsRefresh, loadChatMessages, loadChats, loadOverview, loadAssetObservatory,
  loadExperimentalFeatureStatuses, loadSlangFeaturePage, renderAssetObservatory, loadMemoryView, renderMemoryList,
  loadLivingMemoryPage, loadSessionDetail, loadSessions, refreshStatus, loadFriendFeaturePage,
  renderControlHub, loadControlHub, scheduleStatusRefresh, loadIdentityFeaturePage, loadIncidentFeaturePage
}) {
  const es = new EventSource('/api/events');
  es.addEventListener('session-start', () => {
    // 新运行只刷新列表。用户已经在阅读某个 Session 时绝不抢占右侧详情；
    // currentSessionId 为空的首屏场景由 loadSessions 自行选择活动会话。
    if (state.tab === 'sessions') loadSessions({ quiet: true, refresh: true });
    refreshStatus({ light: true });
  });
  es.addEventListener('session-update', applySessionUpdate);
  es.addEventListener('session-end', (ev) => {
    let data = {};
    try { data = JSON.parse(ev.data); } catch { /* 数据坏了也照常刷列表 */ }
    if (state.tab === 'sessions') loadSessions({ quiet: true, refresh: true });
    if (state.tab === 'chats') loadChats({ quiet: true });
    refreshStatus({ light: true });
    // ⚠️ 会话刚结束必须主动重拉一次详情：轮询只刷 running/waiting 的会话，
    //    最终态（sent / finishReason / error）之后再也不来 —— 不重拉的话，
    //    "已发送到 QQ"徽标和收尾状态只能等用户手动刷新才出现。
    const id = data.sessionId;
    if (id && id === state.currentSessionId) {
      pendingSessionDetail.delete(id);   // 丢弃残留的过期 patch，防止把刚拉的最终态回闪成旧值
      state.sessionDetailStale = true;
      if (state.tab === 'sessions') loadSessionDetail(id, { quiet: true });
    }
  });
  es.addEventListener('chat-update', () => {
    if (state.tab === 'chats') scheduleChatsRefresh();
    scheduleStatusRefresh();
  });
  // 撤回改的是旧行，增量接口只拉 after=lastId；这里强制重拉当前会话，旧行才会变“已撤回”。
  es.addEventListener('message-recalled', (ev) => {
    let data = {};
    try { data = JSON.parse(ev.data); } catch { data = {}; }
    if (state.tab === 'chats' && data.chatKey && data.chatKey === state.currentChatKey) {
      loadChatMessages(data.chatKey);
    }
    if (state.tab === 'chats') scheduleChatsRefresh();
  });
  es.addEventListener('memory-update', (ev) => {
    let data = {};
    try { data = JSON.parse(ev.data); } catch { data = { phase: 'refresh' }; }
    const phase = data.phase || '';
    const chatKey = data.chatKey || '';

    // 状态一律记进 state（不依赖当前 DOM），这样切走页签再切回也能恢复显示。
    // 原先只操作 DOM 且 tab 不对就 return，导致切回来完全看不出整理是否还在跑。
    if (phase === 'consolidate-start') {
      if (chatKey) state.consolidating[chatKey] = { startedAt: Date.now() };
    } else if (phase === 'consolidate-done') {
      if (chatKey) delete state.consolidating[chatKey];
      if (chatKey) state.consolidateResult[chatKey] = { note: data.note || '整理完成', at: Date.now() };
    } else if (phase === 'consolidate-error') {
      if (chatKey) delete state.consolidating[chatKey];
      if (chatKey) {
        state.consolidateResult[chatKey] = { note: `整理失败：${data.error || '未知错误'}`, at: Date.now(), failed: true };
      }
    }

    // 只有停在记忆页时才操作 DOM / 刷新列表
    if (state.tab !== 'memory') return;

    if (phase === 'consolidate-start') {
      const btn = $('#mem-consolidate-btn');
      const status = $('#mem-consolidate-status');
      if (btn) btn.disabled = true;
      if (status) status.textContent = '整理中…';
      renderMemoryList();
    } else if (phase === 'consolidate-done') {
      const btn = $('#mem-consolidate-btn');
      const status = $('#mem-consolidate-status');
      if (btn) btn.disabled = false;
      if (status) status.textContent = data.note || '整理完成';
      loadMemoryView();
    } else if (phase === 'consolidate-error') {
      const btn = $('#mem-consolidate-btn');
      const status = $('#mem-consolidate-status');
      if (btn) btn.disabled = false;
      if (status) status.textContent = `整理失败：${data.error || '未知错误'}`;
      renderMemoryList();
    } else {
      // 用户正在详情里编辑（交接/备注输入框有焦点）时不要整块重绘：SSE 由模型写回触发，
      // loadMemoryDetail 会先写"加载中"再重建，把未保存的输入冲掉。只刷左侧列表。
      const detail = $('#memory-detail');
      const active = document.activeElement;
      const editing = Boolean(detail && active && detail.contains(active)
        && (/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName || '') || active.isContentEditable));
      if (editing) renderMemoryList();
      else loadMemoryView();
    }
  });
  es.addEventListener('living-memory-update', (event) => {
    if (state.tab !== 'living-memory') return;
    // 每条消息都会产生 recall 事件；把它也当成整页刷新会让页面在聊天时不停重绘、丢焦点。
    let phase = '';
    try { phase = JSON.parse(event.data)?.phase || ''; } catch { /* 忽略坏帧 */ }
    if (phase === 'recall' || phase === 'recall-error') return;
    // 设置页/新建抽屉里可能有未保存输入：后台提炼完成不能把整页重绘掉。
    const lmState = state.livingMemory;
    if (lmState && (lmState.tab === 'settings' || lmState.createOpen)) return;
    loadLivingMemoryPage({ force: true });
  });
  es.addEventListener('onebot-status', () => {
    refreshStatus();
    // 扫码登录后首启清单/控制页的 QQ 状态要立刻跟着变，不要等下一次 15s 轮询。
    if (state.tab === 'overview') loadOverview();
    if (state.tab === 'control') renderControlHub(state.integrationStatus || {});
  });
  es.addEventListener('asset-update', (event) => {
    if (state.tab !== 'assets') return;
    // 本地资产写入（编辑/新增/收录保存）在途：回声一律跳过 —— 保存流程自己会用
    // finishAssetMutation 重拉收尾，不挡的话会再触发一次"清空+重拉"
    // （双重重渲染 + 滚动被顶回顶部，2026-10-02 复审）。
    if (state.assetWriteInFlight) return;
    // delete 事件就地摘除（2026-10-02）：deleteAsset 已经在本地把条目和卡片摘掉了，
    // 这里若再走"清空 + 重拉"，整格缩略图会重闪一遍、滚动位置丢失 —— 用户看到的
    // 就是"删一张图整页刷新"。就地过滤是幂等的：自己的删除过滤后一无所获（不重渲染、
    // 不重复减计数），别人的删除才真的摘掉一条并重渲染。
    let payload = {};
    try { payload = JSON.parse(event.data || '{}'); } catch { /* 兼容空载荷 */ }
    // 在途守卫：服务端先广播 SSE、后回 DELETE 响应，自己的删除事件会比本地摘除先到。
    // 这条必须跳过，交给 deleteAsset 的本地流程收尾 —— 否则会提前整格重渲染（缩略图全部
    // 重闪、看起来像整页刷新）并把概览计数减两次（2026-10-02 用户实测「等好久才消失」）。
    if (payload.action === 'delete' && state.assetDeleteInFlight
      && state.assetDeleteInFlight.kind === payload.kind
      && state.assetDeleteInFlight.id === String(payload.id ?? '')) return;
    if (payload.action === 'delete' && (payload.kind === 'stickers' || payload.kind === 'slang')) {
      let removed = false;
      if (state.assetDetail && Array.isArray(state.assetDetail.entries)) {
        const key = String(payload.id ?? '');
        const before = state.assetDetail.entries.length;
        state.assetDetail = {
          ...state.assetDetail,
          entries: state.assetDetail.entries.filter((item) => String(item.id ?? '') !== key),
        };
        removed = state.assetDetail.entries.length !== before;
      }
      if (removed) {
        // 概览计数就地减一：汇总卡渲染的是 stickers.total / slang.total，不跟着减的话
        // 列表少一条而卡片还挂着旧数字（2026-10-02 复审：原先只减 stickers）。
        const bucket = state.assetOverview?.[payload.kind];
        if (bucket && typeof bucket.total === 'number') {
          bucket.total = Math.max(0, bucket.total - 1);
        }
        renderAssetObservatory();
      }
      return;
    }
    state.assetOverview = null;
    state.assetDetail = null;
    loadAssetObservatory();
  });
  es.addEventListener('identity-pilot-update', () => {
    // 本地身份/记忆的保存或删除在途：这条多半是自己请求的回声（服务端 /api/assets/identities
    // 写库、/api/assets/memory 经 refreshIdentityAfterAssetMutation 都会广播该事件）——
    // 跳过重拉，交给保存流程的 finishAssetMutation / 删除收尾自己刷新；不挡的话同一份数据
    // 拉两遍、页面闪两下（2026-10-02 复审 P1：资产页保存修好后，身份/记忆两处仍被这条回声穿透）。
    if (state.assetWriteInFlight || state.assetDeleteInFlight) return;
    if (state.tab === 'settings' && state.settingsSection === 'experiments') {
      loadExperimentalFeatureStatuses();
    }
    if (state.tab === 'identity') loadIdentityFeaturePage();
    if (state.tab === 'friends') loadFriendFeaturePage();
  });
  es.addEventListener('slang-pilot-update', () => {
    if (state.tab === 'assets' && state.assetKind === 'slang-research') {
      state.assetOverview = null;
      state.assetDetail = null;
      loadAssetObservatory();
    }
    if (state.tab === 'settings' && state.settingsSection === 'experiments') {
      loadExperimentalFeatureStatuses();
    }
    if (state.tab === 'slang') loadSlangFeaturePage();
  });
  es.addEventListener('incident-pilot-update', () => {
    if (state.tab === 'settings' && state.settingsSection === 'experiments') {
      loadExperimentalFeatureStatuses();
    }
    if (state.tab === 'incidents') loadIncidentFeaturePage();
    if (state.tab === 'chats') loadChats({ quiet: true });
  });
  es.addEventListener('auto-update', () => {
    if (state.tab === 'control') loadControlHub({ force: true });
  });
  es.addEventListener('status', () => refreshStatus({ light: true }));
  es.addEventListener('feedback', (ev) => {
    // 与上面几个事件同一道守卫：载荷坏了不能把监听器抛出去（其它事件都有 try/catch，
    // 这里原来是裸的 —— 2026-10-01 审查）
    let d = null;
    try { d = JSON.parse(ev.data); } catch { return; }
    if (d?.level === 'error') console.warn('[agent 反馈]', d.message);
  });
  es.onerror = () => { /* EventSource 自动重连 */ };
}

export { queueStatusRefresh, subscribeConsoleEvents };
