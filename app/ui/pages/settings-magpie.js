import { api } from '../core/api.js';
import { $, $$, esc } from '../core/dom.js';
import { hostOfUrl } from '../core/format.js';
import { state } from '../core/state.js';

const THINKING_ORDER = ['off', 'low', 'medium', 'high', 'max'];
const THINKING_LABELS = { off: '关', low: '低', medium: '中', high: '高', max: '最高' };

function magpieStatusText(magpieStatus, enabled) {
  if (!enabled) return '未接入：打开后可自动读取 Magpie 网关暴露的模型并在控制台直接自选、调节思考程度。';
  if (!magpieStatus) return '已开启接入，点击右侧「刷新 Magpie 模型」即可读取网关模型。';
  if (magpieStatus.ok) return `已连接 (${magpieStatus.baseUrl}) · 已同步 ${magpieStatus.count} 个可用模型`;
  return `连接异常 (${magpieStatus.baseUrl})：${magpieStatus.error || '无法访问网关'}`;
}

function levelsForMagpieModel(provider, modelId) {
  const raw = Array.isArray(provider?.modelReasoning?.[modelId]) ? provider.modelReasoning[modelId] : [];
  const mapped = [];
  for (const item of raw) {
    const norm = String(item || '').trim().toLowerCase();
    const v = norm === 'xhigh' ? 'max' : (norm === 'none' ? 'off' : norm);
    if (THINKING_ORDER.includes(v) && !mapped.includes(v)) mapped.push(v);
  }
  if (!mapped.length) return ['low', 'medium', 'high', 'max'];
  mapped.sort((a, b) => THINKING_ORDER.indexOf(a) - THINKING_ORDER.indexOf(b));
  return mapped;
}

function currentMagpieThinking(c, baseUrl) {
  const host = hostOfUrl(baseUrl) || '127.0.0.1:3425';
  const raw = c?.api?.thinkingByService?.[host] ?? c?.api?.thinking;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      split: true,
      active: raw.chat || raw.default || 'high',
      judge: raw.judge || raw.default || 'low'
    };
  }
  return {
    split: false,
    active: typeof raw === 'string' ? raw : 'on',
    judge: ''
  };
}

export function renderMagpieBridgeCard(c, magpieStatus = null) {
  const m = c?.magpie || {};
  const enabled = m.enabled === true;
  const quotaAlertEnabled = m.quotaAlertEnabled !== false;
  const baseUrl = m.baseUrl || 'http://127.0.0.1:3425/v1';
  const hint = magpieStatusText(magpieStatus, enabled);
  const mp = enabled ? (state.providers || []).find((p) => p.id === 'magpie') : null;
  const models = Array.isArray(mp?.models) ? mp.models : [];
  const isActiveMagpie = c?.api?.provider === 'magpie';
  const selectedOk = isActiveMagpie && models.includes(c?.api?.model);
  const activeModel = selectedOk ? c.api.model : (models[0] || '');

  let quickHtml = '';
  if (enabled && models.length > 0) {
    const optionsHtml = [
      ...(selectedOk ? [] : ['<option value="" selected disabled>选择 Magpie 模型以立即切换…</option>']),
      ...models.map((id) => {
        const label = mp?.modelNames?.[id] || id;
        const sel = selectedOk && c.api.model === id ? ' selected' : '';
        return `<option value="${esc(id)}"${sel}>${esc(label)}</option>`;
      })
    ].join('');
    const th = currentMagpieThinking(c, baseUrl);
    const levels = levelsForMagpieModel(mp, activeModel);
    const buttonsHtml = levels.map((lv) => {
      const cls = lv === th.active ? 'btn btn-primary btn-small' : 'btn btn-small';
      return `<button type="button" class="${cls}" data-magpie-effort="${esc(lv)}">${esc(THINKING_LABELS[lv] || lv)}</button>`;
    }).join('');
    const effortHint = th.split
      ? `当前为分任务设档：此处快捷调节「聊天/写作」思考档位（后台判断保持 ${THINKING_LABELS[th.judge] || th.judge}；下方「高级：思考模式」可分别细调）。`
      : '当前为统一思考档位：点选即时生效。';
    quickHtml = `
      <div id="magpie-quick-controls" style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border);display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="muted" style="font-size:var(--fs-sm);min-width:64px">当前模型</span>
          <select id="magpie-model-select" style="flex:1;min-width:180px">${optionsHtml}</select>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="muted" style="font-size:var(--fs-sm);min-width:64px">思考程度</span>
          <div id="magpie-effort-group" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">${buttonsHtml}</div>
        </div>
        <div class="hint" id="magpie-effort-hint" style="margin:0">${esc(effortHint)}</div>
      </div>`;
  }

  return `
    <div class="field" id="magpie-bridge-card" style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:var(--bg-soft, transparent)">
      <div class="checkbox-row" style="margin-bottom:6px">
        <input type="checkbox" id="cfg-magpie-enabled" ${enabled ? 'checked' : ''} />
        <label for="cfg-magpie-enabled"><b>接入 Magpie 本地网关</b>（打开后，Magpie 中配置的模型会作为「Magpie 网关」供应商出现在上方模型列表里，也可在此直接选模与调思考档位）</label>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <input type="text" id="cfg-magpie-url" value="${esc(baseUrl)}" placeholder="http://127.0.0.1:3425/v1" style="flex:1" />
        <button type="button" class="btn btn-small" id="magpie-refresh-btn">刷新 Magpie 模型</button>
      </div>
      <div class="hint" id="magpie-status-hint" style="margin-top:6px">${esc(hint)}</div>${quickHtml}
      <div class="checkbox-row" style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border)">
        <input type="checkbox" id="cfg-magpie-quota-alert" ${quotaAlertEnabled ? 'checked' : ''} />
        <label for="cfg-magpie-quota-alert"><b>Antigravity 额度不足私聊提醒</b>（5 小时或周限额任一低于 10% 时自动私聊提醒，每 20 分钟巡检一次）</label>
      </div>
    </div>`;
}

export function bindMagpieBridgeEvents({ loadSettings }) {
  const toggle = $('#cfg-magpie-enabled');
  const quotaAlertToggle = $('#cfg-magpie-quota-alert');
  const urlInput = $('#cfg-magpie-url');
  const refreshBtn = $('#magpie-refresh-btn');
  const modelSelect = $('#magpie-model-select');
  const setHint = (msg) => { const el = $('#magpie-status-hint'); if (el) el.textContent = msg; };
  const readBaseUrl = () => String(urlInput?.value || 'http://127.0.0.1:3425/v1').trim() || 'http://127.0.0.1:3425/v1';

  if (toggle) {
    toggle.addEventListener('change', async () => {
      const enabled = !!toggle.checked;
      const baseUrl = readBaseUrl();
      setHint(enabled ? '正在开启并读取 Magpie 模型…' : '正在关闭 Magpie 网关接入…');
      try {
        await api('/api/config', { method: 'POST', body: JSON.stringify({ magpie: { enabled, baseUrl } }) });
        await loadSettings();
      } catch (e) {
        setHint(`操作失败：${e?.message || e}`);
      }
    });
  }

  if (quotaAlertToggle) {
    quotaAlertToggle.addEventListener('change', async () => {
      const quotaAlertEnabled = !!quotaAlertToggle.checked;
      quotaAlertToggle.disabled = true;
      setHint(quotaAlertEnabled ? '正在开启 Antigravity 额度不足私聊提醒…' : '正在关闭 Antigravity 额度不足私聊提醒…');
      try {
        await api('/api/config', { method: 'POST', body: JSON.stringify({ magpie: { quotaAlertEnabled } }) });
        await loadSettings();
      } catch (e) {
        quotaAlertToggle.checked = !quotaAlertEnabled;
        quotaAlertToggle.disabled = false;
        setHint(`操作失败：${e?.message || e}`);
      }
    });
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', async () => {
      const baseUrl = readBaseUrl();
      refreshBtn.disabled = true;
      setHint('正在刷新 Magpie 模型列表…');
      try {
        if (toggle?.checked) {
          await api('/api/config', { method: 'POST', body: JSON.stringify({ magpie: { enabled: true, baseUrl } }) });
        }
        const data = await api('/api/providers?refresh=1');
        state.providers = data.providers || [];
        state.magpieStatus = data.magpie || null;
        await loadSettings();
      } catch (e) {
        setHint(`刷新失败：${e?.message || e}`);
      } finally {
        refreshBtn.disabled = false;
      }
    });
  }

  if (modelSelect) {
    modelSelect.addEventListener('change', async () => {
      const model = String(modelSelect.value || '').trim();
      if (!model) return;
      const baseUrl = readBaseUrl();
      modelSelect.disabled = true;
      setHint(`正在切换到 Magpie 模型 ${model}…`);
      try {
        await api('/api/config', {
          method: 'POST',
          body: JSON.stringify({ api: { provider: 'magpie', baseUrl, apiFormat: 'openai', model } })
        });
        await loadSettings();
      } catch (e) {
        modelSelect.disabled = false;
        setHint(`切换模型失败：${e?.message || e}`);
      }
    });
  }

  for (const btn of $$('#magpie-effort-group button[data-magpie-effort]')) {
    btn.addEventListener('click', async () => {
      const level = String(btn.dataset.magpieEffort || '').trim();
      if (!level) return;
      const baseUrl = readBaseUrl();
      const host = hostOfUrl(baseUrl) || '127.0.0.1:3425';
      const cur = state.config?.api?.thinkingByService?.[host] ?? state.config?.api?.thinking;
      const nextThinking = (cur && typeof cur === 'object' && !Array.isArray(cur))
        ? { ...cur, chat: level, write: level }
        : level;
      btn.disabled = true;
      setHint(`正在切换思考程度为「${THINKING_LABELS[level] || level}」…`);
      try {
        await api('/api/config', {
          method: 'POST',
          body: JSON.stringify({ api: { thinking: nextThinking, thinkingByService: { [host]: nextThinking } } })
        });
        await loadSettings();
      } catch (e) {
        btn.disabled = false;
        setHint(`调整思考程度失败：${e?.message || e}`);
      }
    });
  }
}
