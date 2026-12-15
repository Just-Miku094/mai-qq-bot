// 社交星图 · 空间拓补舱（2026-12-11 升级版）：
//   ① WebGL2 + Canvas 3D 宇宙星轨观测舱（持久化 Canvas 引擎 + 浮层通道聚光 HUD + 遥测浮窗 + 共鸣脉冲波 + 沉浸放大）；
//   ② 四大神经桥接实时开关（Memory⇄Qzone、空间→私聊回响、说说→签名微漂移、海边小屋心境）；
//   ③ 海边小屋实时氛围 + 02 近期说说与签名漂移史 + 四维社交脉冲流。
// 注意：全部顶层标识符统一以 ST6_ / st6 开头（除导出入口 loadSocialTopologyPage），避免共享 vm 沙箱命名冲突。
'use strict';

import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';
import { iconSvg } from '../core/icons.js';
import { st6Timeline } from './social-starmap-timeline.js';
import { st6MountStarMap } from './social-starmap-engine.js';

const ST6_STATE = {
  data: null,
  loading: false,
  refreshing: false,
  savingKey: '',
  error: '',
  selectedUin: '',
  filterChannel: 'all',
  feedTab: 'all',
  autoOrbit: true,
  immersive: false,
  prevBodyOverflow: '',
  boundHost: null,
  abortCtrl: null,
  reqSeq: 0,
  timeline: null,
  engine: null,
  engineCanvas: null,
  pulseTimer: 0
};

const ST6_CHANNEL_META = {
  chat: { label: '聊天记忆', short: '聊天', color: '#38bdf8' },
  qzone: { label: '空间互动', short: '空间', color: '#fb7185' },
  like: { label: '名片互赞', short: '名片赞', color: '#fbbf24' },
  echo: { label: '跨界回响', short: '回响', color: '#c084fc' }
};

const ST6_BRIDGES = [
  {
    key: 'memoryBridgeEnabled',
    title: '记忆 ⇄ 空间双向桥',
    desc: '刷空间识别熟人印象（过滤私聊隐私），回 QQ 聊天自然记得彼此说说与今日名片赞。'
  },
  {
    key: 'crossEchoEnabled',
    title: '空间 → 私聊跨界回响',
    desc: '好友发了高共鸣动态后，随机延迟 8~20 分钟自然私聊关心（白天窗口 · 日上限 2 次）。'
  },
  {
    key: 'signatureSyncEnabled',
    title: '说说 → 签名心境漂移',
    desc: '发布干净短句空间说说时，以 ≥24h 冷却柔和同步一条 QQ 个性签名。'
  },
  {
    key: 'cabinAtmosphereEnabled',
    title: '海边小屋实时心境',
    desc: '轻读 :8340 海边小屋活动与心情状态，作为每日空间说说的感官灵感源。'
  }
];

function st6FmtTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return '—';
  const d = new Date(n);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function st6MaskUin(uin) {
  const s = String(uin || '');
  if (s.length <= 5) return s;
  return `${s.slice(0, 3)}···${s.slice(-3)}`;
}

function st6RestoreBodyOverflow() {
  if (typeof document !== 'undefined' && document.body && ST6_STATE.immersive) {
    document.body.style.overflow = ST6_STATE.prevBodyOverflow;
  }
}

function st6DestroyEngine() {
  ST6_STATE.timeline?.destroy();
  ST6_STATE.timeline = null;
  clearTimeout(ST6_STATE.pulseTimer);
  ST6_STATE.pulseTimer = 0;
  st6RestoreBodyOverflow();
  ST6_STATE.immersive = false;
  if (ST6_STATE.engine) {
    try { ST6_STATE.engine.destroy(); } catch { /* ignore */ }
  }
  ST6_STATE.engine = null;
  ST6_STATE.engineCanvas = null;
}

function st6RenderKpis(stats) {
  const s = stats || {};
  return `
    <div class="st6-kpi"><i class="st6-kpi-glow"></i><span>星图共振节点</span><b>${Number(s.constellationNodes) || 0}</b><i>多维融合关系网</i></div>
    <div class="st6-kpi"><i class="st6-kpi-glow"></i><span>空间动态脉冲</span><b>${Number(s.feedPulses) || 0}</b><i>评论往来 ${Number(s.commentThreads) || 0} 条</i></div>
    <div class="st6-kpi"><i class="st6-kpi-glow"></i><span>今日名片互赞</span><b>${Number(s.profileLikesToday) || 0}</b><i>自动回赞闭环</i></div>
    <div class="st6-kpi"><i class="st6-kpi-glow"></i><span>跨界私聊回响</span><b>${Number(s.echoesTotal) || 0}</b><i>签名漂移 ${Number(s.signaturesTotal) || 0} 次</i></div>`;
}

function st6RenderConstellationStage(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) {
    return `
      <div class="st6-empty-sky">
        <div class="st6-empty-orb">02</div>
        <div class="st6-empty-title">星图正在收集首批跨维信号</div>
        <div class="st6-empty-sub">点击右上角「刷新实时足迹」，或等待下一轮空间互动与聊天记忆写入即可点亮星轨。</div>
      </div>`;
  }

  const filterChips = [
    { id: 'all', label: '全部', dot: '' },
    { id: 'chat', label: '聊天', dot: 'chat' },
    { id: 'qzone', label: '空间', dot: 'qzone' },
    { id: 'like', label: '名片赞', dot: 'like' },
    { id: 'echo', label: '回响', dot: 'echo' }
  ];

  return `
    <div class="st6-canvas-stage${ST6_STATE.immersive ? ' is-immersive' : ''}" id="st6-canvas-stage">
      <canvas class="st6-canvas" id="st6-canvas" aria-label="02 多维社交共鸣星图"></canvas>

      <div class="st6-hud-top" role="toolbar" aria-label="通道聚光筛选">
        ${filterChips.map((c) => {
          const on = ST6_STATE.filterChannel === c.id;
          return `<button type="button" class="st6-hud-chip${on ? ' is-active' : ''}" data-st6-filter="${c.id}" aria-pressed="${on ? 'true' : 'false'}">`
            + `${c.dot ? `<i class="st6-channel-dot ${c.dot}"></i>` : ''}${esc(c.label)}</button>`;
        }).join('')}
      </div>

      <div class="st6-hud-telemetry" aria-live="polite">
        <i class="st6-live-dot${ST6_STATE.autoOrbit ? '' : ' is-paused'}"></i>
        <span id="st6-orbit-mode">${ST6_STATE.autoOrbit ? 'SYNAPSE LIVE' : 'CORTEX HOLD'}</span>
        <b id="st6-star-count">${list.length} NEURONS</b>
        <span class="st6-hud-hint">360° 自由拖拽 · 点击飞近好友</span>
      </div>

      <div class="st6-hud-controls" role="toolbar" aria-label="星图微控坞">
        <button type="button" class="st6-hud-btn" data-st6-map="zoom-in" title="放大视角（沉浸态或 Ctrl+滚轮）" aria-label="放大">+</button>
        <button type="button" class="st6-hud-btn" data-st6-map="zoom-out" title="缩小视角" aria-label="缩小">−</button>
        <button type="button" class="st6-hud-btn" data-st6-map="reset" title="重置 3D 视角" aria-label="重置视角"><span class="st6-reset-icon">⌖</span></button>
        <button type="button" class="st6-hud-btn" data-st6-map="orbit" title="暂停 / 恢复 3D 自转" aria-label="切换 3D 自转" aria-pressed="${ST6_STATE.autoOrbit ? 'false' : 'true'}"><span class="st6-pause-icon" id="st6-orbit-icon">${ST6_STATE.autoOrbit ? 'Ⅱ' : '▶'}</span></button>
        <button type="button" class="st6-hud-btn st6-pulse-btn" data-st6-map="pulse" title="从 02 神经核团触发全网 3D BFS 突触级联放电">
          <span class="st6-pulse-ring"></span>突触放电
        </button>
        <button type="button" class="st6-hud-btn" data-st6-map="immersive" title="沉浸全屏观测（Esc 退出）" aria-label="切换沉浸模式" aria-pressed="${ST6_STATE.immersive ? 'true' : 'false'}"><span id="st6-immersive-icon">${ST6_STATE.immersive ? '✕' : '⛶'}</span></button>
      </div>

      <div class="st6-hover-tip" id="st6-hover-tip" role="status" aria-hidden="true"></div>
    </div>
    <div class="st6-timeline">
      <div><strong>近 7 天</strong><output>暂无脉冲</output></div>
      <canvas width="672" height="40" aria-hidden="true"></canvas>
      <input type="range" min="0" max="167" value="167" aria-label="按小时查看社交脉冲" disabled>
      <div><button type="button" data-play disabled>回放</button><button type="button" data-live disabled>回到实时</button>
      <small>仅统计已留存的空间、名片赞与回响记录</small></div>
    </div>
    <div class="st6-legend">
      ${Object.entries(ST6_CHANNEL_META).map(([, m]) => (
        `<span class="st6-legend-item"><i data-paint="${m.color}"></i>${esc(m.label)}</span>`
      )).join('')}
      <span class="st6-legend-tip">任意方向拖拽立体翻转 · 点击好友聚焦 · 双击空白复位</span>
    </div>`;
}

function st6UpdateHoverTip(info) {
  const tip = $('#st6-hover-tip');
  if (!tip) return;
  if (!info || !info.node) {
    tip.classList.remove('is-visible');
    tip.setAttribute('aria-hidden', 'true');
    return;
  }
  const n = info.node;
  const pills = [];
  if (Number(n.chatInteractions) > 0 || n.channels?.includes('chat')) {
    pills.push(`<span class="st6-tip-pill chat">聊天 ${Number(n.chatInteractions) || 0}</span>`);
  }
  if ((Number(n.qzoneFeeds) || 0) + (Number(n.qzoneComments) || 0) > 0 || n.channels?.includes('qzone')) {
    pills.push(`<span class="st6-tip-pill qzone">空间 ${(Number(n.qzoneFeeds) || 0) + (Number(n.qzoneComments) || 0)}</span>`);
  }
  if (Number(n.profileLikes) > 0 || n.channels?.includes('like')) {
    pills.push(`<span class="st6-tip-pill like">名片赞 ${Number(n.profileLikes) || 0}</span>`);
  }
  if (Number(n.echoes) > 0 || n.channels?.includes('echo')) {
    pills.push(`<span class="st6-tip-pill echo">回响 ${Number(n.echoes) || 0}</span>`);
  }

  tip.innerHTML = `
    <div class="st6-tip-head">
      <strong class="st6-tip-name">${n.isAdmin ? '★ ' : ''}${esc(n.name || '好友')}</strong>
      <span class="st6-tip-score">${Number(n.totalScore) || 0} 共鸣</span>
    </div>
    <div class="st6-tip-channels">${pills.join('')}</div>
    <div class="st6-tip-time">最近活跃 · ${esc(st6FmtTime(n.lastActiveAt))}</div>`;

  tip.classList.add('is-visible');
  tip.setAttribute('aria-hidden', 'false');

  const tipW = tip.offsetWidth || 210;
  const tipH = tip.offsetHeight || 86;
  const stageW = Number(info.width) || 640;
  const stageH = Number(info.height) || 460;
  const preferRight = info.x + 18 + tipW <= stageW - 12;
  const left = preferRight
    ? Math.min(stageW - tipW - 12, Math.max(12, info.x + 18))
    : Math.max(12, info.x - tipW - 18);
  const top = Math.min(stageH - tipH - 60, Math.max(58, info.y - tipH * 0.5));
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function st6SyncHudState(nodes) {
  const countEl = $('#st6-star-count');
  if (countEl) {
    const list = Array.isArray(nodes) ? nodes : [];
    const shown = ST6_STATE.filterChannel === 'all'
      ? list.length
      : list.filter((n) => Array.isArray(n.channels) && n.channels.includes(ST6_STATE.filterChannel)).length;
    countEl.textContent = ST6_STATE.filterChannel === 'all'
      ? `${list.length} NEURONS`
      : `${shown}/${list.length} NEURONS`;
  }
  const modeEl = $('#st6-orbit-mode');
  if (modeEl) modeEl.textContent = ST6_STATE.autoOrbit ? 'SYNAPSE LIVE' : 'CORTEX HOLD';
  const dotEl = document.querySelector('#st6-canvas-stage .st6-live-dot');
  if (dotEl) dotEl.classList.toggle('is-paused', !ST6_STATE.autoOrbit);
  const orbitBtn = document.querySelector('#st6-canvas-stage [data-st6-map="orbit"]');
  if (orbitBtn) orbitBtn.setAttribute('aria-pressed', ST6_STATE.autoOrbit ? 'false' : 'true');
  const orbitIcon = $('#st6-orbit-icon');
  if (orbitIcon) orbitIcon.textContent = ST6_STATE.autoOrbit ? 'Ⅱ' : '▶';

  const stage = $('#st6-canvas-stage');
  if (stage) stage.classList.toggle('is-immersive', ST6_STATE.immersive);
  const immBtn = document.querySelector('#st6-canvas-stage [data-st6-map="immersive"]');
  if (immBtn) immBtn.setAttribute('aria-pressed', ST6_STATE.immersive ? 'true' : 'false');
  const immIcon = $('#st6-immersive-icon');
  if (immIcon) immIcon.textContent = ST6_STATE.immersive ? '✕' : '⛶';

  const chips = document.querySelectorAll('#st6-canvas-stage [data-st6-filter]');
  chips.forEach((btn) => {
    const on = btn.getAttribute('data-st6-filter') === ST6_STATE.filterChannel;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function st6SyncEngine(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const canvas = $('#st6-canvas');
  if (!canvas || !list.length) {
    st6DestroyEngine();
    return;
  }
  if (ST6_STATE.engine && ST6_STATE.engineCanvas === canvas) {
    ST6_STATE.engine.update({
      nodes: list,
      selectedUin: ST6_STATE.selectedUin,
      filterChannel: ST6_STATE.filterChannel
    });
    ST6_STATE.timeline?.update(ST6_STATE.data?.timeline, ST6_STATE.filterChannel);
    st6SyncHudState(list);
    return;
  }
  st6DestroyEngine();
  ST6_STATE.engineCanvas = canvas;
  ST6_STATE.engine = st6MountStarMap(canvas, {
    nodes: list,
    selectedUin: ST6_STATE.selectedUin,
    filterChannel: ST6_STATE.filterChannel,
    autoOrbit: ST6_STATE.autoOrbit,
    onSelect: (node) => {
      ST6_STATE.selectedUin = String(node?.uin || '');
      st6PatchDossier(ST6_STATE.data?.constellation || []);
    },
    onHover: (info) => {
      st6UpdateHoverTip(info);
    },
    onOrbitStateChange: (isOrbiting) => {
      ST6_STATE.autoOrbit = Boolean(isOrbiting);
      st6SyncHudState(ST6_STATE.data?.constellation || []);
    }
  });
  ST6_STATE.timeline = st6Timeline($('.st6-timeline'), ST6_STATE.engine);
  ST6_STATE.timeline.update(ST6_STATE.data?.timeline, ST6_STATE.filterChannel);
  st6SyncHudState(list);
}

function st6RenderDossier(nodes, selectedUin) {
  const list = Array.isArray(nodes) ? nodes : [];
  const node = list.find((n) => String(n.uin) === String(selectedUin)) || list[0] || null;
  if (!node) {
    return `
      <div class="st6-card st6-dossier">
        <div class="st6-card-head"><h3>多维关系档案</h3><span class="st6-pill">待点亮</span></div>
        <div class="st6-muted">暂无可展示的星图节点。</div>
      </div>`;
  }

  const chips = list.slice(0, 10).map((n) => (
    `<button type="button" class="st6-star-chip${String(n.uin) === String(node.uin) ? ' active' : ''}" data-st6-uin="${esc(n.uin)}">`
    + `${n.isAdmin ? '★ ' : ''}${esc(n.name)}</button>`
  )).join('');

  const bars = [
    { label: '聊天记忆', val: Number(node.chatScore) || 0, max: 45, col: ST6_CHANNEL_META.chat.color },
    { label: '空间互动', val: Number(node.qzoneScore) || 0, max: 35, col: ST6_CHANNEL_META.qzone.color },
    { label: '名片互赞', val: Number(node.likeScore) || 0, max: 20, col: ST6_CHANNEL_META.like.color }
  ];

  const events = Array.isArray(node.recentEvents) && node.recentEvents.length
    ? node.recentEvents.map((ev) => `
        <li class="st6-ev-item">
          <div class="st6-ev-top">
            <span class="st6-ev-badge st6-ev-${esc(ev.kind)}">${esc(st6KindLabel(ev.kind))}</span>
            <span class="st6-ev-time">${esc(ev.time || st6FmtTime(ev.ts))}</span>
          </div>
          <div class="st6-ev-text">${esc(ev.text || '')}</div>
          ${ev.sub ? `<div class="st6-ev-sub">${esc(ev.sub)}</div>` : ''}
        </li>`).join('')
    : '<li class="st6-muted">目前主要通过 QQ 聊天建立连接，暂无最近空间/名片足迹。</li>';

  return `
    <div class="st6-card st6-dossier">
      <div class="st6-card-head">
        <div>
          <h3>${node.isAdmin ? '★ ' : ''}${esc(node.name)}</h3>
          <div class="st6-sub-meta">QQ ${esc(st6MaskUin(node.uin))}${node.isAdmin ? ' · 最亲近的人' : ''} · 最近活跃 ${esc(st6FmtTime(node.lastActiveAt))}</div>
        </div>
        <div class="st6-score-badge">
          <b>${Number(node.totalScore) || 0}</b>
          <span>共鸣度</span>
        </div>
      </div>
      <div class="st6-chip-row">${chips}</div>
      <div class="st6-mini-stats">
        <span>聊天 <b>${Number(node.chatInteractions) || 0}</b></span>
        <span>说说 <b>${Number(node.qzoneFeeds) || 0}</b></span>
        <span>评论 <b>${Number(node.qzoneComments) || 0}</b></span>
        <span>名片赞 <b>${Number(node.profileLikes) || 0}</b></span>
        <span>回响 <b>${Number(node.echoes) || 0}</b></span>
      </div>
      <div class="st6-bars">
        ${bars.map((b) => {
          const pct = Math.max(0, Math.min(100, Math.round((b.val / b.max) * 100)));
          return `
            <div class="st6-bar-row">
              <span class="st6-bar-lbl">${esc(b.label)}</span>
              <div class="st6-bar-track"><div class="st6-bar-fill" data-meter-pct="${pct}" data-paint="${b.col}"></div></div>
              <span class="st6-bar-num">${b.val}/${b.max}</span>
            </div>`;
        }).join('')}
      </div>
      <ul class="st6-ev-list">${events}</ul>
    </div>`;
}

function st6PatchDossier(nodes) {
  const slot = $('#st6-dossier-slot');
  if (slot) slot.innerHTML = st6RenderDossier(nodes, ST6_STATE.selectedUin);
}

function st6KindLabel(kind) {
  if (kind === 'qzone_feed') return '空间动态';
  if (kind === 'qzone_comment') return '评论往来';
  if (kind === 'profile_like') return '名片点赞';
  if (kind === 'cross_echo') return '跨界回响';
  return '足迹';
}

function st6RenderBridges(settings) {
  const s = settings || {};
  return `
    <div class="st6-card st6-bridges">
      <div class="st6-card-head">
        <h3>神经桥接控制台</h3>
        <span class="st6-pill">热切换生效</span>
      </div>
      <div class="st6-bridge-list">
        ${ST6_BRIDGES.map((b) => {
          const checked = s[b.key] !== false;
          const busy = ST6_STATE.savingKey === b.key;
          return `
            <label class="st6-bridge-row${checked ? ' on' : ''}">
              <div class="st6-bridge-copy">
                <div class="st6-bridge-title">${esc(b.title)}</div>
                <div class="st6-bridge-desc">${esc(b.desc)}</div>
              </div>
              <input type="checkbox" class="st6-switch" data-st6-toggle="${esc(b.key)}" ${checked ? 'checked' : ''} ${busy ? 'disabled' : ''} />
            </label>`;
        }).join('')}
      </div>
    </div>`;
}

function st6RenderMoodPanel(data) {
  const cabin = data?.cabin;
  const moments = Array.isArray(data?.ownMoments) ? data.ownMoments : [];
  const sigs = Array.isArray(data?.signatureHistory) ? data.signatureHistory : [];
  const cabinHtml = cabin
    ? `
      <div class="st6-cabin-box">
        <div class="st6-cabin-top">
          <span class="st6-cabin-dot"></span>
          <b>海边小屋 · ${esc(cabin.activityLabel || '屋里待着')}</b>
          <span class="st6-pill">${esc(cabin.moodTag || '平静')}</span>
        </div>
        <div class="st6-cabin-meters">
          <span>精力 ${Number(cabin.energy) || 0}%</span>
          <span>心情 ${Number(cabin.mood) || 0}%</span>
          <span>同步 ${esc(st6FmtTime(cabin.fetchedAt))}</span>
        </div>
      </div>`
    : '<div class="st6-cabin-box offline">海边小屋心境暂未连线（:8340 离线或开关关闭时静默降级）。</div>';

  const momentHtml = moments.length
    ? moments.slice(0, 6).map((m) => `
        <li class="st6-moment-item">
          <div class="st6-moment-meta">
            <span>${esc(m.dayKey || st6FmtTime(m.ts))}</span>
            ${m.imageLabel ? `<span class="st6-tag-soft">图 · ${esc(m.imageLabel)}</span>` : ''}
            <span class="st6-tag-soft">${esc(m.source === 'spontaneous-chat' ? '灵感直发' : '每日说说')}</span>
          </div>
          <div class="st6-moment-body">${esc(m.content || '')}</div>
        </li>`).join('')
    : '<li class="st6-muted">还没有收录到近期空间说说。</li>';

  const sigHtml = sigs.length
    ? sigs.slice(0, 6).map((s) => (
        `<span class="st6-sig-pill" title="${esc(st6FmtTime(s.ts))}">「${esc(s.signature)}」<i>${esc(s.dayKey || '')}</i></span>`
      )).join('')
    : '<span class="st6-muted">下一次发布适合作为签名的干净短句说说时，会自动柔和漂移一次 QQ 个性签名。</span>';

  return `
    <div class="st6-card">
      <div class="st6-card-head">
        <h3>02 心境坐标与近期说说</h3>
        <span class="st6-pill">小屋 × 说说 × 签名</span>
      </div>
      ${cabinHtml}
      <div class="st6-subhead">签名微漂移轨迹</div>
      <div class="st6-sig-wrap">${sigHtml}</div>
      <div class="st6-subhead">我发过的空间说说</div>
      <ul class="st6-moment-list">${momentHtml}</ul>
    </div>`;
}

function st6CollectPulses(data, tab) {
  const out = [];
  if (tab === 'all' || tab === 'feeds') {
    for (const f of data?.feedPulses || []) {
      out.push({
        kind: 'qzone_feed',
        ts: Number(f.ts) || 0,
        who: f.nickname || st6MaskUin(f.uin),
        body: f.content || '发了一条空间动态',
        badge: f.myComment ? `已评：${f.myComment}` : (f.liked ? '已点赞' : f.decision || '已阅')
      });
    }
  }
  if (tab === 'all' || tab === 'comments') {
    for (const c of data?.commentThreads || []) {
      out.push({
        kind: 'qzone_comment',
        ts: Number(c.ts) || 0,
        who: c.nickname || st6MaskUin(c.uin),
        body: `评论：「${c.theirComment || ''}」`,
        badge: c.myReply ? `我回：${c.myReply}` : (c.replied ? '已回' : '待续')
      });
    }
  }
  if (tab === 'all' || tab === 'likes') {
    for (const l of data?.profileLikes || []) {
      out.push({
        kind: 'profile_like',
        ts: Number(l.ts) || 0,
        who: l.nickname || st6MaskUin(l.uin),
        body: `给 02 的 QQ 名片点了 ${Number(l.count) || 1} 个赞`,
        badge: l.likedBack ? '已自动回赞' : (l.dayKey || '已记录')
      });
    }
  }
  if (tab === 'all' || tab === 'echoes') {
    for (const e of data?.echoHistory || []) {
      out.push({
        kind: 'cross_echo',
        ts: Number(e.ts) || 0,
        who: e.nickname || st6MaskUin(e.uin),
        body: `触发私聊回响：「${e.contentSnippet || ''}」`,
        badge: `共鸣 ${Number(e.score) || 0} · +${Number(e.delayMin) || 0}m`
      });
    }
  }
  out.sort((a, b) => b.ts - a.ts);
  return out.slice(0, 18);
}

function st6RenderPulseStream(data) {
  const tabs = [
    { id: 'all', label: '全部' },
    { id: 'feeds', label: '好友动态' },
    { id: 'comments', label: '评论往来' },
    { id: 'likes', label: '名片赞' },
    { id: 'echoes', label: '跨界回响' }
  ];
  const rows = st6CollectPulses(data, ST6_STATE.feedTab);
  return `
    <div class="st6-card">
      <div class="st6-card-head">
        <h3>四维社交脉冲流</h3>
        <div class="st6-tab-pills">
          ${tabs.map((t) => (
            `<button type="button" class="st6-feed-tab${ST6_STATE.feedTab === t.id ? ' active' : ''}" data-st6-feed="${t.id}">${esc(t.label)}</button>`
          )).join('')}
        </div>
      </div>
      <ul class="st6-pulse-list">
        ${rows.length ? rows.map((r) => `
          <li class="st6-pulse-item">
            <div class="st6-ev-top">
              <span class="st6-ev-badge st6-ev-${esc(r.kind)}">${esc(st6KindLabel(r.kind))}</span>
              <strong class="st6-pulse-who">${esc(r.who)}</strong>
              <span class="st6-ev-time">${esc(st6FmtTime(r.ts))}</span>
            </div>
            <div class="st6-ev-text">${esc(r.body)}</div>
            <div class="st6-ev-sub">${esc(r.badge)}</div>
          </li>`).join('') : '<li class="st6-muted">当前维度还没有记录，随着聊天、刷空间与名片互赞运转会自动浮现。</li>'}
      </ul>
    </div>`;
}

function st6Render() {
  const host = $('#social-page');
  if (!host) return;
  st6BindEvents(host);

  if (ST6_STATE.loading && !ST6_STATE.data) {
    st6DestroyEngine();
    host.innerHTML = '<div class="st6-shell"><div class="st6-card st6-muted">正在点亮 02 的社交共鸣星图…</div></div>';
    return;
  }
  if (ST6_STATE.error && !ST6_STATE.data) {
    st6DestroyEngine();
    host.innerHTML = `
      <div class="st6-shell">
        <div class="st6-card">
          <div class="st6-error">加载社交星图失败：${esc(ST6_STATE.error)}</div>
          <button type="button" class="btn primary" data-st6-action="refresh">重试</button>
        </div>
      </div>`;
    return;
  }

  const data = ST6_STATE.data || {};
  const stats = data.stats || {};
  const nodes = Array.isArray(data.constellation) ? data.constellation : [];
  if (!ST6_STATE.selectedUin && nodes.length) {
    ST6_STATE.selectedUin = String(nodes[0].uin);
  } else if (ST6_STATE.selectedUin && nodes.length && !nodes.some((n) => String(n.uin) === ST6_STATE.selectedUin)) {
    ST6_STATE.selectedUin = String(nodes[0].uin);
  }

  const existingCanvas = host.querySelector('#st6-canvas');
  const existingShell = host.querySelector('#st6-dossier-slot');
  if (existingShell && ((nodes.length > 0 && existingCanvas) || (!nodes.length && !existingCanvas))) {
    const syncEl = $('#st6-sync-pill');
    if (syncEl) syncEl.textContent = `最近同步 ${st6FmtTime(data.lastSyncAt)}`;
    const refBtn = $('#st6-refresh-btn');
    if (refBtn) {
      refBtn.disabled = ST6_STATE.refreshing;
      refBtn.innerHTML = `${iconSvg('refresh', { size: 15 })} ${ST6_STATE.refreshing ? '同步中…' : '刷新实时足迹'}`;
    }
    const errSlot = $('#st6-error-slot');
    if (errSlot) errSlot.innerHTML = ST6_STATE.error ? `<div class="st6-error-bar">${esc(ST6_STATE.error)}</div>` : '';
    const kpiSlot = $('#st6-kpis-slot');
    if (kpiSlot) kpiSlot.innerHTML = st6RenderKpis(stats);
    st6PatchDossier(nodes);
    const bridgesSlot = $('#st6-bridges-slot');
    if (bridgesSlot) bridgesSlot.innerHTML = st6RenderBridges(data.settings);
    const moodSlot = $('#st6-mood-slot');
    if (moodSlot) moodSlot.innerHTML = st6RenderMoodPanel(data);
    const pulseSlot = $('#st6-pulse-slot');
    if (pulseSlot) pulseSlot.innerHTML = st6RenderPulseStream(data);
    st6SyncEngine(nodes);
    return;
  }

  st6DestroyEngine();
  host.innerHTML = `
    <div class="st6-shell">
      <div class="st6-hero">
        <div class="st6-hero-copy">
          <div class="st6-eyebrow">${iconSvg('sparkles', { size: 15 })} Social Resonance Mesh · 六维社交拓补</div>
          <h2>社交星图 · 空间拓补舱</h2>
          <p>打通 QQ 聊天记忆、好友空间说说、评论往来、今日名片赞与海边小屋实时心境，让 02 真正活在连续的社交世界里。</p>
        </div>
        <div class="st6-hero-actions">
          <span class="st6-sync-pill" id="st6-sync-pill">最近同步 ${esc(st6FmtTime(data.lastSyncAt))}</span>
          <button type="button" class="btn primary st6-refresh-btn" id="st6-refresh-btn" data-st6-action="refresh" ${ST6_STATE.refreshing ? 'disabled' : ''}>
            ${iconSvg('refresh', { size: 15 })} ${ST6_STATE.refreshing ? '同步中…' : '刷新实时足迹'}
          </button>
        </div>
      </div>

      <div id="st6-error-slot">${ST6_STATE.error ? `<div class="st6-error-bar">${esc(ST6_STATE.error)}</div>` : ''}</div>

      <div class="st6-kpis" id="st6-kpis-slot">${st6RenderKpis(stats)}</div>

      <div class="st6-stage">
        <div class="st6-card st6-constellation-card">
          <div class="st6-card-head">
            <h3>3D 突触神经网络星图</h3>
            <span class="st6-pill">体积皮层连接 · 360° 自由轨迹球</span>
          </div>
          ${st6RenderConstellationStage(nodes)}
        </div>
        <div class="st6-side-stack">
          <div id="st6-dossier-slot">${st6RenderDossier(nodes, ST6_STATE.selectedUin)}</div>
          <div id="st6-bridges-slot">${st6RenderBridges(data.settings)}</div>
        </div>
      </div>

      <section class="st6-card st6-diary">
        <div class="st6-card-head"><h3>视觉日记</h3>
          <button type="button" class="btn btn-small" data-st6-diary="">查看最近截图</button></div>
        <div class="st6-muted">仅保留最近 24 小时的本地截图，最多 40 张。</div>
        <div class="st6-diary-search" hidden>
          <input type="search" aria-label="搜索截图标题或关键词" placeholder="搜索标题或关键词" maxlength="100" autocomplete="off">
          <button type="button" class="btn btn-small" data-diary-clear>清空</button>
          <output class="st6-muted"></output>
        </div>
        <div class="st6-diary-list"></div>
        <div class="st6-diary-preview" aria-live="polite"></div>
      </section>
      <div class="st6-grid">
        <div id="st6-mood-slot">${st6RenderMoodPanel(data)}</div>
        <div id="st6-pulse-slot">${st6RenderPulseStream(data)}</div>
      </div>
    </div>`;

  st6SyncEngine(nodes);
}

async function st6ToggleBridge(key, checked) {
  ST6_STATE.savingKey = key;
  ST6_STATE.error = '';
  st6Render();
  try {
    const res = await api('/api/social-topology/config', {
      method: 'POST',
      body: JSON.stringify({ [key]: checked })
    });
    if (ST6_STATE.data && res?.settings) {
      ST6_STATE.data.settings = res.settings;
    }
  } catch (error) {
    ST6_STATE.error = String(error?.message || error);
  } finally {
    ST6_STATE.savingKey = '';
    st6Render();
  }
}

async function st6RefreshNow() {
  if (ST6_STATE.refreshing) return;
  const seq = ++ST6_STATE.reqSeq;
  ST6_STATE.refreshing = true;
  ST6_STATE.error = '';
  st6Render();
  let ok = false;
  try {
    const data = await api('/api/social-topology/refresh', { method: 'POST', body: '{}' });
    if (seq !== ST6_STATE.reqSeq) return;
    ST6_STATE.data = data;
    ok = true;
  } catch (error) {
    if (seq !== ST6_STATE.reqSeq) return;
    ST6_STATE.error = String(error?.message || error);
  } finally {
    if (seq === ST6_STATE.reqSeq) {
      ST6_STATE.refreshing = false;
      st6Render();
      if (ok) ST6_STATE.engine?.triggerPulseBurst();
    }
  }
}

function st6SetImmersive(flag) {
  const next = Boolean(flag);
  if (next === ST6_STATE.immersive) return;
  if (typeof document !== 'undefined' && document.body) {
    if (next) {
      ST6_STATE.prevBodyOverflow = document.body.style.overflow || '';
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = ST6_STATE.prevBodyOverflow;
    }
  }
  ST6_STATE.immersive = next;
  st6SyncHudState(ST6_STATE.data?.constellation || []);
  st6UpdateHoverTip(null);
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => ST6_STATE.engine?.resize());
  } else {
    ST6_STATE.engine?.resize();
  }
}

function st6HandleMapControl(action, btn) {
  const eng = ST6_STATE.engine;
  if (action === 'zoom-in') {
    eng?.zoomBy(0.18);
  } else if (action === 'zoom-out') {
    eng?.zoomBy(-0.18);
  } else if (action === 'reset') {
    eng?.resetView();
  } else if (action === 'orbit') {
    if (eng) {
      ST6_STATE.autoOrbit = eng.toggleAutoOrbit();
    } else {
      ST6_STATE.autoOrbit = !ST6_STATE.autoOrbit;
    }
    st6SyncHudState(ST6_STATE.data?.constellation || []);
  } else if (action === 'pulse') {
    eng?.triggerPulseBurst();
    if (btn) {
      btn.classList.remove('is-firing');
      void btn.offsetWidth;
      btn.classList.add('is-firing');
      clearTimeout(ST6_STATE.pulseTimer);
      ST6_STATE.pulseTimer = setTimeout(() => btn.classList.remove('is-firing'), 650);
    }
  } else if (action === 'immersive') {
    st6SetImmersive(!ST6_STATE.immersive);
  }
}

// 每次刷新只保留本面板的元数据，按需读取选中的单张截图。
function st6FilterDiary(panel, items) {
  const search = panel.querySelector('.st6-diary-search');
  const input = search.querySelector('input');
  const list = panel.querySelector('.st6-diary-list');
  const normalize = (v) => v.normalize('NFKC').toLowerCase();
  const terms = normalize(input.value).trim().split(/\s+/u).filter(Boolean);
  const hits = items.filter((m) => {
    const text = normalize([m.title || '网页实况', ...m.terms].join(' '));
    return terms.every((term) => text.includes(term));
  });
  search.querySelector('output').textContent = hits.length + ' / ' + items.length + ' 张';
  list.innerHTML = hits.map((m) => '<button type="button" class="btn btn-small" data-st6-diary="' + esc(m.id) + '">'
    + esc(st6FmtTime(m.at)) + ' · ' + esc(m.title || '网页实况') + '</button>').join('');
  list.scrollLeft = 0;
  if (hits.length) return st6LoadDiary(panel, hits[0].id);
  // 无匹配时也必须令上一次在途的预览失效。
  panel.dataset.request = String(Number(panel.dataset.request || 0) + 1);
  panel.querySelector('.st6-diary-preview').textContent = items.length ? '没有匹配的截图' : '暂时没有截图';
}

async function st6LoadDiary(panel, id) {
  const list = panel.querySelector('.st6-diary-list');
  const preview = panel.querySelector('.st6-diary-preview');
  const search = panel.querySelector('.st6-diary-search');
  if (!id) {
    list.replaceChildren();
    search.hidden = true;
    search.oninput = search.onclick = null;
  } else {
    for (const btn of list.children) btn.setAttribute('aria-pressed', String(btn.dataset.st6Diary === id));
  }
  const seq = String(Number(panel.dataset.request || 0) + 1);
  panel.dataset.request = seq;
  preview.textContent = '正在读取…';
  try {
    const { items } = await api('/api/social-topology/diary', { method: 'POST', body: JSON.stringify({ id }) });
    if (panel.dataset.request !== seq) return;
    if (!id) {
      const input = search.querySelector('input');
      search.hidden = !items.length;
      search.oninput = () => st6FilterDiary(panel, items);
      search.onclick = (event) => {
        if (!event.target.closest('[data-diary-clear]')) return;
        input.value = '';
        input.focus();
        st6FilterDiary(panel, items);
      };
      return st6FilterDiary(panel, items);
    }
    const item = items[0];
    if (!item) { preview.textContent = id ? '截图已过期' : '暂时没有截图'; return; }
    const img = document.createElement('img');
    img.alt = item.title || '截图';
    img.src = item.image;
    const caption = document.createElement('p');
    const sources = {
      subtitle: '有邻近字幕', local: '已在本机转写', disabled: '无邻近字幕，本机转写未就绪',
      quota: '本小时转写额度已用完', silent: '未识别到语音', timeout: '转写超时', unavailable: '音轨不可用'
    };
    caption.textContent = [item.title, item.seekSec != null ? '第 ' + item.seekSec + ' 秒' : '',
      item.sampled > 1 ? '从 ' + item.sampled + ' 帧中精选' : '', sources[item.mediaSource], ...item.terms].filter(Boolean).join(' · ');
    preview.replaceChildren(img, caption);
  } catch {
    if (panel.dataset.request === seq) preview.textContent = '无法读取截图，请重新加载';
  }
}

function st6BindEvents(host) {
  if (!host || ST6_STATE.boundHost === host) return;
  if (ST6_STATE.abortCtrl) {
    try { ST6_STATE.abortCtrl.abort(); } catch { /* ignore */ }
  }
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const opt = ac ? { signal: ac.signal } : undefined;
  ST6_STATE.boundHost = host;
  ST6_STATE.abortCtrl = ac;

  host.addEventListener('click', (e) => {
    const target = e.target?.closest ? e.target : null;
    if (!target) return;

    const diary = target.closest('[data-st6-diary]');
    if (diary) {
      st6LoadDiary(diary.closest('.st6-diary'), diary.dataset.st6Diary);
      return;
    }
    const filterBtn = target.closest('[data-st6-filter]');
    if (filterBtn) {
      ST6_STATE.filterChannel = String(filterBtn.getAttribute('data-st6-filter') || 'all');
      ST6_STATE.engine?.setFilter(ST6_STATE.filterChannel);
      ST6_STATE.timeline?.update(ST6_STATE.data?.timeline, ST6_STATE.filterChannel);
      st6SyncHudState(ST6_STATE.data?.constellation || []);
      return;
    }

    const mapBtn = target.closest('[data-st6-map]');
    if (mapBtn) {
      st6HandleMapControl(String(mapBtn.getAttribute('data-st6-map') || ''), mapBtn);
      return;
    }

    const star = target.closest('[data-st6-uin]');
    if (star) {
      const uin = String(star.getAttribute('data-st6-uin') || '');
      ST6_STATE.selectedUin = uin;
      ST6_STATE.engine?.focusNode(uin);
      st6PatchDossier(ST6_STATE.data?.constellation || []);
      return;
    }

    const tabBtn = target.closest('[data-st6-feed]');
    if (tabBtn) {
      ST6_STATE.feedTab = String(tabBtn.getAttribute('data-st6-feed') || 'all');
      const pulseSlot = $('#st6-pulse-slot');
      if (pulseSlot && ST6_STATE.data) {
        pulseSlot.innerHTML = st6RenderPulseStream(ST6_STATE.data);
      } else {
        st6Render();
      }
      return;
    }

    const actBtn = target.closest('[data-st6-action="refresh"]');
    if (actBtn) {
      st6RefreshNow();
    }
  }, opt);

  host.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const star = e.target?.closest ? e.target.closest('[data-st6-uin]') : null;
    if (!star) return;
    e.preventDefault();
    const uin = String(star.getAttribute('data-st6-uin') || '');
    ST6_STATE.selectedUin = uin;
    ST6_STATE.engine?.focusNode(uin);
    st6PatchDossier(ST6_STATE.data?.constellation || []);
  }, opt);

  host.addEventListener('change', (e) => {
    const input = e.target?.closest ? e.target.closest('[data-st6-toggle]') : null;
    if (!input) return;
    const key = String(input.getAttribute('data-st6-toggle') || '');
    if (key) st6ToggleBridge(key, Boolean(input.checked));
  }, opt);

  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && ST6_STATE.immersive) {
        st6SetImmersive(false);
      }
    }, opt);
  }
}

async function loadSocialTopologyPage() {
  const seq = ++ST6_STATE.reqSeq;
  ST6_STATE.loading = true;
  ST6_STATE.error = '';
  st6Render();
  try {
    const data = await api('/api/social-topology/status');
    if (seq !== ST6_STATE.reqSeq) return;
    ST6_STATE.data = data;
  } catch (error) {
    if (seq !== ST6_STATE.reqSeq) return;
    ST6_STATE.error = String(error?.message || error);
  } finally {
    if (seq === ST6_STATE.reqSeq) {
      ST6_STATE.loading = false;
      st6Render();
    }
  }
}

export { loadSocialTopologyPage };
