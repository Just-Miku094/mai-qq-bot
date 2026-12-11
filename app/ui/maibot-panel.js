'use strict';

// MaiBot 融合功能的控制台入口（心流 / 表达与黑话学习 / 事实核验 / ACP 通道）。
// 沿用 relationship-pilot.js 的做法：设置页每次重绘都会重建 DOM，这里用 MutationObserver 补插卡片；
// 保存串行排队、先同步抓草稿再异步落盘；定时刷新不覆盖正在编辑的输入框。

import { api } from './core/api.js';
import { esc } from './core/dom.js';

(function maibotPanel() {
  const DRIFT_LEVELS = [['subtle', '轻微'], ['active', '活跃联想'], ['scattered', '明显发散'], ['wild', '强烈跳跃']];
  const ANCHOR_POLICIES = [['strict', '严格回钩'], ['balanced', '自然回钩'], ['loose', '宽松关联']];
  const REACTION_STYLES = [['reserved', '少量短反应'], ['natural', '自然短反应'], ['snappy', '干脆接梗']];
  const ACP_MODELS = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.8-flash'];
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
    const r = pt.router || {};
    const wp = pt.warmPool || {};
    const disk = pt.disk || {};
    const sp = status?.acp?.sessionPool || {};
    const tierBadge = q.tierName ? esc(q.tierName) : 'Google AI Pro';
    const paceLabel = q.pace?.label ? `${esc(q.pace.label)}（${Number(q.pace.quotaMult) || 1}×）` : '等待配额遥测';
    const wk = q.weekly || {};
    const bar = (name, tank, color, customNote = '', shieldMark = false) => {
      if (!tank || tank.remainingPct == null) {
        return `<div style="flex:1;min-width:190px;padding:8px 10px;border:1px solid var(--line);border-radius:10px"><div class="hint">${esc(name)}：暂未获取</div></div>`;
      }
      const pct = Math.max(0, Math.min(100, Number(tank.remainingPct) || 0));
      const resetNote = customNote || (tank.resetCountdown ? `${tank.resetCountdown}后重置` : (Number.isFinite(tank.minutesToReset) ? `${tank.minutesToReset} 分钟后重置` : '重置时间未知'));
      return `<div style="flex:1;min-width:190px;padding:8px 10px;border:1px solid var(--line);border-radius:10px">
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:5px"><span>${esc(name)}</span><b>${pct.toFixed(1)}%</b></div>
        <div style="position:relative;height:6px;border-radius:999px;background:rgba(148,163,184,0.22);overflow:hidden">
          <div style="height:100%;width:${pct}%;background:${color};border-radius:999px"></div>
          ${shieldMark ? '<div title="22% 周应急护盾线" style="position:absolute;left:22%;top:0;bottom:0;width:2px;background:rgba(245,158,11,0.85)"></div>' : ''}
        </div>
        <div class="hint" style="margin-top:4px">${esc(resetNote)}</div>
      </div>`;
    };
    const gWkOfficial = wk.gemini?.source === 'google_official' && wk.gemini.remainingPct != null;
    const gWkNote = wk.gemini
      ? (gWkOfficial
        ? `${wk.gemini.resetCountdown || '7d'}后重置 · 周进度 ${Number(wk.gemini.weekElapsedPct || 0).toFixed(1)}% vs 已用 ${Number(wk.gemini.usedPct || 0).toFixed(1)}% · ${wk.gemini.paceLabel || '官方周限额'}`
        : `未返回官方周桶 · 近 7 天观测燃耗 ${Number(wk.gemini.burned7dTanks || 0).toFixed(2)} 罐（${Number(wk.gemini.burned7dPct || 0).toFixed(1)}%）`)
      : '';
    const cWkNote = wk.claude
      ? `${wk.claude.resetCountdown || '7d'}后重置 · 周进度 ${Number(wk.claude.weekElapsedPct || 0).toFixed(1)}% vs 已用 ${Number(wk.claude.usedPct || 0).toFixed(1)}% · ${wk.claude.paceLabel || '周余量充沛'}`
      : '';
    const mib = Number.isFinite(Number(disk.ephemeralMiB)) ? `${Number(disk.ephemeralMiB).toFixed(1)} MiB` : '—';
    return `
      <div id="maibot-pro-turbo-box" style="margin-top:10px;padding:11px 12px;border:1px solid var(--line);border-radius:12px;background:var(--surface-2,rgba(148,163,184,0.06))">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">
          <strong style="font-size:13px">双擎星涡 · ${tierBadge} 双周期算力调度舱（5h × 7d）</strong>
          <span class="hint">活力档位：${paceLabel}</span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px;margin-bottom:8px">
          ${bar('Gemini 4 主油箱 · 5h 实时', q.gemini, 'linear-gradient(90deg,#38bdf8,#6366f1)')}
          ${bar(gWkOfficial ? 'Gemini 4 · 官方总周限额' : 'Gemini 4 周视界 · 本地观测', wk.gemini, 'linear-gradient(90deg,#22d3ee,#38bdf8)', gWkNote, gWkOfficial)}
          ${bar('Claude 5.5 副油箱 · 5h 实时', q.claude, 'linear-gradient(90deg,#c084fc,#ec4899)')}
          ${bar('Claude & GPT · 官方总周限额', wk.claude, 'linear-gradient(90deg,#a855f7,#6366f1)', cWkNote, true)}
        </div>
        <div class="hint" style="line-height:1.6">
          温驻进程池：${wp.activeSlot ? '热机待命中' : '休眠 0MB'}（命中 ${Number(wp.warmHits) || 0} / 冷启 ${Number(wp.coldSpawns) || 0}） ·
          四阶分流：主对话 H ${Number(r.chatHydrogen) || 0} / 空间 C ${Number(r.qzoneCarbon) || 0} / 副油箱后台 ${Number(r.judgeClaudeTank) || 0} / Neon ${Number(r.judgeNeon) || 0}${Number(r.failoverClaude) ? ` / 兜底切源 ${Number(r.failoverClaude)}` : ''} ·
          92k 防膨胀换窗 ${Number(sp.evictedHardHeavy) || 0} 次 ·
          ACP 缓存占用 ${esc(mib)}
        </div>
        <div class="settings-actions" style="margin-top:8px">
          <button type="button" class="btn btn-small" id="maibot-pro-refresh">刷新真实配额</button>
          <button type="button" class="btn btn-small" id="maibot-pro-prune">清理过期 ACP 缓存</button>
          <span class="muted" id="maibot-pro-note"></span>
        </div>
      </div>`;
  }

  function acpHtml(status) {
    const s = status?.acp || {};
    const channel = s.active ? 'ACP（官方 agy 直连）' : 'HTTP（OpenAI / Anthropic 兼容）';
    const login = s.loggedIn ? `已登录${s.account ? `：${esc(s.account)}` : ''}` : '未检测到 agy 登录';
    return `
      <div class="field" style="margin-top:14px">
        <label>MaiBot ACP 通道（官方 agy acp · 双擎星涡调度）</label>
        <div class="hint" id="maibot-acp-state">当前通道：${esc(channel)} · ${login} · agy ${s.commandExists ? '存在' : '未找到'}${!s.freshSession && s.sessionPool ? ` · 活跃专属会话 ${Number(s.sessionPool.activeSessions) || 0} 个（续聊 ${Number(s.sessionPool.totalResumes) || 0} 次${Number(s.sessionPool.coldHeavyRollovers) ? `，冷场减负 ${Number(s.sessionPool.coldHeavyRollovers)} 次` : ''}）` : ''}</div>
        ${proTurboBoxHtml(status)}
        <div class="field-row" style="margin-top:8px">
          <label class="field"><span>agy 路径</span><input id="cfg-acp-command" type="text" value="${esc(s.command || '')}" /></label>
          <label class="field"><span>模型</span><input id="cfg-acp-model" type="text" list="cfg-acp-model-list" value="${esc(s.model || 'gemini-4-hydrogen')}" />
            <datalist id="cfg-acp-model-list">${ACP_MODELS.map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist></label>
          <label class="field"><span>超时（毫秒）</span><input id="cfg-acp-timeout" type="number" min="5000" max="300000" step="1000" value="${esc(s.timeoutMs || 90000)}" /></label>
          <label class="field"><span>空闲换窗（分钟）</span><input id="cfg-acp-idle-min" type="number" min="1" max="1440" step="1" value="${esc(s.sessionIdleMinutes || 720)}" /></label>
        </div>
        <label class="checkbox-row"><input type="checkbox" id="cfg-acp-fresh" ${s.freshSession !== false ? 'checked' : ''} />
          <span>每轮强制新开会话（关闭则按群/私聊复用专属会话：慢聊最长保活至空闲换窗时长，冷场 >6 分钟且 ≥60k tokens 自动减负换窗）</span></label>
        <div class="settings-actions">
          <button type="button" class="btn btn-small" id="maibot-acp-test">测试 ACP</button>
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
    card.innerHTML = acpHtml(status);
    heading.insertAdjacentElement('afterend', card);
    const result = card.querySelector('#maibot-acp-result');
    const say = (text) => { if (result) result.textContent = text; };

    const bindProTurboButtons = () => {
      const note = card.querySelector('#maibot-pro-note');
      const setNote = (t) => { if (note) note.textContent = t; };
      card.querySelector('#maibot-pro-refresh')?.addEventListener('click', async () => {
        setNote('查询 Google AI Pro 真实配额中…');
        try {
          const r = await api('/api/maibot/pro-turbo/refresh', { method: 'POST', body: '{}' });
          const box = card.querySelector('#maibot-pro-turbo-box');
          if (box && r?.proTurbo) {
            box.outerHTML = proTurboBoxHtml({ acp: status?.acp, proTurbo: r.proTurbo });
            bindProTurboButtons();
            const n2 = card.querySelector('#maibot-pro-note');
            if (n2) n2.textContent = r.proTurbo.quota?.available ? '已刷新实时配额' : `未连线：${r.proTurbo.quota?.reason || '离线'}`;
          }
        } catch (error) { setNote(`刷新失败：${error?.message || error}`); }
      });
      card.querySelector('#maibot-pro-prune')?.addEventListener('click', async () => {
        setNote('清理 24 小时前过期 ACP 产物中…');
        try {
          const r = await api('/api/maibot/pro-turbo/prune', { method: 'POST', body: JSON.stringify({ maxAgeHours: 24 }) });
          setNote(`已清理 ${Number(r?.result?.removedCount) || 0} 项，释放 ${Number(r?.result?.freedMiB) || 0} MiB（剩余 ${Number(r?.disk?.ephemeralMiB) || 0} MiB）`);
        } catch (error) { setNote(`清理失败：${error?.message || error}`); }
      });
    };
    bindProTurboButtons();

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
      if (!window.confirm('确定把机器人的模型通道切到官方 agy acp？切换后建议先点「测试 ACP」确认连通。')) return;
      say('保存中…');
      try {
        await api('/api/config', {
          method: 'POST',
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
    card.querySelector('#maibot-acp-http')?.addEventListener('click', async () => {
      try {
        const data = await api('/api/providers');
        const list = (Array.isArray(data) ? data : (data?.providers || []))
          .filter((p) => p && p.id !== 'magpie' && p.baseURL && Array.isArray(p.models) && p.models.length);
        if (!list.length) { say('没有可切换的 HTTP 提供商，请先在下方添加。'); return; }
        const pick = list.find((p) => p.hasKey) || list[0];
        if (!window.confirm(`切回 HTTP 通道：${pick.displayName || pick.id}（${pick.baseURL}）？`)) return;
        await api('/api/config', {
          method: 'POST',
          body: JSON.stringify({
            api: {
              apiFormat: pick.anthropicOrigin ? 'anthropic' : 'openai',
              provider: pick.id,
              baseUrl: pick.baseURL,
              model: pick.models[0]
            }
          })
        });
        say('已切回 HTTP，正在刷新页面…');
        setTimeout(() => location.reload(), 600);
      } catch (error) {
        say(`切换失败：${error?.message || error}`);
      }
    });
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
    set('#cfg-maibot-hf-drift', (el) => { el.checked = cfg.driftEnabled !== false; });
    set('#cfg-maibot-hf-level', (el) => { el.value = cfg.driftLevel || 'active'; });
    set('#cfg-maibot-hf-anchor', (el) => { el.value = cfg.anchorPolicy || 'balanced'; });
    set('#cfg-maibot-hf-reaction', (el) => { el.value = cfg.reactionStyle || 'natural'; });
  }

  function heartflowRowHtml() {
    return `
      <span style="min-width:300px;flex:1">
        <strong>心流与注意力漂移（MaiSaka）</strong>
        <small id="experiment-maibot-hf-state">读取中…</small>
        <small>按各群专注度动态调制随机回复概率（冷场淡出、聊嗨连回、连发疲劳）；被 @、拍一拍、引用与关键词命中仍必回。</small>
        <div class="field-row" style="margin-top:8px">
          <label class="field"><span>漂移档位</span><select id="cfg-maibot-hf-level">${options(DRIFT_LEVELS, 'active')}</select></label>
          <label class="field"><span>回钩策略</span><select id="cfg-maibot-hf-anchor">${options(ANCHOR_POLICIES, 'balanced')}</select></label>
          <label class="field"><span>短反应风格</span><select id="cfg-maibot-hf-reaction">${options(REACTION_STYLES, 'natural')}</select></label>
        </div>
        <label class="checkbox-row"><input type="checkbox" id="cfg-maibot-hf-drift" /><span>向提示词注入注意力漂移风格</span></label>
      </span>
      <span class="settings-actions" style="margin:0;align-items:center">
        <label class="checkbox-row" style="margin:0"><input type="checkbox" id="cfg-maibot-hf-enabled" /><span>启用</span></label>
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
      <span style="min-width:300px;flex:1">
        <strong>表达学习与群黑话（MaiBot）</strong>
        <small id="experiment-maibot-ln-state">读取中…</small>
        <small>只在活跃时段、按随机间隔学习；自带 02 人设护栏（拦截发嗲、波浪号、脏话、客服腔与注入），黑话仅在当前话题命中时才注入提示词。</small>
        <details style="margin-top:6px">
          <summary class="muted" style="cursor:pointer">学习参数</summary>
          <div class="field-row" style="margin-top:8px">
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
        <details style="margin-top:6px">
          <summary class="muted" style="cursor:pointer">已学内容</summary>
          <div id="maibot-ln-peek"></div>
        </details>
        <div class="settings-actions" style="margin-top:6px">
          <button type="button" class="btn btn-small" id="maibot-ln-run">立即学习</button>
          <button type="button" class="btn btn-small" id="maibot-ln-reset">清空已学内容</button>
          <span class="muted" id="maibot-ln-result"></span>
        </div>
      </span>
      <span class="settings-actions" style="margin:0;align-items:center">
        <label class="checkbox-row" style="margin:0"><input type="checkbox" id="cfg-maibot-ln-enabled" /><span>启用</span></label>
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
      <span style="min-width:300px;flex:1">
        <strong>人物事实核验</strong>
        <small id="experiment-maibot-fact-state">读取中…</small>
        <small>写入人物长期印象前先核验：拦截临时安排、玩梗调侃、疑问句、提示词注入与第三方主语错归。</small>
      </span>
      <span class="settings-actions" style="margin:0;align-items:center">
        <label class="checkbox-row" style="margin:0"><input type="checkbox" id="cfg-maibot-fact-enabled" /><span>启用</span></label>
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
      row.querySelector('#maibot-ln-reset')?.addEventListener('click', async () => {
        if (!window.confirm('确定清空已学到的全部表达与黑话？此操作不可撤销。')) return;
        try {
          await api('/api/style-distill/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) });
          if (result) result.textContent = '已清空';
          await refreshRow(row, fillLearners);
        } catch (error) {
          if (result) result.textContent = `失败：${error?.message || error}`;
        }
      });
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

  const observer = new MutationObserver(scheduleEnsure);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', scheduleEnsure, { once: true });
  scheduleEnsure();
})();
