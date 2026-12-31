'use strict';

// MaiBot 融合功能的控制台入口（心流 / 表达与黑话学习 / 事实核验 / ACP 通道）。
// 沿用 relationship-pilot.js 的做法：设置页每次重绘都会重建 DOM，这里用 MutationObserver 补插卡片；
// 保存串行排队、先同步抓草稿再异步落盘；定时刷新不覆盖正在编辑的输入框。

import { ACP_MODELS, bindDailyWriter, dailyWriterFields, dailyWriterPatch } from './core/daily-writer.js';
import { api } from './core/api.js';
import { acceptQuota, quotaResetLabel, quotaSyncInfo, refreshProQuota } from './core/pro-quota.js';
import { QARegistry } from './core/registry.js';
import { state } from './core/state.js';
import { esc } from './core/dom.js';
import { bindInlineConfirm, setStatusLabel } from './core/dom-util.js';

(function maibotPanel() {
  const DRIFT_LEVELS = [['subtle', '轻微'], ['active', '活跃联想'], ['scattered', '明显发散'], ['wild', '强烈跳跃']];
  const ANCHOR_POLICIES = [['strict', '严格回钩'], ['balanced', '自然回钩'], ['loose', '宽松关联']];
  const REACTION_STYLES = [['reserved', '少量短反应'], ['natural', '自然短反应'], ['snappy', '干脆接梗']];
  const ACP_ARGS = ['acp', '--include-default-customizations=false', '--disable-telemetry'];

  let timer = null;
  let rendering = false;
  let refreshTimer = null;
  let saveQueue = Promise.resolve();

  const clamp = (value, min, max, fallback) => Math.min(
    max,
    Math.max(min, Number.isFinite(Number(value)) ? Number(value) : fallback)
  );

  const options = (list, current) => list
    .map(([value, label]) => `<option value="${esc(value)}" ${value === current ? 'selected' : ''}>${esc(label)}</option>`)
    .join('');

  const fmtTime = (ms) => {
    const n = Number(ms) || 0;
    if (!n) return '—';
    try { return new Date(n).toLocaleString('zh-CN', { hour12: false }); } catch { return '—'; }
  };

  // 输入框正在被编辑（有焦点或用户改过未保存）时，刷新不去覆盖它。
  function guard(row) {
    row.addEventListener('input', () => { row.dataset.dirty = '1'; });
    row.addEventListener('change', () => { row.dataset.dirty = '1'; });
  }
  const editing = (row) => row.dataset.dirty === '1' || row.contains(document.activeElement);

  function queue(task) {
    saveQueue = saveQueue.then(task, task);
    return saveQueue;
  }

  // ─────────────── ACP 通道卡片（模型 API 分区） ───────────────

  function proTurboBoxHtml(status) {
    const pt = status?.proTurbo || {};
    const q = pt.quota || {};
    const sync = quotaSyncInfo(q, pt.acpHold);
    const r = pt.router || {};
    const wp = pt.warmPool || {};
    const disk = pt.disk || {};
    const sp = status?.acp?.sessionPool || {};
    const tierBadge = q.tierName ? esc(q.tierName) : 'Antigravity';
    const paceLabel = q.pace?.label ? `${esc(q.pace.label)}（${Number(q.pace.quotaMult) || 1}×）` : '等待配额遥测';
    const wk = q.weekly || {};
    const bar = (name, tank, tone, customNote = '', shieldMark = false) => {
      if (!tank || tank.remainingPct == null) {
        return `<div class="quota-tank"><div class="hint">${esc(name)}：暂未获取</div></div>`;
      }
      const pct = Math.max(0, Math.min(100, Number(tank.remainingPct) || 0));
      const resetNote = customNote || quotaResetLabel(tank);
      return `<div class="quota-tank">
        <div class="quota-label"><span>${esc(name)}</span><b>${pct.toFixed(1)}%</b></div>
        <div class="quota-track">
          <div class="quota-fill" data-meter-pct="${pct}" data-tank="${tone}"></div>
          ${shieldMark ? '<div title="22% 周应急护盾线" class="quota-reserve"></div>' : ''}
        </div>
        <div class="hint u-mt-4">${esc(resetNote)}</div>
      </div>`;
    };
    const gWkOfficial = wk.gemini?.source === 'google_official' && wk.gemini.remainingPct != null;
    const gWkNote = wk.gemini
      ? (gWkOfficial
        ? `${quotaResetLabel(wk.gemini)}${wk.gemini.weekElapsedPct == null ? '' : ` · 周进度 ${Number(wk.gemini.weekElapsedPct).toFixed(1)}%`} · 已用 ${Number(wk.gemini.usedPct || 0).toFixed(1)}% · ${wk.gemini.paceLabel || '官方周限额'}`
        : `未返回官方周桶 · 近 7 天观测燃耗 ${Number(wk.gemini.burned7dTanks || 0).toFixed(2)} 罐（${Number(wk.gemini.burned7dPct || 0).toFixed(1)}%）`)
      : '';
    const cWkNote = wk.claude
      ? `${quotaResetLabel(wk.claude)}${wk.claude.weekElapsedPct == null ? '' : ` · 周进度 ${Number(wk.claude.weekElapsedPct).toFixed(1)}%`} · 已用 ${Number(wk.claude.usedPct || 0).toFixed(1)}% · ${wk.claude.paceLabel || '周余量充沛'}`
      : '';
    const mib = Number.isFinite(Number(disk.ephemeralMiB)) ? `${Number(disk.ephemeralMiB).toFixed(1)} MiB` : '—';
    return `
      <div id="maibot-pro-turbo-box" class="quota-overview">
        <div class="quota-header">
          <strong class="quota-name">双擎星涡 · ${tierBadge} 双周期算力调度舱（5h × 7d）</strong>
          <span class="hint">${sync.warning ? '上次记录' : '活力档位'} · ${paceLabel}</span>
        </div>
        <div class="hint pc7-sync${sync.warning ? ' is-warning' : ''}" role="status" aria-atomic="true">${esc(sync.text)}</div>
        <div class="quota-grid">
          ${bar('Gemini 4 主油箱 · 5h', q.gemini, 'gemini')}
          ${bar(gWkOfficial ? 'Gemini 4 · 官方总周限额' : 'Gemini 4 周视界 · 本地观测', wk.gemini, 'gemini-week', gWkNote, gWkOfficial)}
          ${bar('Claude 5.5 副油箱 · 5h', q.claude, 'claude')}
          ${bar('Claude & GPT · 官方总周限额', wk.claude, 'claude-week', cWkNote, true)}
        </div>
        <div class="hint quota-note">
          温驻进程池：${wp.activeSlot ? '热机待命中' : '休眠 0MB'}（命中 ${Number(wp.warmHits) || 0} / 冷启 ${Number(wp.coldSpawns) || 0}） ·
          四阶分流：主对话 H ${Number(r.chatHydrogen) || 0} / 空间 C ${Number(r.qzoneCarbon) || 0} / 副油箱后台 ${Number(r.judgeClaudeTank) || 0} / Neon ${Number(r.judgeNeon) || 0}${Number(r.failoverClaude) ? ` / 兜底切源 ${Number(r.failoverClaude)}` : ''} ·
          92k 防膨胀换窗 ${Number(sp.evictedHardHeavy) || 0} 次 ·
          ACP 缓存占用 ${esc(mib)}
        </div>
        <div class="settings-actions u-mt-8">
          ${pt.acpHold && !pt.acpHold.retryAt ? `<button type="button" class="btn btn-small" id="maibot-acp-resume" data-paused-at="${Number(pt.acpHold.pausedAt)}">已处理，恢复 ACP</button>` : ''}
          <button type="button" class="btn btn-small" id="maibot-pro-refresh"${sync.blocked ? ' disabled' : ''}${sync.busy ? ' aria-disabled="true" aria-busy="true"' : ''}>${sync.busy ? '同步中…' : '刷新真实配额'}</button>
          <button type="button" class="btn btn-small" id="maibot-pro-prune">清理过期 ACP 缓存</button>
          <span class="muted" id="maibot-pro-note"></span>
        </div>
      </div>`;
  }


  // ─────────────── 心智分流配线台（Cognitive Patch Bay） ───────────────

  const PB_MODEL_META = {
    'gemini-helium': { label: '氦猫 Helium', tone: 'helium' },
    'gemini-4-neon': { label: '奶猫 Neon', tone: 'neon' },
    'gemini-4-carbon': { label: '碳猫 Carbon', tone: 'carbon' },
    'gemini-4-hydrogen': { label: '氢猫 Hydrogen', tone: 'hydrogen' },
    'claude-sonnet-5-5': { label: 'Claude 5.5 副油箱', tone: 'claude' },
    'claude-opus-5-5': { label: 'Claude Opus 副油箱', tone: 'claude' }
  };

  const PB_PRESETS = [
    {
      id: 'helium-only',
      label: '纯氦续航',
      desc: '全链路 Helium Low，拉长周额度',
      primary: 'gemini-helium',
      ambientGroupHelium: false,
      conserveModel: 'gemini-helium',
      qzoneModel: 'gemini-helium',
      judgeClaudeModel: 'claude-sonnet-5-5',
      judgeNeonModel: 'gemini-helium',
      thinking: { default: 'low', chat: 'low', write: 'low', judge: 'low' }
    },
    {
      id: 'neon-helium-duo',
      label: '奶氦双擎',
      desc: '私聊直呼 Neon Low · 群水群自动切 Helium',
      primary: 'gemini-4-neon',
      ambientGroupHelium: true,
      conserveModel: 'gemini-helium',
      qzoneModel: 'gemini-helium',
      judgeClaudeModel: 'claude-sonnet-5-5',
      judgeNeonModel: 'gemini-4-neon',
      thinking: { default: 'low', chat: 'low', write: 'low', judge: 'low' }
    },
    {
      id: 'hydrogen-full',
      label: '氢猫满血',
      desc: 'Hydrogen Medium 主聊 · Carbon 空间 · Claude 后台',
      primary: 'gemini-4-hydrogen',
      ambientGroupHelium: false,
      conserveModel: 'gemini-helium',
      qzoneModel: 'gemini-4-carbon',
      judgeClaudeModel: 'claude-sonnet-5-5',
      judgeNeonModel: 'gemini-4-neon',
      thinking: { default: 'medium', chat: 'medium', write: 'medium', judge: 'low' }
    }
  ];

  function pbModelInfo(id) {
    const key = String(id || '').trim() || 'gemini-4-hydrogen';
    return PB_MODEL_META[key] || { label: key, tone: 'default' };
  }

  function pbReadSnapshot(status) {
    const apiCfg = state.config?.api || {};
    const acpCfg = apiCfg.acp && typeof apiCfg.acp === 'object' ? apiCfg.acp : {};
    const cr = acpCfg.cognitiveRouter && typeof acpCfg.cognitiveRouter === 'object' ? acpCfg.cognitiveRouter : {};
    const thinking = apiCfg.thinking && typeof apiCfg.thinking === 'object' ? apiCfg.thinking : {};
    const primary = String(acpCfg.model || status?.acp?.model || apiCfg.model || 'gemini-4-hydrogen').trim() || 'gemini-4-hydrogen';
    const ambientOn = cr.ambientGroupHelium === true;
    const conserveModel = String(cr.conserveModel || 'gemini-helium').trim() || 'gemini-helium';
    const qzoneModel = String(cr.qzoneModel || 'gemini-4-carbon').trim() || 'gemini-4-carbon';
    const judgeClaudeModel = String(cr.judgeClaudeModel || 'claude-sonnet-5-5').trim() || 'claude-sonnet-5-5';
    const judgeNeonModel = String(cr.judgeNeonModel || 'gemini-4-neon').trim() || 'gemini-4-neon';
    const r = status?.proTurbo?.router || {};
    const writer = state.config?.runtime?.dailyWriter;
    const tasks = [
      {
        id: 'chat',
        name: '私聊与直呼主对话',
        target: primary,
        fallback: '',
        inherited: false,
        effort: String(thinking.chat || thinking.default || 'medium'),
        hits: Number(r.chatHydrogen || 0) + Number(r.directPassthrough || 0)
      },
      {
        id: 'ambient',
        name: '群聊水群旁听分流',
        target: ambientOn ? conserveModel : primary,
        fallback: '',
        inherited: !ambientOn,
        effort: ambientOn ? '自动降档' : '跟随主对话',
        hits: Number(r.ambientGroupHelium || 0)
      },
      {
        id: 'write',
        name: writer?.error ? '每日动态 · 待确认' : '每日动态',
        target: writer?.error ? '待确认' : (writer?.model || primary),
        fallback: '',
        inherited: writer?.mode === 'follow',
        effort: writer?.error ? '请重新选择' : (writer?.thinking || '通道默认')
      },
      {
        id: 'qzone',
        name: 'QQ 空间互动决策',
        target: qzoneModel,
        fallback: '',
        inherited: qzoneModel === primary,
        effort: 'low',
        hits: Number(r.qzoneCarbon || 0)
      },
      {
        id: 'judge',
        name: '记忆与语感后台提炼',
        target: judgeClaudeModel,
        fallback: judgeNeonModel !== judgeClaudeModel ? judgeNeonModel : '',
        inherited: false,
        effort: String(thinking.judge || 'low'),
        hits: Number(r.judgeClaudeTank || 0) + Number(r.judgeNeon || 0)
      }
    ];
    const poolOrder = ['gemini-4-neon', 'gemini-helium', 'gemini-4-carbon', 'gemini-4-hydrogen', 'claude-sonnet-5-5'];
    const used = new Set();
    for (const t of tasks) {
      if (t.target) used.add(t.target);
      if (t.fallback) used.add(t.fallback);
    }
    const poolIds = [...poolOrder.filter((id) => used.has(id)), ...[...used].filter((id) => !poolOrder.includes(id))];
    const pools = poolIds.map((id) => {
      const info = pbModelInfo(id);
      const linked = tasks.filter((t) => t.target === id || t.fallback === id).length;
      return { id, label: info.label, tone: info.tone, linked };
    });
    const activePreset = PB_PRESETS.find((p) =>
      p.primary === primary
      && p.ambientGroupHelium === ambientOn
      && p.qzoneModel === qzoneModel
      && p.conserveModel === conserveModel
    )?.id || '';
    return { primary, ambientOn, conserveModel, qzoneModel, judgeClaudeModel, judgeNeonModel, thinking, tasks, pools, activePreset };
  }

  function patchBayHtml(status, selectedTaskId = '') {
    const snap = pbReadSnapshot(status);
    const presetBtns = PB_PRESETS.map((p) => `
      <button type="button" class="btn btn-small pb-preset-btn${snap.activePreset === p.id ? ' is-on' : ''}" data-pb-preset="${esc(p.id)}" title="${esc(p.desc)}">${esc(p.label)}</button>`).join('');
    const taskRows = snap.tasks.map((t) => {
      const info = pbModelInfo(t.target);
      const selected = selectedTaskId === t.id;
      return `
        <button type="button" class="pb-jack pb-task${selected ? ' is-selected' : ''}" data-pb-task="${esc(t.id)}" data-pb-target="${esc(t.target)}" data-pb-fallback="${esc(t.fallback)}" data-pb-inherited="${t.inherited ? '1' : '0'}" data-pb-tone="${esc(info.tone)}" aria-pressed="${selected}">
          <span class="pb-jack-main">
            <strong>${esc(t.name)}</strong>
            <small>${esc(info.label)} · ${esc(t.effort)}${t.hits ? ` · 命中 ${t.hits}` : ''}</small>
          </span>
          <span class="pb-socket" aria-hidden="true"></span>
        </button>`;
    }).join('');
    const poolRows = snap.pools.map((p) => `
      <div class="pb-jack pb-pool" data-pb-pool="${esc(p.id)}" data-pb-tone="${esc(p.tone)}" tabindex="0">
        <span class="pb-socket" aria-hidden="true"></span>
        <span class="pb-jack-main">
          <strong>${esc(p.label)}</strong>
          <small>${esc(p.id)} · ${p.linked} 路接入</small>
        </span>
      </div>`).join('');

    let quickBar = '';
    if (selectedTaskId) {
      const modelOptions = (val) => ACP_MODELS.map((m) => `<option value="${esc(m)}" ${m === val ? 'selected' : ''}>${esc(m)}</option>`).join('');
      const effortOptions = (val) => ['low', 'medium', 'high'].map((e) => `<option value="${e}" ${e === val ? 'selected' : ''}>${e}</option>`).join('');
      if (selectedTaskId === 'write') {
        quickBar = dailyWriterFields(state.config);
      } else if (selectedTaskId === 'chat') {
        const effKey = 'chat';
        const curEff = String(snap.thinking[effKey] || snap.thinking.default || 'medium');
        quickBar = `
          <div class="pb-quick-fields">
            <label class="field"><span>主对话模型</span><select id="pb-edit-primary">${modelOptions(snap.primary)}</select></label>
            <label class="field"><span>对话思考档位</span><select id="pb-edit-effort" data-effort-key="${effKey}">${effortOptions(curEff)}</select></label>
          </div>`;
      } else if (selectedTaskId === 'ambient') {
        quickBar = `
          <div class="pb-quick-fields">
            <label class="checkbox-row pb-inline-check"><input type="checkbox" id="pb-edit-ambient" ${snap.ambientOn ? 'checked' : ''} /><span>群聊水群自动切至省流模型（直呼/@/私聊仍走主模型）</span></label>
            <label class="field"><span>省流分流模型</span><select id="pb-edit-conserve">${modelOptions(snap.conserveModel)}</select></label>
          </div>`;
      } else if (selectedTaskId === 'qzone') {
        quickBar = `
          <div class="pb-quick-fields">
            <label class="field"><span>QQ 空间互动模型</span><select id="pb-edit-qzone">${modelOptions(snap.qzoneModel)}</select></label>
          </div>`;
      } else if (selectedTaskId === 'judge') {
        const curEff = String(snap.thinking.judge || 'low');
        quickBar = `
          <div class="pb-quick-fields">
            <label class="field"><span>优先副油箱模型</span><select id="pb-edit-judge-claude">${modelOptions(snap.judgeClaudeModel)}</select></label>
            <label class="field"><span>副油箱不足回落</span><select id="pb-edit-judge-neon">${modelOptions(snap.judgeNeonModel)}</select></label>
            <label class="field"><span>提炼思考档位</span><select id="pb-edit-effort" data-effort-key="judge">${effortOptions(curEff)}</select></label>
          </div>`;
      }
    }

    return `
      <div id="maibot-patchbay" class="maibot-patchbay" data-selected-task="${esc(selectedTaskId)}">
        <div class="pb-head">
          <div class="pb-title">
            <strong>心智分流配线台</strong>
            <span class="pb-meta">${snap.tasks.length} 路任务 · ${snap.pools.length} 个模型池 · 实线为独立分流 / 虚线为默认继承或兜底</span>
          </div>
          <div class="pb-presets">${presetBtns}</div>
        </div>
        <div class="pb-matrix">
          <div class="pb-tasks">${taskRows}</div>
          <div class="pb-cables-wrap" aria-hidden="true"><svg class="pb-cables" preserveAspectRatio="none"></svg></div>
          <div class="pb-pools">${poolRows}</div>
        </div>
        <div class="pb-quick-bar"${selectedTaskId ? '' : ' hidden'}>
          ${quickBar}
          <div class="pb-quick-actions">
            <button type="button" class="btn btn-small btn-primary" id="pb-apply-route">应用此路分流</button>
            <button type="button" class="btn btn-small" id="pb-close-route">收起</button>
          </div>
        </div>
        <div class="hint pb-note" id="maibot-patch-note" role="status" aria-live="polite"></div>
      </div>`;
  }

  function pbDrawCables(bay) {
    const matrix = bay?.querySelector('.pb-matrix');
    const svg = bay?.querySelector('svg.pb-cables');
    const wrap = bay?.querySelector('.pb-cables-wrap');
    if (!matrix || !svg || !wrap) return;
    const wRect = wrap.getBoundingClientRect();
    if (!wRect || wRect.width < 12 || wRect.height < 12) {
      svg.innerHTML = '';
      return;
    }
    const W = Math.round(wRect.width);
    const H = Math.round(wRect.height);
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const ns = 'http://www.w3.org/2000/svg';
    const frag = document.createDocumentFragment();
    const poolRects = new Map();
    bay.querySelectorAll('.pb-pool').forEach((el) => {
      const sock = el.querySelector('.pb-socket') || el;
      const r = sock.getBoundingClientRect();
      poolRects.set(el.dataset.pbPool || '', {
        x: W,
        y: r.top + r.height / 2 - wRect.top
      });
    });

    const addCurve = (taskId, poolId, tone, y1, y2, dashed) => {
      const midY = (y1 + y2) / 2;
      const sag = Math.abs(y1 - y2) < 18 ? 10 : 4;
      const cx1 = Math.round(W * 0.34);
      const cx2 = Math.round(W * 0.66);
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', `M 0 ${y1.toFixed(1)} C ${cx1} ${y1.toFixed(1)}, ${cx2} ${(midY + sag).toFixed(1)}, ${W} ${y2.toFixed(1)}`);
      path.setAttribute('class', `pb-cable pb-tone-${tone}${dashed ? ' pb-cable--dashed' : ''}`);
      path.dataset.pbTask = taskId;
      path.dataset.pbPool = poolId;
      frag.appendChild(path);
    };

    bay.querySelectorAll('.pb-task').forEach((el) => {
      const taskId = el.dataset.pbTask || '';
      const target = el.dataset.pbTarget || '';
      const fallback = el.dataset.pbFallback || '';
      const inherited = el.dataset.pbInherited === '1';
      const tone = el.dataset.pbTone || 'default';
      const sock = el.querySelector('.pb-socket') || el;
      const r = sock.getBoundingClientRect();
      const y1 = r.top + r.height / 2 - wRect.top;
      const dst = poolRects.get(target);
      if (dst) addCurve(taskId, target, tone, y1, dst.y, inherited);
      if (fallback && fallback !== target) {
        const fbDst = poolRects.get(fallback);
        if (fbDst) addCurve(taskId, fallback, pbModelInfo(fallback).tone, y1, fbDst.y, true);
      }
    });
    svg.replaceChildren(frag);
  }

  function pbSetHighlight(bay, { taskId = '', poolId = '' } = {}) {
    const matrix = bay?.querySelector('.pb-matrix');
    if (!matrix) return;
    const active = Boolean(taskId || poolId);
    matrix.dataset.pbHover = active ? '1' : '0';
    const litTasks = new Set();
    const litPools = new Set();
    bay.querySelectorAll('.pb-cable').forEach((c) => {
      const hit = (taskId && c.dataset.pbTask === taskId) || (poolId && c.dataset.pbPool === poolId);
      c.classList.toggle('is-lit', Boolean(hit));
      if (hit) {
        litTasks.add(c.dataset.pbTask);
        litPools.add(c.dataset.pbPool);
      }
    });
    bay.querySelectorAll('.pb-task').forEach((el) => {
      el.classList.toggle('is-lit', litTasks.has(el.dataset.pbTask));
    });
    bay.querySelectorAll('.pb-pool').forEach((el) => {
      el.classList.toggle('is-lit', litPools.has(el.dataset.pbPool));
    });
  }

  function bindPatchBay(card, statusRef) {
    let ro = null;
    let raf = 0;
    const scheduleDraw = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const bay = card.querySelector('#maibot-patchbay');
        if (bay) pbDrawCables(bay);
      });
    };

    const setBayNote = (text) => {
      const n = card.querySelector('#maibot-patch-note');
      if (n) n.textContent = text;
    };

    const persistRouterPatch = async (apiPatch, successMsg) => {
      setBayNote('热更新分流配置中…');
      try {
        const freshCfg = state.config;
        if (api.protection !== 'scoped-v1') throw new Error('请保留草稿并刷新后再试。');
        const curApi = freshCfg?.api || {};
        const curAcp = curApi.acp && typeof curApi.acp === 'object' ? curApi.acp : {};
        const curCr = curAcp.cognitiveRouter && typeof curAcp.cognitiveRouter === 'object' ? curAcp.cognitiveRouter : {};
        const curThinking = curApi.thinking && typeof curApi.thinking === 'object' ? curApi.thinking : {};
        const nextModel = apiPatch.primary || curAcp.model || curApi.model || 'gemini-4-hydrogen';
        const nextPatch = {
          api: {
            model: nextModel,
            ...(apiPatch.thinking ? { thinking: { ...curThinking, ...apiPatch.thinking } } : {}),
            acp: {
              ...curAcp,
              model: nextModel,
              cognitiveRouter: { ...curCr, enabled: true, ...(apiPatch.cognitiveRouter || {}) }
            }
          }
        };
        const saved = await api('/api/config', { configSnapshot: freshCfg, method: 'POST', body: JSON.stringify(nextPatch) });
        if (freshCfg !== state.config || !card.isConnected) return;
        if (saved?.config) state.config = saved.config;
        const modelInput = card.querySelector('#cfg-acp-model');
        if (modelInput) modelInput.value = nextModel;
        setStatusLabel('#model-label', `模型：${nextModel}`);
        mount('');
        setBayNote(successMsg);
      } catch (error) {
        setBayNote(`保存失败：${error?.message || error}`);
      }
    };

    const mount = (selectedTaskId = '') => {
      if (ro) { ro.disconnect(); ro = null; }
      const oldBay = card.querySelector('#maibot-patchbay');
      const html = patchBayHtml(statusRef.current, selectedTaskId);
      if (oldBay) {
        oldBay.outerHTML = html;
      }
      const bay = card.querySelector('#maibot-patchbay');
      if (!bay) return;
      bindDailyWriter(bay);

      // 预设按钮采用 2.8s 行内两步确认，防止误触切换线上主力路由
      bay.querySelectorAll('[data-pb-preset]').forEach((btn) => {
        const preset = PB_PRESETS.find((p) => p.id === btn.dataset.pbPreset);
        if (!preset) return;
        bindInlineConfirm(btn, {
          confirmLabel: `再点切至${preset.label}`,
          timeoutMs: 2800,
          shouldConfirm: () => !btn.classList.contains('is-on'),
          onConfirm: () => persistRouterPatch({
            primary: preset.primary,
            thinking: preset.thinking,
            cognitiveRouter: {
              ambientGroupHelium: preset.ambientGroupHelium,
              conserveModel: preset.conserveModel,
              qzoneModel: preset.qzoneModel,
              judgeClaudeModel: preset.judgeClaudeModel,
              judgeNeonModel: preset.judgeNeonModel
            }
          }, `已热切换为「${preset.label}」方案 ✓（无需重启）`)
        });
      });

      bay.querySelectorAll('.pb-task').forEach((el) => {
        el.addEventListener('pointerenter', () => pbSetHighlight(bay, { taskId: el.dataset.pbTask }));
        el.addEventListener('pointerleave', () => pbSetHighlight(bay, {}));
        el.addEventListener('focus', () => pbSetHighlight(bay, { taskId: el.dataset.pbTask }));
        el.addEventListener('blur', () => pbSetHighlight(bay, {}));
        el.addEventListener('click', () => {
          const id = el.dataset.pbTask || '';
          mount(selectedTaskId === id ? '' : id);
        });
      });

      bay.querySelectorAll('.pb-pool').forEach((el) => {
        el.addEventListener('pointerenter', () => pbSetHighlight(bay, { poolId: el.dataset.pbPool }));
        el.addEventListener('pointerleave', () => pbSetHighlight(bay, {}));
        el.addEventListener('focus', () => pbSetHighlight(bay, { poolId: el.dataset.pbPool }));
        el.addEventListener('blur', () => pbSetHighlight(bay, {}));
      });

      bay.querySelector('#pb-close-route')?.addEventListener('click', () => mount(''));
      bay.querySelector('#pb-apply-route')?.addEventListener('click', async () => {
        const curTask = bay.dataset.selectedTask || '';
        const effEl = bay.querySelector('#pb-edit-effort');
        const effKey = effEl?.dataset?.effortKey || '';
        const effVal = effEl?.value || '';
        const thinkingPatch = (effKey && effVal) ? { [effKey]: effVal } : null;
        if (curTask === 'write') {
          const writer = dailyWriterPatch(bay, true);
          if (!writer) return setBayNote('请刷新控制台后再设置每日动态');
          const button = bay.querySelector('#pb-apply-route');
          button.disabled = true;
          try {
            const saved = await api('/api/config', { method: 'POST', body: JSON.stringify({ dailyMoments: { writer } }) });
            state.config = saved.config;
            mount('');
            setBayNote(writer.mode === 'follow' ? '每日动态已跟随主对话模型' : '每日动态已独立设置，主对话不变');
          } catch (error) {
            setBayNote(`保存失败：${error?.message || error}`);
          } finally { button.disabled = false; }
        } else if (curTask === 'chat') {
          const primary = bay.querySelector('#pb-edit-primary')?.value || '';
          await persistRouterPatch({ primary, thinking: thinkingPatch }, '已热更新主对话模型与思考档位 ✓');
        } else if (curTask === 'ambient') {
          const ambientGroupHelium = bay.querySelector('#pb-edit-ambient')?.checked === true;
          const conserveModel = bay.querySelector('#pb-edit-conserve')?.value || 'gemini-helium';
          await persistRouterPatch({ cognitiveRouter: { ambientGroupHelium, conserveModel } }, '已热更新群水群分流策略 ✓');
        } else if (curTask === 'qzone') {
          const qzoneModel = bay.querySelector('#pb-edit-qzone')?.value || 'gemini-4-carbon';
          await persistRouterPatch({ cognitiveRouter: { qzoneModel } }, '已热更新 QQ 空间互动模型 ✓');
        } else if (curTask === 'judge') {
          const judgeClaudeModel = bay.querySelector('#pb-edit-judge-claude')?.value || 'claude-sonnet-5-5';
          const judgeNeonModel = bay.querySelector('#pb-edit-judge-neon')?.value || 'gemini-4-neon';
          await persistRouterPatch({
            thinking: thinkingPatch,
            cognitiveRouter: { judgeClaudeModel, judgeNeonModel }
          }, '已热更新后台记忆提炼路由 ✓');
        }
      });

      const matrix = bay.querySelector('.pb-matrix');
      if (matrix && typeof ResizeObserver === 'function') {
        ro = new ResizeObserver(scheduleDraw);
        ro.observe(matrix);
      }
      scheduleDraw();
    };

    mount('');
  }

  function acpHtml(status) {
    const s = status?.acp || {};
    const channel = s.active ? 'ACP（官方 agy 直连）' : 'HTTP（OpenAI / Anthropic 兼容）';
    const login = '登录由官方 agy 管理，额度仅手动查询';
    return `
      <div class="field u-mt-14">
        <label>MaiBot ACP 通道（官方 agy acp · 双擎星涡调度）</label>
        <div class="hint" id="maibot-acp-state">当前通道：${esc(channel)} · ${login} · agy ${s.commandExists ? '存在' : '未找到'}${!s.freshSession && s.sessionPool ? ` · 活跃专属会话 ${Number(s.sessionPool.activeSessions) || 0} 个（续聊 ${Number(s.sessionPool.totalResumes) || 0} 次${Number(s.sessionPool.coldHeavyRollovers) ? `，冷场减负 ${Number(s.sessionPool.coldHeavyRollovers)} 次` : ''}）` : ''}</div>
        ${proTurboBoxHtml(status)}
        ${patchBayHtml(status, '')}
        <div class="field-row u-mt-8">
          <label class="field"><span>agy 路径</span><input id="cfg-acp-command" type="text" value="${esc(s.command || '')}" /></label>
          <label class="field"><span>模型</span><input id="cfg-acp-model" type="text" list="cfg-acp-model-list" value="${esc(s.model || 'gemini-4-hydrogen')}" />
            <datalist id="cfg-acp-model-list">${ACP_MODELS.map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist></label>
          <label class="field"><span>超时（毫秒）</span><input id="cfg-acp-timeout" type="number" min="5000" max="300000" step="1000" value="${esc(s.timeoutMs || 90000)}" /></label>
          <label class="field"><span>空闲换窗（分钟）</span><input id="cfg-acp-idle-min" type="number" min="1" max="1440" step="1" value="${esc(s.sessionIdleMinutes || 720)}" /></label>
        </div>
        <label class="checkbox-row"><input type="checkbox" id="cfg-acp-fresh" ${s.freshSession !== false ? 'checked' : ''} />
          <span>每轮强制新开会话（关闭则按群/私聊复用专属会话：慢聊最长保活至空闲换窗时长，冷场 >6 分钟且 ≥60k tokens 自动减负换窗）</span></label>
        <div class="settings-actions">
          <button type="button" class="btn btn-small" id="maibot-acp-test"${status?.proTurbo?.acpHold ? ' disabled' : ''}>测试 ACP</button>
          <button type="button" class="btn btn-small btn-primary" id="maibot-acp-enable">启用 ACP 通道</button>
          <button type="button" class="btn btn-small" id="maibot-acp-http">切回 HTTP</button>
          <span class="muted" id="maibot-acp-result"></span>
        </div>
      </div>`;
  }

  function acpDraft(card) {
    return {
      command: String(card.querySelector('#cfg-acp-command')?.value || '').trim(),
      model: String(card.querySelector('#cfg-acp-model')?.value || '').trim() || 'gemini-4-hydrogen',
      timeoutMs: Math.round(clamp(card.querySelector('#cfg-acp-timeout')?.value, 5000, 300000, 90000)),
      sessionIdleMinutes: Math.round(clamp(card.querySelector('#cfg-acp-idle-min')?.value, 1, 1440, 720)),
      sessionMaxTurns: 0,
      freshSession: card.querySelector('#cfg-acp-fresh')?.checked !== false
    };
  }

  async function ensureAcpCard() {
    const heading = document.getElementById('settings-api');
    if (!heading || document.getElementById('maibot-acp-card')) return;
    const status = await api('/api/maibot/status').catch(() => null);
    if (!document.getElementById('settings-api') || document.getElementById('maibot-acp-card')) return;
    const card = document.createElement('div');
    card.id = 'maibot-acp-card';
    if (acceptQuota(status?.proTurbo)) QARegistry.after('proQuota');
    const current = state.status?.proTurbo;
    if (status && current && status.proTurbo?.isAcp === current.isAcp) status.proTurbo = { ...status.proTurbo, ...current };
    card.innerHTML = acpHtml(status);
    heading.insertAdjacentElement('afterend', card);
    const statusRef = { current: status };
    bindPatchBay(card, statusRef);
    const result = card.querySelector('#maibot-acp-result');
    const say = (text) => { if (result) result.textContent = text; };

    // 只替换额度卡，保留模型设置的输入和未保存改动。按钮通过固定外层委托。
    const original = status?.proTurbo;
    const updateBox = () => {
      const box = card.querySelector('#maibot-pro-turbo-box');
      const pt = state.status?.proTurbo;
      if (!box || !pt) return;
      const testButton = card.querySelector('#maibot-acp-test');
      if (testButton) testButton.disabled = Boolean(pt.acpHold);
      const key = JSON.stringify([pt.acpHold, pt.quota, state.quotaRefresh.error, state.quotaRefresh.notice, Boolean(state.quotaRefresh.pending)]);
      if (box.dataset.quotaKey === key) return;
      const active = box.contains(document.activeElement) ? document.activeElement.id : '';
      const note = box.querySelector('#maibot-pro-note')?.textContent || '';
      box.outerHTML = proTurboBoxHtml({ acp: status?.acp, proTurbo: { ...original, ...pt } });
      card.querySelector('#maibot-pro-turbo-box').dataset.quotaKey = key;
      card.querySelector('#maibot-pro-note').textContent = note;
      if (active) document.getElementById(active)?.focus({ preventScroll: true });
    };
    card.addEventListener('quota-change', updateBox);
    card.addEventListener('click', async event => {
      const resume = event.target.closest('#maibot-acp-resume');
      if (resume) {
        if (!window.confirm('确认已在官方客户端处理验证或权限问题？恢复后只接收新请求，不会发送测试或补发旧消息。')) return;
        const pausedAt = Number(resume.dataset.pausedAt);
        resume.disabled = true;
        try {
          const result = await api('/api/maibot/acp/resume', { method: 'POST', body: JSON.stringify({ confirm: true, pausedAt }) });
          if (!result?.ok) throw new Error('请检查最新暂停状态');
          const pt = state.status?.proTurbo;
          if (pt?.acpHold?.pausedAt === pausedAt) pt.acpHold = null;
          QARegistry.after('proQuota');
          say('已解除本机暂停，未发送测试请求。');
        } catch (error) {
          resume.disabled = false;
          say(`恢复失败：${error?.message || error}`);
        }
        return;
      }
      if (event.target.closest('#maibot-pro-refresh')) {
        await refreshProQuota();
        return;
      }
      if (!event.target.closest('#maibot-pro-prune')) return;
      const setNote = (text) => {
        const note = card.querySelector('#maibot-pro-note');
        if (note) note.textContent = text;
      };
      setNote('清理 24 小时前过期 ACP 产物中…');
      try {
        const r = await api('/api/maibot/pro-turbo/prune', { method: 'POST', body: JSON.stringify({ maxAgeHours: 24 }) });
        setNote(`已清理 ${Number(r?.result?.removedCount) || 0} 项，释放 ${Number(r?.result?.freedMiB) || 0} MiB（剩余 ${Number(r?.disk?.ephemeralMiB) || 0} MiB）`);
      } catch (error) { setNote(`清理失败：${error?.message || error}`); }
    });

    card.querySelector('#maibot-acp-test')?.addEventListener('click', async () => {
      const d = acpDraft(card);
      say('测试中…');
      try {
        const r = await api('/api/maibot/acp/test', { method: 'POST', body: JSON.stringify({ acp: d }) });
        say(r.ok ? `连通：回复「${r.reply || ''}」· ${r.latencyMs} ms` : `失败：${r.error || '未知错误'}`);
      } catch (error) {
        say(`失败：${error?.message || error}`);
      }
    });
    card.querySelector('#maibot-acp-enable')?.addEventListener('click', async () => {
      const d = acpDraft(card);
      const configSnapshot = state.config;
      if (!window.confirm('确定把机器人的模型通道切到官方 agy acp？切换后建议先点「测试 ACP」确认连通。')) return;
      say('保存中…');
      try {
        if (api.protection !== 'scoped-v1' || state.config !== configSnapshot) throw new Error('请保留草稿并刷新后再试。');
        await api('/api/config', {
          configSnapshot, method: 'POST',
          body: JSON.stringify({
            api: {
              apiFormat: 'acp',
              baseUrl: 'acp://local',
              provider: '',
              model: d.model,
              acp: {
                command: d.command,
                args: ACP_ARGS,
                cwd: '/mnt/data/qq-agent/data/acp-workspace',
                model: d.model,
                freshSession: d.freshSession,
                sessionIdleMinutes: d.sessionIdleMinutes,
                sessionMaxTurns: d.sessionMaxTurns,
                timeoutMs: d.timeoutMs
              }
            }
          })
        });
        say('已启用，正在刷新页面…');
        setTimeout(() => location.reload(), 600);
      } catch (error) {
        say(`保存失败：${error?.message || error}`);
      }
    });
    const httpBtn = card.querySelector('#maibot-acp-http');
    if (httpBtn) {
      bindInlineConfirm(httpBtn, {
        confirmLabel: '再点切回 HTTP',
        timeoutMs: 2800,
        onConfirm: async () => {
          try {
            const configSnapshot = state.config;
            if (api.protection !== 'scoped-v1') throw new Error('请保留草稿并刷新后再试。');
            const data = await api('/api/providers', { configSnapshot });
            if (configSnapshot !== state.config || !card.isConnected) return;
            const list = (Array.isArray(data) ? data : (data?.providers || []))
              .filter((p) => p && p.id !== 'magpie' && p.baseURL && Array.isArray(p.models) && p.models.length);
            if (!list.length) { say('没有可切换的 HTTP 提供商，请先在下方添加。'); return; }
            const pick = list.find((p) => p.hasKey) || list[0];
            await api('/api/config', {
              configSnapshot, method: 'POST',
              body: JSON.stringify({
                api: {
                  apiFormat: pick.anthropicOrigin ? 'anthropic' : 'openai',
                  provider: pick.id,
                  baseUrl: pick.baseURL,
                  model: pick.models[0]
                }
              })
            });
            say(`已切回 HTTP（${pick.displayName || pick.id}），正在刷新页面…`);
            setTimeout(() => location.reload(), 600);
          } catch (error) {
            say(`切换失败：${error?.message || error}`);
          }
        }
      });
    }
  }

  // ─────────────── 实验功能：心流 ───────────────

  function heartflowDraft(row) {
    return {
      enabled: row.querySelector('#cfg-maibot-hf-enabled')?.checked === true,
      driftEnabled: row.querySelector('#cfg-maibot-hf-drift')?.checked === true,
      driftLevel: row.querySelector('#cfg-maibot-hf-level')?.value || 'active',
      anchorPolicy: row.querySelector('#cfg-maibot-hf-anchor')?.value || 'balanced',
      reactionStyle: row.querySelector('#cfg-maibot-hf-reaction')?.value || 'natural'
    };
  }

  function fillHeartflow(row, status) {
    const cfg = status?.heartflow?.config || {};
    const state = row.querySelector('#experiment-maibot-hf-state');
    const chats = Object.entries(status?.heartflow?.chats || {})
      .sort((a, b) => (b[1].focus || 0) - (a[1].focus || 0)).slice(0, 6);
    if (state) {
      state.textContent = chats.length
        ? `追踪 ${status.heartflow.trackedChats} 个会话：${chats.map(([k, v]) => `${k} ${v.stateLabel}(${Math.round((v.focus || 0) * 100)}%)`).join('；')}`
        : '暂无会话状态（有群聊互动后才会出现）。';
    }
    if (editing(row)) return;
    const set = (sel, fn) => { const el = row.querySelector(sel); if (el) fn(el); };
    set('#cfg-maibot-hf-enabled', (el) => { el.checked = cfg.enabled !== false; });
    set('#cfg-maibot-hf-drift', (el) => { el.checked = cfg.driftEnabled === true; });
    set('#cfg-maibot-hf-level', (el) => { el.value = cfg.driftLevel || 'active'; });
    set('#cfg-maibot-hf-anchor', (el) => { el.value = cfg.anchorPolicy || 'balanced'; });
    set('#cfg-maibot-hf-reaction', (el) => { el.value = cfg.reactionStyle || 'natural'; });
  }

  function heartflowRowHtml() {
    return `
      <span class="maibot-column">
        <strong>心流与注意力漂移（MaiSaka）</strong>
        <small id="experiment-maibot-hf-state">读取中…</small>
        <small>按各群专注度动态调制随机回复概率（冷场淡出、聊嗨连回、连发疲劳）；被 @、拍一拍、引用与关键词命中仍必回。</small>
        <div class="field-row u-mt-8">
          <label class="field"><span>漂移档位</span><select id="cfg-maibot-hf-level">${options(DRIFT_LEVELS, 'active')}</select></label>
          <label class="field"><span>回钩策略</span><select id="cfg-maibot-hf-anchor">${options(ANCHOR_POLICIES, 'balanced')}</select></label>
          <label class="field"><span>短反应风格</span><select id="cfg-maibot-hf-reaction">${options(REACTION_STYLES, 'natural')}</select></label>
        </div>
        <label class="checkbox-row"><input type="checkbox" id="cfg-maibot-hf-drift" /><span>向提示词注入注意力漂移风格</span></label>
      </span>
      <span class="settings-actions u-label-row">
        <label class="checkbox-row u-m-0"><input type="checkbox" id="cfg-maibot-hf-enabled" /><span>启用</span></label>
      </span>`;
  }

  async function persistHeartflow(row, draft) {
    const state = row.querySelector('#experiment-maibot-hf-state');
    if (state) state.textContent = '保存中…';
    try {
      const config = await api('/api/config');
      await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({ maibot: { heartflow: { ...(config?.maibot?.heartflow || {}), ...draft } } })
      });
      row.dataset.dirty = '';
      await refreshRow(row, fillHeartflow);
    } catch (error) {
      if (state) state.textContent = `保存失败：${error?.message || error}`;
    }
  }

  // ─────────────── 实验功能：表达与黑话学习 ───────────────

  function learnersDraft(row) {
    const min = Math.round(clamp(row.querySelector('#cfg-maibot-ln-min-h')?.value, 1, 168, 12));
    const max = Math.round(clamp(row.querySelector('#cfg-maibot-ln-max-h')?.value, min, 336, Math.max(min, 24)));
    return {
      enabled: row.querySelector('#cfg-maibot-ln-enabled')?.checked === true,
      mode: row.querySelector('#cfg-maibot-ln-mode')?.value || 'active',
      allowExpression: row.querySelector('#cfg-maibot-ln-expr')?.checked === true,
      allowJargon: row.querySelector('#cfg-maibot-ln-jargon')?.checked === true,
      activeHours: {
        start: row.querySelector('#cfg-maibot-ln-start')?.value || '09:30',
        end: row.querySelector('#cfg-maibot-ln-end')?.value || '23:00'
      },
      minIntervalHours: min,
      maxIntervalHours: max,
      minHumanMessages: Math.round(clamp(row.querySelector('#cfg-maibot-ln-msgs')?.value, 2, 500, 30))
    };
  }

  function fillLearners(row, status) {
    const s = status?.learners || {};
    const state = row.querySelector('#experiment-maibot-ln-state');
    if (state) {
      state.textContent = `表达 ${s.expressionCount || 0} 条 · 黑话 ${s.jargonCount || 0} 条 · 上次 ${fmtTime(s.lastRunAt)} · 下次 ${fmtTime(s.nextScheduledAt)} · ${s.withinActiveHours ? '当前在活跃时段' : '当前在休眠时段'}${s.lastError ? ` · 最近错误：${s.lastError}` : ''}`;
    }
    const peek = row.querySelector('#maibot-ln-peek');
    if (peek) {
      const expr = (s.expressions || []).slice(0, 8).map((e) => `<li>${esc(e.situation || '')}：${esc(e.style || '')}</li>`).join('');
      const jar = (s.jargons || []).slice(0, 8).map((j) => `<li>「${esc(j.term || '')}」${esc(j.meaning || '')}</li>`).join('');
      peek.innerHTML = `<div class="muted">表达（前 8）</div><ul>${expr || '<li class="muted">暂无</li>'}</ul><div class="muted">黑话（前 8）</div><ul>${jar || '<li class="muted">暂无</li>'}</ul>`;
    }
    if (editing(row)) return;
    const set = (sel, fn) => { const el = row.querySelector(sel); if (el) fn(el); };
    set('#cfg-maibot-ln-enabled', (el) => { el.checked = s.enabled !== false; });
    set('#cfg-maibot-ln-mode', (el) => { el.value = s.mode || 'active'; });
    set('#cfg-maibot-ln-expr', (el) => { el.checked = s.allowExpression !== false; });
    set('#cfg-maibot-ln-jargon', (el) => { el.checked = s.allowJargon !== false; });
    set('#cfg-maibot-ln-start', (el) => { el.value = s.activeHours?.start || '09:30'; });
    set('#cfg-maibot-ln-end', (el) => { el.value = s.activeHours?.end || '23:00'; });
    set('#cfg-maibot-ln-min-h', (el) => { el.value = s.minIntervalHours ?? 12; });
    set('#cfg-maibot-ln-max-h', (el) => { el.value = s.maxIntervalHours ?? 24; });
    set('#cfg-maibot-ln-msgs', (el) => { el.value = s.minHumanMessages ?? 30; });
  }

  function learnersRowHtml() {
    return `
      <span class="maibot-column">
        <strong>表达学习与群黑话（MaiBot）</strong>
        <small id="experiment-maibot-ln-state">读取中…</small>
        <small>只在活跃时段、按随机间隔学习；自带 02 人设护栏（拦截发嗲、波浪号、脏话、客服腔与注入），黑话仅在当前话题命中时才注入提示词。</small>
        <details class="u-mt-6">
          <summary class="muted u-pointer">学习参数</summary>
          <div class="field-row u-mt-8">
            <label class="field"><span>模式</span><select id="cfg-maibot-ln-mode">${options([['active', '生效'], ['shadow', '只学不用'], ['off', '关闭']], 'active')}</select></label>
            <label class="field"><span>活跃开始</span><input id="cfg-maibot-ln-start" type="time" /></label>
            <label class="field"><span>活跃结束</span><input id="cfg-maibot-ln-end" type="time" /></label>
            <label class="field"><span>最短间隔（小时）</span><input id="cfg-maibot-ln-min-h" type="number" min="1" max="168" /></label>
            <label class="field"><span>最长间隔（小时）</span><input id="cfg-maibot-ln-max-h" type="number" min="1" max="336" /></label>
            <label class="field"><span>最少新消息数</span><input id="cfg-maibot-ln-msgs" type="number" min="2" max="500" /></label>
          </div>
          <label class="checkbox-row"><input type="checkbox" id="cfg-maibot-ln-expr" /><span>学习表达方式</span></label>
          <label class="checkbox-row"><input type="checkbox" id="cfg-maibot-ln-jargon" /><span>挖掘群黑话</span></label>
        </details>
        <details class="u-mt-6">
          <summary class="muted u-pointer">已学内容</summary>
          <div id="maibot-ln-peek"></div>
        </details>
        <div class="settings-actions u-mt-6">
          <button type="button" class="btn btn-small" id="maibot-ln-run">立即学习</button>
          <button type="button" class="btn btn-small" id="maibot-ln-reset">清空已学内容</button>
          <span class="muted" id="maibot-ln-result"></span>
        </div>
      </span>
      <span class="settings-actions u-label-row">
        <label class="checkbox-row u-m-0"><input type="checkbox" id="cfg-maibot-ln-enabled" /><span>启用</span></label>
      </span>`;
  }

  async function persistLearners(row, draft) {
    const result = row.querySelector('#maibot-ln-result');
    if (result) result.textContent = '保存中…';
    try {
      await api('/api/style-distill/config', { method: 'POST', body: JSON.stringify(draft) });
      row.dataset.dirty = '';
      if (result) result.textContent = '已保存';
      await refreshRow(row, fillLearners);
    } catch (error) {
      if (result) result.textContent = `保存失败：${error?.message || error}`;
    }
  }

  // ─────────────── 实验功能：事实核验 ───────────────

  function factRowHtml() {
    return `
      <span class="maibot-column">
        <strong>人物事实核验</strong>
        <small id="experiment-maibot-fact-state">读取中…</small>
        <small>写入人物长期印象前先核验：拦截临时安排、玩梗调侃、疑问句、提示词注入与第三方主语错归。</small>
      </span>
      <span class="settings-actions u-label-row">
        <label class="checkbox-row u-m-0"><input type="checkbox" id="cfg-maibot-fact-enabled" /><span>启用</span></label>
      </span>`;
  }

  function fillFact(row, status) {
    const on = status?.factVerifier?.enabled !== false;
    const state = row.querySelector('#experiment-maibot-fact-state');
    if (state) state.textContent = on ? '已启用' : '已关闭';
    if (editing(row)) return;
    const el = row.querySelector('#cfg-maibot-fact-enabled');
    if (el) el.checked = on;
  }

  async function persistFact(row, enabled) {
    const state = row.querySelector('#experiment-maibot-fact-state');
    if (state) state.textContent = '保存中…';
    try {
      const config = await api('/api/config');
      await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({ maibot: { factVerifier: { ...(config?.maibot?.factVerifier || {}), enabled } } })
      });
      row.dataset.dirty = '';
      await refreshRow(row, fillFact);
    } catch (error) {
      if (state) state.textContent = `保存失败：${error?.message || error}`;
    }
  }

  // ─────────────── 公共：注入与刷新 ───────────────

  async function refreshRow(row, fill) {
    const status = await api('/api/maibot/status').catch(() => null);
    if (status && document.body.contains(row)) {
      const extra = await api('/api/style-distill').catch(() => null);
      if (extra?.status) status.learners = { ...(status.learners || {}), ...extra.status };
      fill(row, status);
    }
  }

  function makeRow(id, html) {
    const row = document.createElement('div');
    row.className = 'control-key-row';
    row.id = id;
    row.innerHTML = html;
    guard(row);
    return row;
  }

  async function ensureRows() {
    const heading = document.getElementById('settings-experiments');
    const list = heading?.closest('.experimental-settings')?.querySelector('.control-key-list');
    if (!list) return;

    if (!document.getElementById('experiment-maibot-heartflow-row')) {
      const row = makeRow('experiment-maibot-heartflow-row', heartflowRowHtml());
      list.appendChild(row);
      row.querySelectorAll('input, select').forEach((el) => el.addEventListener('change', () => {
        const draft = heartflowDraft(row);
        queue(() => persistHeartflow(row, draft));
      }));
      await refreshRow(row, fillHeartflow);
    }

    if (!document.getElementById('experiment-maibot-learners-row')) {
      const row = makeRow('experiment-maibot-learners-row', learnersRowHtml());
      list.appendChild(row);
      row.querySelectorAll('input, select').forEach((el) => el.addEventListener('change', () => {
        const draft = learnersDraft(row);
        queue(() => persistLearners(row, draft));
      }));
      const result = row.querySelector('#maibot-ln-result');
      row.querySelector('#maibot-ln-run')?.addEventListener('click', async () => {
        if (result) result.textContent = '学习中…';
        try {
          const r = await api('/api/style-distill/run', { method: 'POST', body: JSON.stringify({ force: true }) });
          if (result) result.textContent = r.skipped ? `已跳过：${r.reason || ''}` : (r.summary || '完成');
          await refreshRow(row, fillLearners);
        } catch (error) {
          if (result) result.textContent = `失败：${error?.message || error}`;
        }
      });
      const resetBtn = row.querySelector('#maibot-ln-reset');
      if (resetBtn) {
        bindInlineConfirm(resetBtn, {
          confirmLabel: '再点确认清空',
          timeoutMs: 2800,
          onConfirm: async () => {
            try {
              await api('/api/style-distill/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) });
              if (result) result.textContent = '已清空';
              await refreshRow(row, fillLearners);
            } catch (error) {
              if (result) result.textContent = `失败：${error?.message || error}`;
            }
          }
        });
      }
      await refreshRow(row, fillLearners);
    }

    if (!document.getElementById('experiment-maibot-fact-row')) {
      const row = makeRow('experiment-maibot-fact-row', factRowHtml());
      list.appendChild(row);
      row.querySelector('#cfg-maibot-fact-enabled')?.addEventListener('change', () => {
        const enabled = row.querySelector('#cfg-maibot-fact-enabled')?.checked === true;
        queue(() => persistFact(row, enabled));
      });
      await refreshRow(row, fillFact);
    }

    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (document.hidden || !document.getElementById('view-settings')?.classList.contains('active')) return;
      for (const [id, fill] of [
        ['experiment-maibot-heartflow-row', fillHeartflow],
        ['experiment-maibot-learners-row', fillLearners],
        ['experiment-maibot-fact-row', fillFact]
      ]) {
        const row = document.getElementById(id);
        if (row && document.body.contains(row)) refreshRow(row, fill).catch(() => {});
      }
    }, 20000);
  }

  async function ensureAll() {
    if (rendering) return;
    rendering = true;
    try {
      await ensureAcpCard();
      await ensureRows();
    } catch {
      // 增强失败不能影响设置页主体。
    } finally {
      rendering = false;
    }
  }

  function scheduleEnsure() {
    if (document.hidden) return;
    clearTimeout(timer);
    timer = setTimeout(() => ensureAll().catch(() => {}), 30);
  }

  QARegistry.onAfter('proQuota', () => {
    document.getElementById('maibot-acp-card')?.dispatchEvent(new Event('quota-change'));
  });
  const observer = new MutationObserver(scheduleEnsure);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', scheduleEnsure, { once: true });
  scheduleEnsure();
})();
