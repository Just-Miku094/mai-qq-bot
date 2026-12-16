'use strict';

// Console v7「星涡总控」：
//   ① 双周期（5h 瞬时 × 7d 周视界）星际算力舱（总览页 & 用量页实时共鸣 + 7 日燃耗迷你柱图 + 一键刷新）；
//   ② 顶栏/用量页 ACP 订阅原生化（自动折叠老旧按量 API 渠道探测与价目表，保留完整 DOM 契约）；
//   ③ 4 合 1 记忆中枢统一顶栏（人物画像 / 长期语义卡 / 会话记忆 / 人物印象）与侧栏低频模块智能收纳；
//   ④ 设置页 26 项「核心常用 / 全部」一键精简滤镜（搜索或点开自动展开）。
import { switchTab } from './app.js';
import { quotaResetLabel, quotaSyncInfo, refreshProQuota } from './core/pro-quota.js';
import { QARegistry } from './core/registry.js';
import { $, esc } from './core/dom.js';
import { setHtmlIfChanged } from './core/dom-util.js';
import { iconSvg } from './core/icons.js';
import { positionNavPill } from './core/nav-pill.js';
import { state } from './core/state.js';

(function proCockpitV7() {
  const NAV_FOLD_KEY = 'qqa-pc7-nav-open';
  const SETTINGS_ALL_KEY = 'qqa-pc7-settings-all';

  const SECONDARY_TABS = new Set([
    'control', 'memory', 'living-memory', 'identity', 'friends', 'assets', 'skills'
  ]);
  const CORE_SETTINGS_SECTIONS = new Set([
    'persona', 'chat', 'allow', 'memory', 'api',
    'moments', 'qzone-interactions', 'life-feed',
    'experiments', 'onebot', 'appearance'
  ]);
  const MEMORY_HUB_TABS = [
    { tab: 'people-memory', label: '人物画像' },
    { tab: 'living-memory', label: '长期语义卡' },
    { tab: 'memory', label: '会话记忆' },
    { tab: 'identity', label: '人物印象' }
  ];

  let syncTimer = null;
  let quotaView = '';
  let hadQuota = false;
  let navExpanded = readStorage(NAV_FOLD_KEY, '0') === '1';
  let settingsShowAll = readStorage(SETTINGS_ALL_KEY, '0') === '1';

  function readStorage(key, fallback = '') {
    try {
      return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) || fallback) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeStorage(key, val) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(val));
    } catch { /* noop */ }
  }

  function clampPct(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(100, n));
  }

  function fmtPct(v) {
    const n = Number(v);
    return Number.isFinite(n) ? `${clampPct(n).toFixed(1)}%` : '—';
  }

  function proTurboData() {
    return state.status?.proTurbo || null;
  }

  function buildSparklineHtml(series) {
    const list = Array.isArray(series) ? series.slice(-7) : [];
    if (!list.length) return '';
    const maxVal = Math.max(10, ...list.map((d) => (Number(d.geminiBurnPct) || 0) + (Number(d.claudeBurnPct) || 0)));
    return `<div class="pc7-spark" title="近 7 天 5h 满罐燃耗趋势（蓝=Gemini / 紫=Claude）">${list.map((d) => {
      const g = Math.max(0, Number(d.geminiBurnPct) || 0);
      const c = Math.max(0, Number(d.claudeBurnPct) || 0);
      const tot = g + c;
      const gH = Math.round((g / maxVal) * 100);
      const cH = Math.round((c / maxVal) * 100);
      const dayLabel = String(d.day || '').slice(5);
      return `<div class="pc7-spark-col" title="${esc(d.day || '')}：Gemini ${g.toFixed(1)}% · Claude ${c.toFixed(1)}%">
        <div class="pc7-spark-stack">
          ${c > 0 ? `<span class="pc7-spark-c" data-meter-height="${Math.max(8, cH)}"></span>` : ''}
          ${g > 0 ? `<span class="pc7-spark-g" data-meter-height="${Math.max(8, gH)}"></span>` : ''}
          ${tot === 0 ? '<span class="pc7-spark-idle"></span>' : ''}
        </div>
        <span class="pc7-spark-day">${esc(dayLabel)}</span>
      </div>`;
    }).join('')}</div>`;
  }

  function buildCockpitDeckHtml(pt, { variant = 'overview' } = {}) {
    const q = pt?.quota || null;
    const sync = quotaSyncInfo(q);
    const wk = q?.weekly || null;
    const wp = pt?.warmPool || {};
    const router = pt?.router || {};
    const voice = pt?.voice || {};
    const cacheRate = Number.isFinite(Number(state.status?.cacheHitRate))
      ? `${(Number(state.status.cacheHitRate) * 100).toFixed(1)}%`
      : '—';

    const g5 = q?.gemini || null;
    const c5 = q?.claude || null;
    const gW = wk?.gemini || null;
    const cW = wk?.claude || null;
    const tierName = q?.tierName || 'Google AI Pro';
    const paceText = q?.pace?.label ? `${q.pace.label} · ${Number(q.pace.quotaMult) || 1}×` : '等待数据';
    const voiceRate = Number(voice.maxPerHour) > 0 ? ` · ${Number(voice.maxPerHour)} 次/时` : '';
    const voiceName = voice.provider === 'fish' ? 'Fish Audio' : voice.provider || '语音';
    const liveVoice = voice.enabled === false ? '未启用' : (voice.model || '未设置') + voiceRate;

    const g5Pct = g5 && g5.remainingPct != null ? clampPct(g5.remainingPct) : null;
    const c5Pct = c5 && c5.remainingPct != null ? clampPct(c5.remainingPct) : null;
    const gWOfficial = gW?.source === 'google_official' && gW.remainingPct != null;
    const gWPct = gWOfficial ? clampPct(gW.remainingPct) : null;
    const cWPct = cW && cW.remainingPct != null ? clampPct(cW.remainingPct) : null;
    const gWeekElapsed = gWOfficial && gW.weekElapsedPct != null && Number.isFinite(Number(gW.weekElapsedPct)) ? clampPct(gW.weekElapsedPct) : null;
    const weekElapsed = cW?.weekElapsedPct != null && Number.isFinite(Number(cW.weekElapsedPct)) ? clampPct(cW.weekElapsedPct) : null;

    // 总览只放重置时间和摘要，详细的周进度放在用量页；无数据时不推测重置时间。
    const gaugeNote = (bucket, note) => `<div class="pc7-gauge-foot"><span>${esc(quotaResetLabel(bucket))}</span><span>${esc(note)}</span></div>`;
    const weekNote = (bucket, elapsed) => {
      const pace = bucket?.paceLabel || '本周剩余额度';
      const parts = [pace];
      if (variant === 'usage' && elapsed != null) parts.push(`本周已过 ${fmtPct(elapsed)}`);
      if (variant === 'usage' && bucket?.usedPct != null) parts.push(`已用 ${fmtPct(bucket.usedPct)}`);
      return gaugeNote(bucket, parts.join(' · '));
    };
    const gWSub = gW && !gWOfficial
      ? `<div class="pc7-gauge-foot">近 7 天用量估算 ${fmtPct(gW.burned7dPct)}，暂无官方周额度</div>`
      : weekNote(gW, gWeekElapsed);

    const bankedBadge = Number(wk?.bankedResetsCount) > 0
      ? `<span class="pc7-pill is-ok">库存重置券 ×${Number(wk.bankedResetsCount)}</span>`
      : '';

    return `
      <div class="pc7-deck-head">
        <div class="pc7-deck-title">
          <span class="pc7-deck-ico">${iconSvg('sparkles', { size: 15 })}</span>
          <div>
            <h3>剩余额度 <span>${esc(tierName)}</span></h3>
            <div class="pc7-deck-sub">
              <span class="pc7-sync${sync.warning ? ' is-warning' : ''}" role="status" aria-atomic="true">${esc(sync.text)}</span><span class="pc7-metrics">${sync.warning || sync.busy || !q?.available ? '' : ` · ${esc(paceText)} · 缓存命中 ${esc(cacheRate)} · ACP 命中 ${Number(wp.warmHits) || 0} 次`}</span>
            </div>
          </div>
        </div>
        <div class="pc7-deck-actions">
          ${bankedBadge}
          <button type="button" class="btn btn-small pc7-refresh-btn" data-pc7-refresh="1"${sync.busy ? ' aria-disabled="true" aria-busy="true"' : ''}>
            ${iconSvg('refresh', { size: 13 })}<span>${sync.busy ? '同步中…' : '刷新额度'}</span>
          </button>
          ${variant === 'overview' ? '<button type="button" class="btn btn-small btn-quiet" data-pc7-jump="usage">用量明细 →</button>' : ''}
        </div>
      </div>

      <div class="pc7-gauge-grid">
        <div class="pc7-gauge-card is-gemini">
          <div class="pc7-gauge-top">
            <span class="pc7-gauge-name">Gemini 4 <small>5 小时</small></span>
            <strong class="pc7-gauge-val">${g5Pct !== null ? fmtPct(g5Pct) : '—'}</strong>
          </div>
          <div class="pc7-bar"><div class="pc7-bar-fill is-gemini" data-meter-pct="${g5Pct ?? 0}"></div></div>
          ${gaugeNote(g5, `对话 ${Number(router.chatHydrogen) || 0} · 空间 ${Number(router.qzoneCarbon) || 0}`)}
        </div>

        <div class="pc7-gauge-card is-gemini-week">
          <div class="pc7-gauge-top">
            <span class="pc7-gauge-name">Gemini 4 <small title="${gWOfficial ? esc(gW.bucketId || 'gemini-weekly') : ''}">${gWOfficial ? '本周' : '近 7 天估算'}</small></span>
            <strong class="pc7-gauge-val">${gWPct !== null ? fmtPct(gWPct) : (gW ? `${Number(gW.burned7dTanks || 0).toFixed(2)}罐` : '—')}</strong>
          </div>
          ${gWPct !== null ? `<div class="pc7-bar">
            <div class="pc7-bar-fill is-cyan" data-meter-pct="${gWPct}"></div>
            <span class="pc7-bar-shield pc7-bar-reserve" title="22% 周余量护盾线"></span>
            ${gWeekElapsed !== null ? `<span class="pc7-bar-time" data-meter-offset="${Math.max(2, Math.min(98, 100 - gWeekElapsed))}" title="本周剩余时间线（已过 ${gWeekElapsed}%）"></span>` : ''}
          </div>` : ''}
          ${gWSub}
        </div>

        <div class="pc7-gauge-card is-claude">
          <div class="pc7-gauge-top">
            <span class="pc7-gauge-name">Claude 5.5 <small>5 小时</small></span>
            <strong class="pc7-gauge-val">${c5Pct !== null ? fmtPct(c5Pct) : '—'}</strong>
          </div>
          <div class="pc7-bar"><div class="pc7-bar-fill is-claude" data-meter-pct="${c5Pct ?? 0}"></div></div>
          ${gaugeNote(c5, `后台调用 ${Number(router.judgeClaudeTank) || 0} 次${Number(router.failoverClaude) ? ` · 切换 ${Number(router.failoverClaude)}` : ''}`)}
        </div>

        <div class="pc7-gauge-card is-claude-week">
          <div class="pc7-gauge-top">
            <span class="pc7-gauge-name">Claude &amp; GPT <small title="3p-weekly">本周</small></span>
            <strong class="pc7-gauge-val">${cWPct !== null ? fmtPct(cWPct) : '—'}</strong>
          </div>
          <div class="pc7-bar">
            <div class="pc7-bar-fill is-violet" data-meter-pct="${cWPct ?? 0}"></div>
            <span class="pc7-bar-shield pc7-bar-reserve" title="22% 主对话应急护盾保留线"></span>
            ${weekElapsed !== null ? `<span class="pc7-bar-time" data-meter-offset="${Math.max(2, Math.min(98, 100 - weekElapsed))}" title="本周剩余时间线（已过 ${weekElapsed}%）"></span>` : ''}
          </div>
          ${weekNote(cW, weekElapsed)}
        </div>
      </div>

      <div class="pc7-deck-bottom">
        ${buildSparklineHtml(wk?.dailySeries)}
        <div class="pc7-synergy-pills">
          <button type="button" class="pc7-pill-btn" data-open-settings="api">
            ${iconSvg('zap', { size: 14 })}<span>ACP</span><b>${wp.activeSlot ? '就绪' : '休眠'}</b>
          </button>
          <button type="button" class="pc7-pill-btn" data-open-settings="asr" data-settings-anchor="settings-tts">
            ${iconSvg('signal', { size: 14 })}<span>${esc(voiceName)}</span><b>${esc(liveVoice)}</b>
          </button>
          <button type="button" class="pc7-pill-btn" data-pc7-jump="social">
            ${iconSvg('sparkles', { size: 14 })}<span>社交星图</span>
          </button>
        </div>
      </div>`;
  }

  function deckSignatureOf(pt) {
    const q = pt?.quota || {};
    return JSON.stringify([
      pt?.isAcp,
      q.fetchedAt,
      q.gemini?.remainingPct,
      q.gemini?.minutesToReset,
      q.claude?.remainingPct,
      q.claude?.minutesToReset,
      q.weekly?.gemini?.source,
      q.weekly?.gemini?.remainingPct,
      q.weekly?.gemini?.burned7dPct,
      q.weekly?.claude?.remainingPct,
      q.stale, q.gemini?.resetCountdown, q.claude?.resetCountdown,
      pt?.warmPool?.warmHits,
      pt?.warmPool?.activeSlot,
      pt?.router?.chatHydrogen,
      pt?.router?.judgeClaudeTank, pt?.router?.qzoneCarbon, pt?.router?.failoverClaude,
      pt?.voice, q.available, q.tierName, q.pace?.label, q.pace?.quotaMult,
      q.weekly?.bankedResetsCount, q.weekly?.claude?.resetCountdown, q.weekly?.gemini?.resetCountdown,
      state.status?.cacheHitRate,
      q.lastError, q.reason, q.attemptedAt, Boolean(state.quotaRefresh.pending), state.quotaRefresh.error
    ]);
  }

  function updateDeck(deck, pt, sig, variant) {
    if (deck.dataset.pc7Sig === sig) return;
    const html = buildCockpitDeckHtml(pt, { variant });
    if (!deck.dataset.pc7Sig) {
      deck.innerHTML = html;
    } else {
      // 轮询时原位更新标题、提示和按钮。保留按下中的按钮、键盘焦点及读屏播报节点。
      const tpl = document.createElement('template');
      tpl.innerHTML = html;
      for (const selector of ['h3 span', '.pc7-sync', '.pc7-metrics', '.pc7-refresh-btn span']) {
        const current = deck.querySelector(selector);
        const next = tpl.content.querySelector(selector);
        if (current.textContent !== next.textContent) current.textContent = next.textContent;
        current.className = next.className;
      }
      const button = deck.querySelector('[data-pc7-refresh]');
      for (const attr of ['aria-disabled', 'aria-busy']) {
        if (state.quotaRefresh.pending) button.setAttribute(attr, 'true');
        else button.removeAttribute(attr);
      }
      const badge = '.pc7-deck-actions .pc7-pill';
      deck.querySelector(badge)?.remove();
      const nextBadge = tpl.content.querySelector(badge);
      if (nextBadge) button.before(nextBadge);
      for (const selector of ['.pc7-gauge-grid', '.pc7-deck-bottom']) {
        const old = deck.querySelector(selector);
        const next = tpl.content.querySelector(selector);
        if (!old.isEqualNode(next)) old.replaceWith(next);
      }
    }
    deck.dataset.pc7Sig = sig;
  }

  function syncQuotaOnEntry() {
    const pt = proTurboData();
    const tab = state.tab;
    const visible = !document.hidden && pt?.isAcp && (tab === 'overview' || tab === 'usage');
    const view = visible ? tab : '';
    const lostCache = hadQuota && !pt?.quota;
    hadQuota = Boolean(pt?.quota);
    if (view === quotaView && !lostCache) return;
    quotaView = view;
    const q = pt?.quota;
    if (!view || (q?.available && !q.stale)) return;
    // 首次进入、切回额度页或重新显示窗口时按需加载。普通轮询和 DOM 重绘不发起查询。
    void refreshProQuota({ ifNeeded: true });
  }

  function bindDeckEvents(el) {
    if (el.dataset.pc7Bound) return;
    el.dataset.pc7Bound = '1';
    el.addEventListener('click', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;
      if (target.closest('[data-pc7-refresh]')) {
        void refreshProQuota();
        return;
      }
      const jump = target.closest('[data-pc7-jump]');
      if (jump) {
        const tab = jump.dataset.pc7Jump || '';
        if (tab) switchTab(tab);
      }
    });
  }

  function foldLegacyPricingPanels(usageBox) {
    if (!usageBox || usageBox.querySelector('.pc7-legacy-fold')) return;
    const legacyRoots = [];
    const seen = new Set();
    for (const sel of ['#channel-feeds', '#probe-btn', '#pricing-section', '#model-prices-table']) {
      const node = usageBox.querySelector(sel);
      if (!node) continue;
      const panel = node.closest('section.panel, .usage-section, .card') || node.parentElement;
      if (panel && panel !== usageBox && !seen.has(panel) && !panel.querySelector('[data-field="cost"], [data-field="runs"], [data-field="search"]')) {
        seen.add(panel);
        legacyRoots.push(panel);
      }
    }
    if (!legacyRoots.length) return;
    const details = document.createElement('details');
    details.className = 'pc7-legacy-fold';
    const summary = document.createElement('summary');
    summary.textContent = '传统按量 API 价目表与渠道探测（当前为 Google AI Pro 订阅直连，默认收纳）';
    details.appendChild(summary);
    const first = legacyRoots[0];
    first.parentElement?.insertBefore(details, first);
    for (const panel of legacyRoots) details.appendChild(panel);
  }

  function syncDecks() {
    const pt = proTurboData();
    if (!pt || (!pt.isAcp && !pt.quota?.available)) {
      $('#pc7-overview-deck')?.remove();
      $('#pc7-usage-deck')?.remove();
      return;
    }
    const sig = deckSignatureOf(pt);
    const chip = $('#overview-quota .chip');
    const sync = quotaSyncInfo(pt.quota);
    if (chip) {
      const label = sync.warning ? '额度待同步' : pt.quota?.pace?.label || 'Pro 订阅';
      if (chip.textContent !== label) chip.textContent = label;
      chip.classList.toggle('warn', Boolean(sync.warning));
      chip.classList.toggle('ok', !sync.warning);
    }

    const ov = $('#overview-page');
    if (ov && ov.dataset.ready) {
      let deck = $('#pc7-overview-deck');
      if (!deck) {
        deck = document.createElement('section');
        deck.id = 'pc7-overview-deck';
        deck.className = 'pc7-deck';
        const anchor = ov.querySelector('.aichan-hero') || ov.querySelector('.pane-head');
        if (anchor) anchor.insertAdjacentElement('afterend', deck);
        else ov.insertBefore(deck, ov.firstChild);
        bindDeckEvents(deck);
      }
      updateDeck(deck, pt, sig, 'overview');
    }

    const us = $('#usage-page');
    // 用量骨架也有 .usage-card，过早挂载会把刚按下的刷新按钮连同骨架一起移除。
    if (us && us.querySelector('#usage-refresh-btn, .empty-hint')) {
      let deck = $('#pc7-usage-deck');
      if (!deck) {
        deck = document.createElement('section');
        deck.id = 'pc7-usage-deck';
        deck.className = 'pc7-deck';
        const head = us.querySelector('.usage-cards, .usage-head, .pane-head');
        if (head) head.insertAdjacentElement('afterend', deck);
        else us.insertBefore(deck, us.firstChild);
        bindDeckEvents(deck);
      }
      updateDeck(deck, pt, sig, 'usage');
      if (pt.isAcp) foldLegacyPricingPanels(us);
    }
  }

  function syncTopbarFuel() {
    const pt = proTurboData();
    const q = pt?.quota;
    const usageLabel = $('#usage-label');
    if (!usageLabel || !pt?.isAcp) return;
    const sync = quotaSyncInfo(q);
    const g5 = q?.gemini?.remainingPct != null ? `G4 ${q.gemini.remainingPct}%` : '';
    const gW = q?.weekly?.gemini?.source === 'google_official' && q.weekly.gemini.remainingPct != null
      ? `G周 ${q.weekly.gemini.remainingPct}%` : '';
    const cW = q?.weekly?.claude?.remainingPct != null ? `C周 ${q.weekly.claude.remainingPct}%` : '';
    const hit = Number.isFinite(Number(state.status?.cacheHitRate))
      ? `缓存 ${(Number(state.status.cacheHitRate) * 100).toFixed(0)}%`
      : '';
    const nextText = [sync.warning ? '额度待同步' : (!q?.available ? '额度同步中' : ''), g5, gW, cW, hit].filter(Boolean).join(' · ');
    if (nextText && nextText !== usageLabel.textContent) {
      usageLabel.textContent = nextText;
    }
    const title = nextText + ' · ' + sync.text + ' · 查看用量与额度';
    if (usageLabel.title !== title) {
      usageLabel.title = title;
    }
  }

  function syncMemoryHubAndLivingNav() {
    const livingTab = document.querySelector('#tabs > .tab[data-tab="living-memory"]');
    if (livingTab && state.config?.livingMemory?.mode === 'active') {
      if (livingTab.classList.contains('hidden')) livingTab.classList.remove('hidden');
    }

    const activeTab = document.querySelector('#tabs > .tab.active')?.dataset?.tab || '';
    for (const viewId of ['view-living-memory', 'view-identity']) {
      const view = document.getElementById(viewId);
      if (!view) continue;
      let hub = view.querySelector(':scope > .pc7-memory-hub');
      if (!hub) {
        hub = document.createElement('div');
        hub.className = 'pc7-memory-hub';
        hub.setAttribute('role', 'tablist');
        hub.innerHTML = MEMORY_HUB_TABS.map((it) => `
          <button type="button" class="pc7-hub-btn" data-pc7-mem-tab="${esc(it.tab)}" role="tab">${esc(it.label)}</button>`).join('');
        hub.addEventListener('click', (ev) => {
          const target = ev.target instanceof Element ? ev.target : null;
          const btn = target?.closest('[data-pc7-mem-tab]');
          if (!btn) return;
          const next = btn.dataset.pc7MemTab || '';
          if (next) switchTab(next);
        });
        view.insertBefore(hub, view.firstChild);
      }
      hub.querySelectorAll('.pc7-hub-btn').forEach((btn) => {
        const tab = btn.dataset.pc7MemTab || '';
        const navBtn = document.querySelector(`#tabs > .tab[data-tab="${tab}"]`);
        btn.classList.toggle('hidden', Boolean(navBtn?.classList.contains('hidden')));
        const on = tab === activeTab;
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
    }
  }

  function syncSidebarCompactor() {
    const sidebar = $('#sidebar');
    const tabs = $('#tabs');
    if (!sidebar || !tabs) return;

    let toggle = $('#pc7-nav-fold-btn');
    if (!toggle) {
      toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.id = 'pc7-nav-fold-btn';
      toggle.className = 'pc7-nav-fold-btn';
      tabs.insertAdjacentElement('afterend', toggle);
      toggle.addEventListener('click', () => {
        navExpanded = !navExpanded;
        writeStorage(NAV_FOLD_KEY, navExpanded ? '1' : '0');
        syncSidebarCompactor();
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('resize'));
      });
    }

    const openIncidents = Number(state.status?.incidentPilot?.counts?.open) || 0;
    const pendingFriends = Number(state.status?.pendingFriendRequests) || 0;
    let foldedCount = 0;
    tabs.querySelectorAll(':scope > .tab').forEach((btn) => {
      const id = btn.dataset.tab || '';
      const isSecondary = (SECONDARY_TABS.has(id) && !(id === 'friends' && pendingFriends > 0))
        || (id === 'incidents' && openIncidents === 0);
      const isActive = btn.classList.contains('active');
      const isHiddenByFeature = btn.classList.contains('hidden');
      const shouldFold = !navExpanded && isSecondary && !isActive && !isHiddenByFeature;
      if (btn.classList.contains('pc7-tab-folded') !== shouldFold) btn.classList.toggle('pc7-tab-folded', shouldFold);
      if (isSecondary && !isHiddenByFeature) foldedCount += 1;
      if (id === 'friends') {
        const titleEl = btn.querySelector('.tab-label b') || btn;
        let badge = btn.querySelector('.pc7-friend-badge');
        if (pendingFriends > 0) {
          if (!badge) {
            badge = document.createElement('em');
            badge.className = 'pc7-friend-badge';
            titleEl.appendChild(badge);
          }
          const count = pendingFriends > 99 ? '99+' : String(pendingFriends);
          if (badge.textContent !== count) badge.textContent = count;
          badge.title = `有 ${pendingFriends} 条待审批好友请求`;
          badge.hidden = false;
        } else if (badge) {
          badge.hidden = true;
          if (badge.textContent) badge.textContent = '';
        }
      }
    });

    // 整个侧栏都受 MutationObserver 观察，避免同值重写再次唤醒自身。
    setHtmlIfChanged(toggle, navExpanded
      ? '<span>收起低频与诊断</span><small>▴</small>'
      : `<span>展开全部模块（+${foldedCount}）</span><small>▾</small>`);
    toggle.setAttribute('aria-expanded', navExpanded ? 'true' : 'false');
    const action = navExpanded ? '收起低频模块' : '展开全部模块';
    toggle.setAttribute('aria-label', action);
    toggle.title = action;
    if (tabs.querySelector(':scope > .side-pill')) positionNavPill(tabs);
  }

  function syncSettingsStreamliner() {
    const sidebar = $('#settings-sidebar');
    const menu = sidebar?.querySelector('.settings-menu');
    if (!sidebar || !menu) return;

    let bar = sidebar.querySelector('.pc7-settings-filter');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'pc7-settings-filter';
      bar.innerHTML = `
        <button type="button" class="pc7-sf-btn" data-pc7-sf="core">核心常用</button>
        <button type="button" class="pc7-sf-btn" data-pc7-sf="all">全部</button>`;
      const searchBox = sidebar.querySelector('.settings-search');
      if (searchBox) searchBox.insertAdjacentElement('afterend', bar);
      else sidebar.insertBefore(bar, menu);

      bar.addEventListener('click', (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        const btn = target?.closest('[data-pc7-sf]');
        if (!btn) return;
        settingsShowAll = btn.dataset.pc7Sf === 'all';
        writeStorage(SETTINGS_ALL_KEY, settingsShowAll ? '1' : '0');
        syncSettingsStreamliner();
        document.dispatchEvent(new CustomEvent('qqa:appearance'));
      });
    }

    const query = String($('#settings-search')?.value || '').trim();
    const showAllEffective = settingsShowAll || Boolean(query);

    bar.querySelectorAll('.pc7-sf-btn').forEach((b) => {
      const on = (b.dataset.pc7Sf === 'all') === settingsShowAll;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    const items = Array.from(menu.querySelectorAll('.settings-menu-item'));
    for (const item of items) {
      const sec = item.dataset.section || '';
      const hide = !showAllEffective && !CORE_SETTINGS_SECTIONS.has(sec) && !item.classList.contains('active');
      item.classList.toggle('pc7-adv-hidden', hide);
    }

    const children = Array.from(menu.children);
    for (let i = 0; i < children.length; i += 1) {
      const el = children[i];
      if (!el.classList.contains('settings-menu-group')) continue;
      let anyVisible = false;
      for (let j = i + 1; j < children.length; j += 1) {
        const next = children[j];
        if (next.classList.contains('settings-menu-group')) break;
        if (next.classList.contains('settings-menu-item')
          && !next.classList.contains('pc7-adv-hidden')
          && !next.hidden) {
          anyVisible = true;
          break;
        }
      }
      el.classList.toggle('pc7-adv-hidden', !anyVisible);
    }
    // 低频项开合改变了 offsetTop，滑块和手机横向滚动需按最终布局重算。
    if (menu.querySelector('.side-pill')) {
      positionNavPill(menu, { activeSelector: ':scope > .settings-menu-item.active' });
    }
    const active = menu.querySelector('.settings-menu-item.active:not([hidden])');
    const count = bar.querySelector('[data-pc7-sf="all"]');
    const label = '全部 ' + items.length + ' 项';
    if (count && count.textContent !== label) count.textContent = label;
    const key = active ? active.dataset.section + '/' + showAllEffective : '';
    if (menu.dataset.revealed !== key) {
      menu.dataset.revealed = key;
      if (active && menu.scrollWidth > menu.clientWidth + 1) {
        menu.scrollLeft = Math.max(0, active.offsetLeft - (menu.clientWidth - active.offsetWidth) / 2);
      }
    }
  }

  function syncAll() {
    try {
      syncDecks();
      syncTopbarFuel();
      syncQuotaOnEntry();
      syncMemoryHubAndLivingNav();
      syncSidebarCompactor();
      syncSettingsStreamliner();
    } catch {
      /* 增强层异常绝不阻断控制台主流程 */
    }
  }

  function scheduleSync() {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (syncTimer) return;
    syncTimer = requestAnimationFrame(() => {
      syncTimer = null;
      syncAll();
    });
  }

  let observersBound = false;
  function bindObservers() {
    if (observersBound || typeof MutationObserver === 'undefined') return;
    observersBound = true;
    const shell = document.getElementById('shell') || document.documentElement;
    if (shell) {
      const mo = new MutationObserver(scheduleSync);
      mo.observe(shell, { childList: true, subtree: true });
    }
    const tabsEl = document.getElementById('tabs');
    if (tabsEl) {
      const tabMo = new MutationObserver(scheduleSync);
      tabMo.observe(tabsEl, { attributes: true, subtree: true, attributeFilter: ['class'] });
    }
  }
  document.addEventListener('DOMContentLoaded', () => { bindObservers(); scheduleSync(); }, { once: true });
  QARegistry.onAfter('proQuota', scheduleSync);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) quotaView = '';
    else scheduleSync();
  });
  if (document.readyState !== 'loading') bindObservers();
  document.addEventListener('input', (ev) => {
    if (ev.target && ev.target.id === 'settings-search') scheduleSync();
  });
  scheduleSync();
})();
