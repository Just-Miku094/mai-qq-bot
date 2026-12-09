// 社交星图 · 空间拓补舱（2026-12-10）：
//   ① 交互式 SVG 关系共鸣星图（中心 02 + 多维好友星轨：聊天记忆 / 空间互动 / 名片互赞 / 跨界回响）；
//   ② 四大神经桥接实时开关（Memory⇄Qzone、空间→私聊回响、说说→签名微漂移、海边小屋心境）；
//   ③ 海边小屋实时氛围 + 02 近期说说与签名漂移史 + 四维社交脉冲流。
// 注意：全部顶层标识符统一以 ST6_ / st6 开头（除导出入口 loadSocialTopologyPage），避免共享 vm 沙箱命名冲突。
'use strict';

import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';
import { iconSvg } from '../core/icons.js';

const ST6_STATE = {
  data: null,
  loading: false,
  refreshing: false,
  savingKey: '',
  error: '',
  selectedUin: '',
  feedTab: 'all',
  bound: false
};

const ST6_CHANNEL_META = {
  chat: { label: '聊天记忆', color: '#38bdf8' },
  qzone: { label: '空间互动', color: '#fb7185' },
  like: { label: '名片互赞', color: '#fbbf24' },
  echo: { label: '跨界回响', color: '#c084fc' }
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

function st6NodePos(index, total) {
  const cx = 280;
  const cy = 200;
  const ring = index < 5 ? 0 : (index < 12 ? 1 : 2);
  const ringCount = ring === 0 ? Math.min(5, total) : (ring === 1 ? Math.min(7, Math.max(1, total - 5)) : Math.max(1, total - 12));
  const ringIdx = ring === 0 ? index : (ring === 1 ? index - 5 : index - 12);
  const rx = ring === 0 ? 104 : (ring === 1 ? 176 : 236);
  const ry = ring === 0 ? 78 : (ring === 1 ? 132 : 166);
  const offset = ring === 0 ? -Math.PI / 2 : (ring === 1 ? -Math.PI / 2 + 0.42 : -Math.PI / 2 + 0.18);
  const angle = offset + (ringIdx / Math.max(1, ringCount)) * Math.PI * 2;
  return {
    x: Math.round(cx + Math.cos(angle) * rx),
    y: Math.round(cy + Math.sin(angle) * ry),
    ring
  };
}

function st6RenderConstellation(nodes, selectedUin) {
  const cx = 280;
  const cy = 200;
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) {
    return `
      <div class="st6-empty-sky">
        <div class="st6-empty-orb">02</div>
        <div class="st6-empty-title">星图正在收集首批跨维信号</div>
        <div class="st6-empty-sub">点击右上角「刷新实时足迹」，或等待下一轮空间互动与聊天记忆写入即可点亮星轨。</div>
      </div>`;
  }

  const beams = [];
  const stars = [];

  list.forEach((node, idx) => {
    const pos = st6NodePos(idx, list.length);
    const active = String(node.uin) === String(selectedUin);
    const radius = Math.max(9, Math.min(20, Math.round(8 + (Number(node.totalScore) || 10) * 0.11)));
    const primaryColor = node.channels?.includes('echo')
      ? ST6_CHANNEL_META.echo.color
      : (node.channels?.includes('qzone')
        ? ST6_CHANNEL_META.qzone.color
        : (node.channels?.includes('like') ? ST6_CHANNEL_META.like.color : ST6_CHANNEL_META.chat.color));
    const opacity = active ? 0.85 : Math.max(0.18, Math.min(0.58, (Number(node.totalScore) || 15) / 130));
    const midX = Math.round((cx + pos.x) / 2 + (pos.y - cy) * 0.1);
    const midY = Math.round((cy + pos.y) / 2 - (pos.x - cx) * 0.08);
    beams.push(
      `<path class="st6-beam${active ? ' active' : ''}" d="M ${cx} ${cy} Q ${midX} ${midY} ${pos.x} ${pos.y}" `
      + `stroke="${primaryColor}" stroke-opacity="${opacity.toFixed(2)}" stroke-width="${active ? 2.4 : 1.35}" fill="none" />`
    );

    const chDots = (node.channels || []).map((ch, cIdx) => {
      const a = -Math.PI / 4 + cIdx * 0.9;
      const dx = Math.round(pos.x + Math.cos(a) * (radius + 5));
      const dy = Math.round(pos.y + Math.sin(a) * (radius + 5));
      const col = ST6_CHANNEL_META[ch]?.color || '#94a3b8';
      return `<circle cx="${dx}" cy="${dy}" r="2.7" fill="${col}" />`;
    }).join('');

    const label = esc(String(node.name || '好友').slice(0, 7));
    stars.push(
      `<g class="st6-star${active ? ' active' : ''}" data-st6-uin="${esc(node.uin)}" role="button" tabindex="0" aria-label="${esc(node.name)} 共鸣分 ${Number(node.totalScore) || 0}">`
      + (active ? `<circle class="st6-star-select" cx="${pos.x}" cy="${pos.y}" r="${radius + 9}" fill="none" stroke="${primaryColor}" stroke-width="1.6" stroke-dasharray="4 3" />` : '')
      + `<circle cx="${pos.x}" cy="${pos.y}" r="${radius + 4}" fill="${primaryColor}" fill-opacity="${active ? '0.26' : '0.13'}" />`
      + `<circle cx="${pos.x}" cy="${pos.y}" r="${radius}" fill="${primaryColor}" fill-opacity="0.88" stroke="#ffffff" stroke-opacity="0.7" stroke-width="1.2" />`
      + chDots
      + `<text class="st6-star-score" x="${pos.x}" y="${pos.y + 3.5}" text-anchor="middle">${Number(node.totalScore) || 0}</text>`
      + `<text class="st6-star-name" x="${pos.x}" y="${pos.y + radius + 15}" text-anchor="middle">${node.isAdmin ? '★ ' : ''}${label}</text>`
      + `</g>`
    );
  });

  return `
    <div class="st6-svg-wrap">
      <svg class="st6-svg" viewBox="0 0 560 400" role="img" aria-label="02 多维社交共鸣星图">
        <defs>
          <radialGradient id="st6CoreGlow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#fb7185" stop-opacity="0.42" />
            <stop offset="55%" stop-color="#c084fc" stop-opacity="0.16" />
            <stop offset="100%" stop-color="#38bdf8" stop-opacity="0" />
          </radialGradient>
        </defs>
        <ellipse cx="${cx}" cy="${cy}" rx="236" ry="166" class="st6-orbit st6-orbit-3" />
        <ellipse cx="${cx}" cy="${cy}" rx="176" ry="132" class="st6-orbit st6-orbit-2" />
        <ellipse cx="${cx}" cy="${cy}" rx="104" ry="78" class="st6-orbit st6-orbit-1" />
        <circle cx="${cx}" cy="${cy}" r="64" fill="url(#st6CoreGlow)" />
        ${beams.join('')}
        ${stars.join('')}
        <g class="st6-core-node">
          <circle class="st6-core-pulse" cx="${cx}" cy="${cy}" r="31" fill="none" stroke="#fb7185" stroke-opacity="0.45" stroke-width="1.5" />
          <circle cx="${cx}" cy="${cy}" r="24" fill="#fb7185" stroke="#ffffff" stroke-width="2" />
          <text class="st6-core-title" x="${cx}" y="${cy + 1}" text-anchor="middle">02</text>
          <text class="st6-core-sub" x="${cx}" y="${cy + 13}" text-anchor="middle">RESONANCE</text>
        </g>
      </svg>
    </div>
    <div class="st6-legend">
      ${Object.entries(ST6_CHANNEL_META).map(([, m]) => (
        `<span class="st6-legend-item"><i style="background:${m.color}"></i>${esc(m.label)}</span>`
      )).join('')}
    </div>`;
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

  const chips = list.slice(0, 8).map((n) => (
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
              <div class="st6-bar-track"><div class="st6-bar-fill" style="width:${pct}%;background:${b.col}"></div></div>
              <span class="st6-bar-num">${b.val}/${b.max}</span>
            </div>`;
        }).join('')}
      </div>
      <ul class="st6-ev-list">${events}</ul>
    </div>`;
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
    host.innerHTML = '<div class="st6-shell"><div class="st6-card st6-muted">正在点亮 02 的社交共鸣星图…</div></div>';
    return;
  }
  if (ST6_STATE.error && !ST6_STATE.data) {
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

  host.innerHTML = `
    <div class="st6-shell">
      <div class="st6-hero">
        <div class="st6-hero-copy">
          <div class="st6-eyebrow">${iconSvg('sparkles', { size: 15 })} Social Resonance Mesh · 六维社交拓补</div>
          <h2>社交星图 · 空间拓补舱</h2>
          <p>打通 QQ 聊天记忆、好友空间说说、评论往来、今日名片赞与海边小屋实时心境，让 02 真正活在连续的社交世界里。</p>
        </div>
        <div class="st6-hero-actions">
          <span class="st6-sync-pill">最近同步 ${esc(st6FmtTime(data.lastSyncAt))}</span>
          <button type="button" class="btn primary st6-refresh-btn" data-st6-action="refresh" ${ST6_STATE.refreshing ? 'disabled' : ''}>
            ${iconSvg('refresh', { size: 15 })} ${ST6_STATE.refreshing ? '同步中…' : '刷新实时足迹'}
          </button>
        </div>
      </div>

      ${ST6_STATE.error ? `<div class="st6-error-bar">${esc(ST6_STATE.error)}</div>` : ''}

      <div class="st6-kpis">
        <div class="st6-kpi"><span>星图共振节点</span><b>${Number(stats.constellationNodes) || 0}</b><i>多维融合关系网</i></div>
        <div class="st6-kpi"><span>空间动态脉冲</span><b>${Number(stats.feedPulses) || 0}</b><i>评论往来 ${Number(stats.commentThreads) || 0} 条</i></div>
        <div class="st6-kpi"><span>今日名片互赞</span><b>${Number(stats.profileLikesToday) || 0}</b><i>自动回赞闭环</i></div>
        <div class="st6-kpi"><span>跨界私聊回响</span><b>${Number(stats.echoesTotal) || 0}</b><i>签名漂移 ${Number(stats.signaturesTotal) || 0} 次</i></div>
      </div>

      <div class="st6-stage">
        <div class="st6-card st6-constellation-card">
          <div class="st6-card-head">
            <h3>多维关系共鸣星图</h3>
            <span class="st6-pill">点击星辰查看多维档案</span>
          </div>
          ${st6RenderConstellation(nodes, ST6_STATE.selectedUin)}
        </div>
        <div class="st6-side-stack">
          ${st6RenderDossier(nodes, ST6_STATE.selectedUin)}
          ${st6RenderBridges(data.settings)}
        </div>
      </div>

      <div class="st6-grid">
        ${st6RenderMoodPanel(data)}
        ${st6RenderPulseStream(data)}
      </div>
    </div>`;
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
  ST6_STATE.refreshing = true;
  ST6_STATE.error = '';
  st6Render();
  try {
    const data = await api('/api/social-topology/refresh', { method: 'POST', body: '{}' });
    ST6_STATE.data = data;
  } catch (error) {
    ST6_STATE.error = String(error?.message || error);
  } finally {
    ST6_STATE.refreshing = false;
    st6Render();
  }
}

function st6BindEvents(host) {
  if (ST6_STATE.bound || !host) return;
  ST6_STATE.bound = true;

  host.addEventListener('click', (e) => {
    const target = e.target?.closest ? e.target : null;
    if (!target) return;
    const star = target.closest('[data-st6-uin]');
    if (star) {
      ST6_STATE.selectedUin = String(star.getAttribute('data-st6-uin') || '');
      st6Render();
      return;
    }
    const tabBtn = target.closest('[data-st6-feed]');
    if (tabBtn) {
      ST6_STATE.feedTab = String(tabBtn.getAttribute('data-st6-feed') || 'all');
      st6Render();
      return;
    }
    const actBtn = target.closest('[data-st6-action="refresh"]');
    if (actBtn) {
      st6RefreshNow();
    }
  });

  host.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const star = e.target?.closest ? e.target.closest('[data-st6-uin]') : null;
    if (!star) return;
    e.preventDefault();
    ST6_STATE.selectedUin = String(star.getAttribute('data-st6-uin') || '');
    st6Render();
  });

  host.addEventListener('change', (e) => {
    const input = e.target?.closest ? e.target.closest('[data-st6-toggle]') : null;
    if (!input) return;
    const key = String(input.getAttribute('data-st6-toggle') || '');
    if (key) st6ToggleBridge(key, Boolean(input.checked));
  });
}

async function loadSocialTopologyPage() {
  ST6_STATE.loading = true;
  ST6_STATE.error = '';
  st6Render();
  try {
    const data = await api('/api/social-topology/status');
    ST6_STATE.data = data;
  } catch (error) {
    ST6_STATE.error = String(error?.message || error);
  } finally {
    ST6_STATE.loading = false;
    st6Render();
  }
}

export { loadSocialTopologyPage };
