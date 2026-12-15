'use strict';

// Console v7「星涡总控」：
//   ① 双周期（5h 瞬时 × 7d 周视界）星际算力舱（总览页 & 用量页实时共鸣 + 7 日燃耗迷你柱图 + 一键刷新）；
//   ② 顶栏/用量页 ACP 订阅原生化（自动折叠老旧按量 API 渠道探测与价目表，保留完整 DOM 契约）；
//   ③ 4 合 1 记忆中枢统一顶栏（人物画像 / 长期语义卡 / 会话记忆 / 人物印象）与侧栏低频模块智能收纳；
//   ④ 设置页 26 项「核心常用 / 全部」一键精简滤镜（搜索或点开自动展开）。
import { switchTab } from './app.js';
import { api } from './core/api.js';
import { $, esc } from './core/dom.js';
import { setHtmlIfChanged } from './core/dom-util.js';
import { iconSvg } from './core/icons.js';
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
  let refreshing = false;
  let navExpanded = readStorage(NAV_FOLD_KEY, '0') === '1';
  let settingsShowAll = readStorage(SETTINGS_ALL_KEY, '0') === '1';
  let lastTopbarText = '';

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
    const paceText = q?.pace?.label ? `${q.pace.label} · ${Number(q.pace.quotaMult) || 1}×` : '实时观测中';

    const g5Pct = g5 && g5.remainingPct != null ? clampPct(g5.remainingPct) : null;
    const c5Pct = c5 && c5.remainingPct != null ? clampPct(c5.remainingPct) : null;
    const gWOfficial = gW?.source === 'google_official' && gW.remainingPct != null;
    const gWPct = gWOfficial ? clampPct(gW.remainingPct) : null;
    const cWPct = cW && cW.remainingPct != null ? clampPct(cW.remainingPct) : null;
    const gWeekElapsed = gWOfficial && Number.isFinite(Number(gW.weekElapsedPct)) ? clampPct(gW.weekElapsedPct) : null;
    const weekElapsed = cW && Number.isFinite(Number(cW.weekElapsedPct)) ? clampPct(cW.weekElapsedPct) : null;

    const gWSub = gW
      ? (gWOfficial
        ? `${gW.resetCountdown || '7d'}后重置 · 周进 ${Number(gW.weekElapsedPct || 0).toFixed(1)}% / 已用 ${Number(gW.usedPct || 0).toFixed(1)}% · ${gW.paceLabel || '官方周限额'}`
        : `未返回官方周桶 · 近 7 天观测燃耗 ${Number(gW.burned7dTanks || 0).toFixed(2)} 罐（${Number(gW.burned7dPct || 0).toFixed(1)}%）`)
      : '等待官方 gemini-weekly 遥测';
    const cWSub = cW
      ? `${cW.resetCountdown || '7d'}后重置 · 周进 ${Number(cW.weekElapsedPct || 0).toFixed(1)}% / 已用 ${Number(cW.usedPct || 0).toFixed(1)}% · ${cW.paceLabel || '周余量充沛'}`
      : '等待官方 3p-weekly 遥测';

    const bankedBadge = Number(wk?.bankedResetsCount) > 0
      ? `<span class="pc7-pill is-ok">库存重置券 ×${Number(wk.bankedResetsCount)}</span>`
      : '';

    return `
      <div class="pc7-deck-head">
        <div class="pc7-deck-title">
          <span class="pc7-deck-ico">${iconSvg('sparkles', { size: 15 })}</span>
          <div>
            <h3>双周期星际算力舱 · ${esc(tierName)}（5h 瞬时 × 7d 总周视界）</h3>
            <div class="pc7-deck-sub">活力引擎：${esc(paceText)} · 缓存命中 ${esc(cacheRate)} · 温驻 ACP ${wp.activeSlot ? '热机待命' : '休眠 0MB'}（命中 ${Number(wp.warmHits) || 0} 次）</div>
          </div>
        </div>
        <div class="pc7-deck-actions">
          ${bankedBadge}
          <button type="button" class="btn btn-small pc7-refresh-btn" data-pc7-refresh="1"${refreshing ? ' disabled' : ''}>
            ${iconSvg('refresh', { size: 13 })}<span>${refreshing ? '刷新中…' : '刷新双周期额度'}</span>
          </button>
          ${variant === 'overview' ? '<button type="button" class="btn btn-small btn-quiet" data-pc7-jump="usage">算力明细 →</button>' : ''}
        </div>
      </div>

      <div class="pc7-gauge-grid">
        <div class="pc7-gauge-card is-gemini">
          <div class="pc7-gauge-top">
            <span class="pc7-gauge-name">Gemini 4 主油箱 <small>5h 实时</small></span>
            <strong class="pc7-gauge-val">${g5Pct !== null ? fmtPct(g5Pct) : '—'}</strong>
          </div>
          <div class="pc7-bar"><div class="pc7-bar-fill is-gemini" data-meter-pct="${g5Pct ?? 0}"></div></div>
          <div class="pc7-gauge-foot">${esc(g5?.resetCountdown ? `${g5.resetCountdown}后满血重置` : '等待同步')} · 主对话 H ${Number(router.chatHydrogen) || 0} / 空间 C ${Number(router.qzoneCarbon) || 0}</div>
        </div>

        <div class="pc7-gauge-card is-gemini-week">
          <div class="pc7-gauge-top">
            <span class="pc7-gauge-name">Gemini 4 总周限额 <small>${gWOfficial ? esc(`官方 ${gW.bucketId || 'gemini-weekly'}`) : '本地 7d 观测'}</small></span>
            <strong class="pc7-gauge-val">${gWPct !== null ? fmtPct(gWPct) : (gW ? `${Number(gW.burned7dTanks || 0).toFixed(2)}罐` : '—')}</strong>
          </div>
          ${gWPct !== null ? `<div class="pc7-bar">
            <div class="pc7-bar-fill is-cyan" data-meter-pct="${gWPct}"></div>
            <span class="pc7-bar-shield pc7-bar-reserve" title="22% 周余量护盾线"></span>
            ${gWeekElapsed !== null ? `<span class="pc7-bar-time" data-meter-offset="${Math.max(2, Math.min(98, 100 - gWeekElapsed))}" title="本周剩余时间线（已过 ${gWeekElapsed}%）"></span>` : ''}
          </div>` : ''}
          <div class="pc7-gauge-foot">${esc(gWSub)}</div>
        </div>

        <div class="pc7-gauge-card is-claude">
          <div class="pc7-gauge-top">
            <span class="pc7-gauge-name">Claude 5.5 副油箱 <small>5h 精算桶</small></span>
            <strong class="pc7-gauge-val">${c5Pct !== null ? fmtPct(c5Pct) : '—'}</strong>
          </div>
          <div class="pc7-bar"><div class="pc7-bar-fill is-claude" data-meter-pct="${c5Pct ?? 0}"></div></div>
          <div class="pc7-gauge-foot">${esc(c5?.resetCountdown ? `${c5.resetCountdown}后满血重置` : '等待同步')} · 后台收割 ${Number(router.judgeClaudeTank) || 0} 次${Number(router.failoverClaude) ? ` · 护盾切源 ${Number(router.failoverClaude)}` : ''}</div>
        </div>

        <div class="pc7-gauge-card is-claude-week">
          <div class="pc7-gauge-top">
            <span class="pc7-gauge-name">Claude &amp; GPT 总周限额 <small>官方 3p-weekly</small></span>
            <strong class="pc7-gauge-val">${cWPct !== null ? fmtPct(cWPct) : '—'}</strong>
          </div>
          <div class="pc7-bar">
            <div class="pc7-bar-fill is-violet" data-meter-pct="${cWPct ?? 0}"></div>
            <span class="pc7-bar-shield pc7-bar-reserve" title="22% 主对话应急护盾保留线"></span>
            ${weekElapsed !== null ? `<span class="pc7-bar-time" data-meter-offset="${Math.max(2, Math.min(98, 100 - weekElapsed))}" title="本周剩余时间线（已过 ${weekElapsed}%）"></span>` : ''}
          </div>
          <div class="pc7-gauge-foot">${esc(cWSub)}</div>
        </div>
      </div>

      <div class="pc7-deck-bottom">
        ${buildSparklineHtml(wk?.dailySeries)}
        <div class="pc7-synergy-pills">
          <button type="button" class="pc7-pill-btn" data-open-settings="api">
            <span>⚡ 温驻 ACP</span><b>${wp.activeSlot ? '49ms 热机' : '0MB 休眠'}</b>
          </button>
          <button type="button" class="pc7-pill-btn" data-open-settings="api">
            <span>🎙 Fish 原声</span><b>${esc(voice.model || 's3-pro-free')} · ${Number(voice.maxPerHour) || 80}/h</b>
          </button>
          <button type="button" class="pc7-pill-btn" data-pc7-jump="social">
            <span>✦ 社交星图</span><b>六维共鸣</b>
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
      q.stale,
      pt?.warmPool?.warmHits,
      pt?.warmPool?.activeSlot,
      pt?.router?.chatHydrogen,
      pt?.router?.judgeClaudeTank,
      state.status?.cacheHitRate,
      refreshing
    ]);
  }

  async function triggerQuotaRefresh() {
    if (refreshing) return;
    refreshing = true;
    syncDecks();
    try {
      const res = await api('/api/maibot/pro-turbo/refresh', { method: 'POST', body: '{}' });
      if (res?.proTurbo) {
        if (!state.status) state.status = {};
        state.status.proTurbo = { ...(state.status.proTurbo || {}), ...res.proTurbo };
      }
    } catch { /* 静默保留上次遥测 */ } finally {
      refreshing = false;
      syncDecks();
      syncTopbarFuel();
    }
  }

  function bindDeckEvents(el) {
    if (el.dataset.pc7Bound) return;
    el.dataset.pc7Bound = '1';
    el.addEventListener('click', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;
      if (target.closest('[data-pc7-refresh]')) {
        triggerQuotaRefresh();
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
    if (!pt || (!pt.isAcp && !pt.quota?.available)) return;
    const sig = deckSignatureOf(pt);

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
      if (deck.dataset.pc7Sig !== sig) {
        deck.innerHTML = buildCockpitDeckHtml(pt, { variant: 'overview' });
        deck.dataset.pc7Sig = sig;
      }
    }

    const us = $('#usage-page');
    if (us && us.querySelector('.pane-head, .usage-summary, .usage-card, .kpi-grid')) {
      let deck = $('#pc7-usage-deck');
      if (!deck) {
        deck = document.createElement('section');
        deck.id = 'pc7-usage-deck';
        deck.className = 'pc7-deck';
        const head = us.querySelector('.pane-head');
        if (head) head.insertAdjacentElement('afterend', deck);
        else us.insertBefore(deck, us.firstChild);
        bindDeckEvents(deck);
      }
      if (deck.dataset.pc7Sig !== sig) {
        deck.innerHTML = buildCockpitDeckHtml(pt, { variant: 'usage' });
        deck.dataset.pc7Sig = sig;
      }
      if (pt.isAcp) foldLegacyPricingPanels(us);
    }
  }

  function syncTopbarFuel() {
    const pt = proTurboData();
    const q = pt?.quota;
    const usageLabel = $('#usage-label');
    if (!usageLabel || !pt?.isAcp || !q?.available) return;
    const g5 = q.gemini?.remainingPct != null ? `G4 ${q.gemini.remainingPct}%` : '';
    const gW = q.weekly?.gemini?.source === 'google_official' && q.weekly.gemini.remainingPct != null
      ? `G周 ${q.weekly.gemini.remainingPct}%` : '';
    const cW = q.weekly?.claude?.remainingPct != null ? `C周 ${q.weekly.claude.remainingPct}%` : '';
    const hit = Number.isFinite(Number(state.status?.cacheHitRate))
      ? `缓存 ${(Number(state.status.cacheHitRate) * 100).toFixed(0)}%`
      : '';
    const nextText = [g5, gW, cW, hit].filter(Boolean).join(' · ');
    if (nextText && nextText !== lastTopbarText) {
      usageLabel.textContent = nextText;
      usageLabel.title = 'Google AI Pro 双周期算力实时余量（点击查看算力舱）';
      lastTopbarText = nextText;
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

    // 整个侧栏都受 MutationObserver 观察，同值重写会每 45ms 唤醒一次自身。
    setHtmlIfChanged(toggle, navExpanded
      ? '<span>收起低频与诊断</span><small>▴</small>'
      : `<span>展开全部模块（+${foldedCount}）</span><small>▾</small>`);
    toggle.setAttribute('aria-expanded', navExpanded ? 'true' : 'false');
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
        <button type="button" class="pc7-sf-btn" data-pc7-sf="all">全部 26 项</button>`;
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
  }

  function syncAll() {
    try {
      syncDecks();
      syncTopbarFuel();
      syncMemoryHubAndLivingNav();
      syncSidebarCompactor();
      syncSettingsStreamliner();
    } catch {
      /* 增强层异常绝不阻断控制台主流程 */
    }
  }

  function scheduleSync() {
    if (typeof document !== 'undefined' && document.hidden) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncAll, 45);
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
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleSync(); });
  if (document.readyState !== 'loading') bindObservers();
  document.addEventListener('input', (ev) => {
    if (ev.target && ev.target.id === 'settings-search') scheduleSync();
  });
  scheduleSync();
})();
