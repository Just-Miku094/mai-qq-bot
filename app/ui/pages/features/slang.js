import { api } from '../../core/api.js';
import { $, $$, esc } from '../../core/dom.js';

function paintSlangPage(c, status, {
  switchTab, setHtmlIfChanged, iconSvg, fmtTok, state, saveSlangFeatureConfig,
  loadSlangFeaturePage
}) {
  const box = $('#slang-page');
  if (!box) return;
  const slang = c.slangPilot || {};
  const __html = `
    <div class="asset-head">
      <div><h2>黑话研究</h2><span class="muted">${status.active ? `运行中 · 待研究 ${fmtTok(status.pendingResearch)} · 待入库 ${fmtTok(status.pendingAdmission)}` : status.enabled ? `启动失败${status.error ? `：${esc(status.error)}` : ''}` : '当前已停用'}</span></div>
      <button type="button" class="btn btn-small" id="slang-feature-refresh" title="刷新黑话状态" aria-label="刷新黑话状态">${iconSvg('refresh', { size: 15 })}<span>刷新</span></button>
    </div>
    <section class="control-section">
      <div class="control-section-title">
        <div><h3>研究设置</h3><span class="muted">启停由“设置 → 实验功能”统一控制</span></div>
        <button type="button" class="btn btn-primary btn-small" id="slang-feature-save">保存研究设置</button>
      </div>
      <div class="field-row">
        <div class="field"><label>审批管理员 QQ</label>
          <span class="hint u-m-0">统一在「设置 → 模型 API → 全局管理员 QQ」里配置
            <button type="button" class="link-btn" data-open-settings="api">去设置</button></span>
          <input type="hidden" id="cfg-slang-owner" data-global-admin-mirror="true" value="${esc(slang.ownerUin || c.identityPilot?.friendProposal?.ownerUin || '')}" /></div>
        <div class="field"><label>最少出现次数</label><input type="number" id="cfg-slang-min-occurrences" min="2" max="20" value="${esc(slang.minOccurrences ?? 3)}" /></div>
        <div class="field"><label>最少发言人数</label><input type="number" id="cfg-slang-min-speakers" min="1" max="20" value="${esc(slang.minSpeakers ?? 2)}" /></div>
        <div class="field"><label>统计窗口（小时）</label><input type="number" id="cfg-slang-window-hours" min="1" max="720" value="${esc(slang.windowHours ?? 72)}" /></div>
      </div>
      <div class="field-row">
        <div class="field"><label>待处理总上限</label><input type="number" id="cfg-slang-max-pending" min="1" max="500" value="${esc(slang.maxPending ?? 100)}" /></div>
        <div class="field"><label>每群每日新增上限</label><input type="number" id="cfg-slang-daily-limit" min="1" max="50" value="${esc(slang.perChatDailyLimit ?? 5)}" /></div>
        <div class="field"><label>拒绝冷却天数</label><input type="number" id="cfg-slang-reject-cooldown" min="1" max="365" value="${esc(slang.rejectCooldownDays ?? 14)}" /></div>
        <div class="field"><label>每词证据上限</label><input type="number" id="cfg-slang-max-evidence" min="3" max="30" value="${esc(slang.maxEvidence ?? 12)}" /></div>
      </div>
      <div class="checkbox-row">
        <input type="checkbox" id="cfg-slang-web-research" ${slang.webResearch !== false ? 'checked' : ''} />
        <label for="cfg-slang-web-research">管理员批准后联网研究</label>
      </div>
      <div class="field-row">
        <div class="field"><label>搜索结果上限</label><input type="number" id="cfg-slang-search-results" min="1" max="10" value="${esc(slang.maxSearchResults ?? 5)}" /></div>
        <div class="field"><label>正文抓取页数</label><input type="number" id="cfg-slang-fetch-pages" min="0" max="3" value="${esc(slang.maxFetchPages ?? 2)}" /></div>
        <div class="field"><label>格式纠正轮数</label><input type="number" id="cfg-slang-research-rounds" min="1" max="3" value="${esc(slang.maxResearchRounds ?? 2)}" /></div>
      </div>
      <div class="settings-actions">
        <button type="button" class="btn btn-small" data-open-slang-assets="slang-research">查看研究队列</button>
        <button type="button" class="btn btn-small" data-open-slang-assets="slang">查看黑话资产</button>
        <span class="hint" id="slang-feature-save-result"></span>
      </div>
    </section>`;
  if (!setHtmlIfChanged(box, __html)) return;
  $('#slang-feature-refresh')?.addEventListener('click', () => loadSlangFeaturePage());
  $('#slang-feature-save')?.addEventListener('click', saveSlangFeatureConfig);
  $$('[data-open-slang-assets]', box).forEach((button) => {
    button.addEventListener('click', () => {
      state.assetKind = button.dataset.openSlangAssets;
      state.assetDetail = null;
      switchTab('assets');
    });
  });
}

async function persistSlangSettings({ syncGraduatedFeatureNavigation, clampInt, state, loadSlangFeaturePage }) {
  const c = state.config || await api('/api/config');
  const value = (selector, fallback = '') => $(selector)?.value ?? fallback;
  const patch = {
    slangPilot: {
      ...(c.slangPilot || {}),
      ownerUin: value('#cfg-slang-owner').trim(),
      minOccurrences: clampInt(value('#cfg-slang-min-occurrences'), 2, 20, 3),
      minSpeakers: clampInt(value('#cfg-slang-min-speakers'), 1, 20, 2),
      windowHours: clampInt(value('#cfg-slang-window-hours'), 1, 720, 72),
      maxPending: clampInt(value('#cfg-slang-max-pending'), 1, 500, 100),
      perChatDailyLimit: clampInt(value('#cfg-slang-daily-limit'), 1, 50, 5),
      rejectCooldownDays: clampInt(value('#cfg-slang-reject-cooldown'), 1, 365, 14),
      maxEvidence: clampInt(value('#cfg-slang-max-evidence'), 3, 30, 12),
      webResearch: $('#cfg-slang-web-research')?.checked !== false,
      maxSearchResults: clampInt(value('#cfg-slang-search-results'), 1, 10, 5),
      maxFetchPages: clampInt(value('#cfg-slang-fetch-pages'), 0, 3, 2),
      maxResearchRounds: clampInt(value('#cfg-slang-research-rounds'), 1, 3, 2)
    }
  };
  const result = $('#slang-feature-save-result');
  if (result) result.textContent = '保存中…';
  try {
    const response = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify(patch)
    });
    state.config = response.config;
    syncGraduatedFeatureNavigation(state.config);
    await loadSlangFeaturePage();
  } catch (error) {
    if (result) result.textContent = `保存失败：${error.message}`;
  }
}

function beginSlangPage() {
  const box = $('#slang-page');
  if (!box) return;
  box.__renderedHtml = null;   // 与 setBoxError 同理：直接写 innerHTML 就得清去重缓存，
  box.innerHTML = '<div class="empty-hint">正在读取黑话研究配置…</div>';   // 否则下轮 HTML 与缓存相同会被跳过
  return box;
}

function requestSlangPage() {
  return Promise.all([
    api('/api/config'),
    api('/api/slang-pilot/status')
  ]);
}

export { beginSlangPage, requestSlangPage, paintSlangPage, persistSlangSettings };
