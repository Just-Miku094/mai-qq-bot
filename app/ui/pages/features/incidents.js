import { api } from '../../core/api.js';
import { INCIDENT_SEVERITY_LABELS, INCIDENT_STATE_LABELS } from '../../core/constants.js';
import { $, $$, esc } from '../../core/dom.js';

function paintIncidentPage(c, status, incidents, options, {
  loadIncidentFeaturePage, askForConfirmation, setHtmlIfChanged, iconSvg, fmtTime, fmtTok, state,
  saveIncidentFeatureConfig
}) {
  const box = $('#incident-page');
  if (!box) return;
  const settings = c.incidentPilot || {};
  const counts = status.counts || {};
  const __html = `
    <div class="asset-head">
      <div><h2>异常</h2><span class="muted">${status.active ? '异常处理试点运行中' : status.exists ? '试点已停用，保留只读日志' : '异常处理试点尚未启用'}</span></div>
      <button type="button" class="btn btn-small" id="incident-feature-refresh" title="刷新异常" aria-label="刷新异常">${iconSvg('refresh', { size: 15 })}<span>刷新</span></button>
    </div>
    <div class="asset-summary">
      <div class="asset-summary-item"><span>待处理</span><strong>${fmtTok(counts.open)}</strong><small>尚未确认或解决</small></div>
      <div class="asset-summary-item"><span>严重</span><strong>${fmtTok(counts.critical)}</strong><small>未解决严重异常</small></div>
      <div class="asset-summary-item"><span>已确认</span><strong>${fmtTok(counts.acknowledged)}</strong><small>已看到，尚未解决</small></div>
      <div class="asset-summary-item"><span>告警待发送</span><strong>${fmtTok(status.pendingNotifications)}</strong><small>OneBot 恢复后发送</small></div>
    </div>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>告警与策略</h3><span class="muted">启停由“设置 → 实验功能”统一控制</span></div>
        <button type="button" class="btn btn-primary btn-small" id="incident-feature-save">保存异常设置</button>
      </div>
      <div class="field-row">
        <div class="field"><label>告警管理员 QQ</label>
          <span class="hint u-m-0">统一在「设置 → 模型 API → 全局管理员 QQ」里配置
            <button type="button" class="link-btn" data-open-settings="api">去设置</button></span>
          <input type="hidden" id="cfg-incident-owner" data-global-admin-mirror="true" value="${esc(settings.ownerUin || '')}" /></div>
        <div class="field"><label>同类异常合并窗口（分钟）</label><input type="number" id="cfg-incident-window" min="1" max="1440" value="${esc(settings.duplicateWindowMinutes ?? 10)}" /></div>
        <div class="field"><label>已解决日志保留天数</label><input type="number" id="cfg-incident-retention" min="1" max="3650" value="${esc(settings.retentionDays ?? 90)}" /></div>
        <div class="field"><label>未知写入自动释放（天，0=关闭）</label><input type="number" id="cfg-outbox-auto-release" min="0" max="90" value="${esc(state.config?.outbox?.unknownAutoReleaseDays ?? 0)}" /></div>
      </div>
      <div class="checkbox-row"><input type="checkbox" id="cfg-incident-warnings" ${settings.notifyWarnings !== false ? 'checked' : ''} />
        <label for="cfg-incident-warnings">警告级异常也通知管理员</label></div>
      <div class="checkbox-row"><input type="checkbox" id="cfg-incident-unknown-block" ${settings.unknownWritesBlockChat === true ? 'checked' : ''} />
        <label for="cfg-incident-unknown-block">未知写入阻塞整个会话（兼容旧策略）</label></div>
      <div class="hint">关闭兼容策略后，未知旧写入仍不重试，但新消息可以继续处理。</div>
      <div class="hint" id="incident-feature-save-result"></div>
    </section>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>异常日志</h3><span class="muted">删除日志不会解除未知写入或改变会话状态</span></div>
        <div class="settings-actions u-m-0">
          <input type="text" id="incident-search" placeholder="搜索异常 / 会话 / 代码" aria-label="搜索异常" value="${esc(state.incidentQuery || '')}" />
          <select id="incident-state-filter" aria-label="异常状态">
            <option value="">全部状态</option>
            ${Object.entries(INCIDENT_STATE_LABELS).map(([value, label]) =>
              `<option value="${value}" ${state.incidentState === value ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
          <select id="incident-severity-filter" aria-label="异常等级">
            <option value="">全部等级</option>
            ${Object.entries(INCIDENT_SEVERITY_LABELS).map(([value, label]) =>
              `<option value="${value}" ${state.incidentSeverity === value ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="table-wrap"><table class="usage-table incident-table">
        <thead><tr><th>时间</th><th>等级</th><th>来源</th><th>会话</th><th>异常</th><th>次数</th><th>状态</th><th></th></tr></thead>
        <tbody>${incidents.map((incident) => `<tr>
          <td>${esc(fmtTime(incident.lastAt))}</td>
          <td><span class="incident-severity severity-${esc(incident.severity)}">${esc(INCIDENT_SEVERITY_LABELS[incident.severity] || incident.severity)}</span></td>
          <td>${esc(incident.source || '-')}</td>
          <td>${esc(incident.chatKey || '-')}</td>
          <td><details><summary>${esc(String(incident.message || incident.code || '').slice(0, 160))}${String(incident.message || '').length > 160 ? ' …（点开看全文）' : ''}</summary>
            <div class="incident-detail"><code>${esc(incident.code)}</code>
              ${incident.sessionId ? `<div>Session：${esc(incident.sessionId)}</div>` : ''}
              ${incident.operationId ? `<div>Operation：${esc(incident.operationId)}</div>` : ''}
              ${incident.notifyError ? `<div>告警：${esc(incident.notifyError)}</div>` : ''}
              ${incident.resolution ? `<div>处理：${esc(incident.resolution)}</div>` : ''}
            </div></details></td>
          <td>${fmtTok(incident.count)}</td>
          <td>${esc(INCIDENT_STATE_LABELS[incident.state] || incident.state)}</td>
          <td><div class="settings-actions incident-actions">
            ${incident.state === 'open' ? `<button type="button" class="btn btn-small" data-incident-ack="${esc(incident.id)}">确认</button>` : ''}
            ${incident.state !== 'resolved' ? `<button type="button" class="btn btn-small" data-incident-resolve="${esc(incident.id)}">解决</button>` : ''}
            ${incident.state === 'resolved' ? `<button type="button" class="icon-btn" data-incident-delete="${esc(incident.id)}" title="删除日志" aria-label="删除日志">×</button>` : ''}
          </div></td>
        </tr>`).join('')}</tbody>
      </table></div>
      ${incidents.length ? '' : '<div class="empty-hint">当前筛选条件下没有异常日志</div>'}
    </section>`;
  if (!setHtmlIfChanged(box, __html, options)) return;

  $('#incident-feature-refresh')?.addEventListener('click', () => loadIncidentFeaturePage());
  $('#incident-feature-save')?.addEventListener('click', saveIncidentFeatureConfig);
  // force：选完筛选项焦点还在这个 <select> 上，不 force 的话表格不刷新 —— 用户看到的是
  // "筛选完全没反应"，而这一屏此刻正把没筛选的那批行当筛选结果看（2026-10-04 复审 P1）
  $('#incident-search')?.addEventListener('change', (event) => {
    state.incidentQuery = String(event.target.value || '').trim();
    loadIncidentFeaturePage({ force: true });
  });
  $('#incident-state-filter')?.addEventListener('change', (event) => {
    state.incidentState = event.target.value;
    loadIncidentFeaturePage({ force: true });
  });
  $('#incident-severity-filter')?.addEventListener('change', (event) => {
    state.incidentSeverity = event.target.value;
    loadIncidentFeaturePage({ force: true });
  });
  // 三个动作都要"失败看得见"：原来没有 try/catch，请求一失败就只剩一条控制台报错 ——
  // 按钮点了没反应、行还挂着"待处理"，用户只会以为界面卡了（2026-10-08 审查）。
  // 与同文件里的保存动作同一口径：出错弹一句原文，成功后重拉列表。
  const incidentAction = (selector, run) => {
    $$(selector, box).forEach((button) => button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await run(button);
      } catch (error) {
        alert(error?.message || String(error));
      } finally {
        button.disabled = false;
      }
    }));
  };
  incidentAction('[data-incident-ack]', async (button) => {
    await api(`/api/incidents/${encodeURIComponent(button.dataset.incidentAck)}/acknowledge`, {
      method: 'POST', body: '{}'
    });
    loadIncidentFeaturePage();
  });
  incidentAction('[data-incident-resolve]', async (button) => {
    const resolution = prompt('填写处理结果');
    if (!resolution?.trim()) return;
    await api(`/api/incidents/${encodeURIComponent(button.dataset.incidentResolve)}/resolve`, {
      method: 'POST', body: JSON.stringify({ resolution: resolution.trim() })
    });
    loadIncidentFeaturePage();
  });
  incidentAction('[data-incident-delete]', async (button) => {
    if (!await askForConfirmation('删除这条已解决的异常日志？业务状态和 Session 不会被删除。')) return;
    await api(`/api/incidents/${encodeURIComponent(button.dataset.incidentDelete)}`, {
      method: 'DELETE', body: JSON.stringify({ confirm: true })
    });
    loadIncidentFeaturePage();
  });
}

async function persistIncidentSettings({ loadIncidentFeaturePage, clampInt, state }) {
  const c = state.config || await api('/api/config');
  const result = $('#incident-feature-save-result');
  if (result) result.textContent = '保存中…';
  try {
    const response = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        incidentPilot: {
          ...(c.incidentPilot || {}),
          ownerUin: $('#cfg-incident-owner')?.value?.trim() || '',
          notifyWarnings: $('#cfg-incident-warnings')?.checked !== false,
          unknownWritesBlockChat: $('#cfg-incident-unknown-block')?.checked === true,
          duplicateWindowMinutes: clampInt($('#cfg-incident-window')?.value, 1, 1440, 10),
          retentionDays: clampInt($('#cfg-incident-retention')?.value, 1, 3650, 90)
        },
        // 超期自动释放是独立配置段：默认 0（关闭），开启前要明确知道“未确认也按已发送留痕”。
        outbox: {
          ...(c.outbox || {}),
          unknownAutoReleaseDays: clampInt($('#cfg-outbox-auto-release')?.value, 0, 90, 0)
        }
      })
    });
    state.config = response.config;
    await loadIncidentFeaturePage();
  } catch (error) {
    if (result) result.textContent = `保存失败：${error.message}`;
  }
}

export { paintIncidentPage, persistIncidentSettings };
