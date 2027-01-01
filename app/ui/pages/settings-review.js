import { api, configRevision } from '../core/api.js';
import { $ } from '../core/dom.js';
import { syncSettingsSaveBar } from '../core/dom-util.js';
import { state } from '../core/state.js';
import { hasUnsavedModelReplacement } from './model-replacement.js';

const reviewSections = {
  api: '模型 API', magpie: '模型网关', providerKeys: '服务商密钥', asr: '语音识别',
  tts: '语音回复', imageGen: '图片生成', dailyMoments: '每日动态',
  adminBriefing: '管理员早报', groupDigest: '群日报', server: '控制台', store: '存储',
  conversation: '会话', plugins: '插件', mcp: '外部工具', timeControl: '时间管理', proactive: '主动任务',
  identityPilot: '身份设置', slangPilot: '群聊词库', incidentPilot: '事件处理',
  allow: '白名单', deny: '禁用名单', blocklist: '屏蔽名单', settings: '其他设置'
};
const reviewImpacts = {
  model: '模型请求', speech: '语音与生成', writer: '动态写作', schedule: '定时调度',
  prices: '价格与用量', credentials: '凭据更新', restart: '需要重启', storage: '存储策略',
  threads: '会话模式', plugins: '插件', mcp: '外部工具', indexes: '索引',
  proactive: '主动任务', settings: '应用设置'
};

function supportsConfigReview(section) {
  return ['api', 'asr', 'moments'].includes(section);
}

function reviewMessage(message) {
  const node = $('#cfg-save-result');
  if (node) node.textContent = node.title = message;
}

// The modal never receives patch values, arbitrary field labels or remote errors.
function reviewDialog(plan, onConfirm, onDismiss) {
  const dialog = document.createElement('dialog');
  dialog.id = 'cfg-review';
  dialog.setAttribute('aria-labelledby', 'cfg-review-heading');
  dialog.innerHTML = `
    <span class="cfg-review-label">保存前检查</span>
    <h2 id="cfg-review-heading"></h2>
    <div class="cfg-review-list">
      <h3>变更分区</h3><p data-review-sections></p>
      <h3>生效范围</h3><p data-review-impacts></p>
    </div>
    <p data-review-status role="status"></p>
    <footer>
      <button type="button" class="btn" id="cfg-review-cancel" autofocus>继续编辑</button>
      <button type="button" class="btn btn-primary" id="cfg-review-confirm">确认保存</button>
    </footer>`;
  const labels = (input, map) => [...new Set((Array.isArray(input) ? input : [])
    .filter(key => typeof key === 'string' && Object.hasOwn(map, key))
    .map(key => map[key]))].join('、');
  const changes = labels(plan.changedSections, reviewSections);
  const impacts = labels(plan.impacts, reviewImpacts);
  $('#cfg-review-heading', dialog).textContent = changes ? '确认这次变更' : '没有变更';
  $('[data-review-sections]', dialog).textContent = changes || '当前分区与生效配置一致';
  $('[data-review-impacts]', dialog).textContent = impacts || (changes ? '应用设置' : '无需保存');
  const status = $('[data-review-status]', dialog);
  status.textContent = (plan.restart?.length ? '部分变更需重启。' : '') + '尚未写入，未验证上游可用性。';
  const dismiss = $('#cfg-review-cancel', dialog);
  const confirm = $('#cfg-review-confirm', dialog);
  confirm.hidden = !changes;
  dismiss.addEventListener('click', onDismiss);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!confirm.disabled) onDismiss();
  });
  confirm.addEventListener('click', () => {
    if (!changes || confirm.disabled) return;
    dismiss.disabled = confirm.disabled = true;
    status.textContent = '正在提交已核对的变更…';
    onConfirm();
  });
  document.body.appendChild(dialog);
  dialog.showModal();
  return dialog;
}

function reviewError(e) {
  if (e?.code === 'CONFIG_REMOTE') return '变更可能导致控制台无法远程打开，已阻止保存。';
  if (e?.status === 409 || e?.code === 'CONFIG_STALE') return '配置已变化或版本过期。草稿已保留，请核对后重读配置。';
  if (e?.status === 503) return '服务暂不可用，请稍后重新检查。';
  if (e?.status === 401 || e?.status === 403) return '授权已失效，请登录后重新检查。';
  if (e?.code === 'CONFIG_PROVIDER') return '服务商或密钥归属有误，请核对服务地址。';
  if (e?.code === 'CONFIG_TOO_LARGE' || e?.status === 413) return '变更内容过大，请精简后重新检查。';
  if (e?.code === 'CONFIG_WRITE_FAILED') return '保存失败，草稿已保留。请检查服务状态。';
  if (e?.status === 400) return '配置不符合要求，请核对当前分区。';
  return '检查未完成，请稍后重试。';
}

// A new revision can only be used on a newly rendered form. Its independent
// replacement editor keeps its own unsaved rows, rules and per-chain revisions.
function refreshReviewedForm(config, render, message) {
  const previous = $('#model-replacement-editor');
  const keep = previous && hasUnsavedModelReplacement();
  const saved = keep && {
    modelReplacementDraft: state.modelReplacementDraft,
    modelReplacementTriggerDraft: state.modelReplacementTriggerDraft,
    modelReplacementDirty: state.modelReplacementDirty,
    modelReplacementTriggerDirty: state.modelReplacementTriggerDirty
  };
  state.config = config;
  state.settingsDirty = false;
  state.thinkingTouched = false;
  state.thinkingTouchedHost = '';
  render();
  if (keep) {
    Object.assign(state, saved);
    $('#model-replacement-editor')?.replaceWith(previous);
  }
  reviewMessage(message);
  syncSettingsSaveBar();
}

function bindConfigReview(button, collect, render) {
  const initial = state.config;
  let revision = configRevision(initial);
  const section = state.settingsSection || 'api';
  const form = $('#settings-form');
  let cancel;
  let publishing = false;
  let uncertain = false;
  const epoch = state.settingsFormEpoch;
  const current = () => button.isConnected && state.tab === 'settings'
    && (state.settingsSection || 'api') === section
    && (section !== 'asr' || (state.settingsFormEpoch === epoch && $('#settings-form') === form
      && $('#save-cfg-btn') === button && state.config === initial && configRevision(initial) === revision));
  // Only listen on the persistent container while a check is in progress.
  button.addEventListener('click', async () => {
    if (!current() || publishing) return;
    cancel?.();
    revision = configRevision(initial);
    if (uncertain || api.protection !== 'scoped-v1' || !revision || state.config !== initial) {
      reviewMessage('当前版本无法确认。草稿已保留，请核对后重读配置。');
      return;
    }
    let draft;
    try { draft = JSON.stringify(collect()); } catch (error) {
      reviewMessage(error.reviewHint || '请检查当前分区的输入。');
      return;
    }
    const signed = section === 'api' && ['prices', 'feeds'].filter(key => api.deviceReady?.(initial, key));
    const proof = signed.length ? { configSnapshot: initial, headers: { 'x-config-operation': signed.join(' ') } } : {};
    const controller = new AbortController();
    const { signal } = controller;
    let disposed = false;
    const observer = new MutationObserver(() => { if (!current()) stop(); });
    let dialog;
    let timer;
    let edited = false;
    function stop() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      controller.abort();
      observer.disconnect();
      form.removeEventListener('input', changed);
      form.removeEventListener('change', changed);
      window.removeEventListener('pagehide', stop);
      if (dialog?.open) dialog.close();
      dialog?.remove();
      button.removeAttribute('aria-busy');
      button.textContent = '检查变更';
      cancel = null;
    }
    function changed() {
      edited = true;
      if (publishing) return;
      stop();
      if (current()) reviewMessage('草稿已修改，请重新检查。');
    }
    const editEpoch = state.settingsEditEpoch;
    function unchanged() {
      if (section === 'asr' && editEpoch !== state.settingsEditEpoch) return false;
      if (!current() || edited || state.config !== initial || revision !== configRevision(initial)) return false;
      try { return JSON.stringify(collect()) === draft; } catch { return false; }
    }
    async function submit() {
      if (signal.aborted || publishing) return;
      if (!unchanged()) { changed(); return; }
      publishing = true;
      let applied = false;
      let message;
      try {
        let result;
        try {
          timer = setTimeout(() => controller.abort(), 30000);
          result = await api('/api/config/commit', { ...proof,
            method: 'POST', signal, body: JSON.stringify({ ...JSON.parse(draft), revision: plan.revision })
          });
          if (result?.committed !== true || !result.ok) throw new Error();
          applied = true;
          message = result.restart?.length ? '已保存，部分设置需重启' :
            result.warnings?.length ? '已保存，请检查运行状态' : '已保存 ✓';
        } catch (error) {
          if (error?.data?.committed === false) {
            if (current()) reviewMessage(reviewError(error));
            return;
          }
          applied = error?.data?.committed === true;
          uncertain = !applied;
          message = applied ? '已保存，部分热更新失败。请检查运行状态。'
            : '保存结果未确认。请重读配置并核对，未自动重试。';
        } finally { clearTimeout(timer); }
        if (disposed || !current()) return;
        // Always read back after a possible commit. Never rebase a stale form
        // after a lost response or a concurrent edit, even if GET succeeded.
        let fresh, prices;
        try {
          const timeout = AbortSignal.timeout(10000);
          if (signed.length && applied) {
            fresh = await api.readReceipt(result, signed[0], timeout);
            if (disposed || !current() || !unchanged()) return;
            prices = await api.readPrices(fresh);
          } else {
            fresh = await api('/api/config', { cache: 'no-store', signal: timeout });
          }
        } catch { /* keep the visible draft and require an explicit reload */ }
        if (disposed || !current()) return;
        if (!applied || (signed.length && !api.pricesMatch?.(fresh, prices)) || !unchanged() || !configRevision(fresh) || !fresh?.api) {
          uncertain = true;
          reviewMessage(applied ? '已写入，当前草稿未覆盖，请重读配置核对。' : message);
          return;
        }
        if (JSON.parse(draft).keyIntent) {
          const provider = state.providers?.find(item => item.id === initial.api?.provider);
          if (provider) provider.hasKey = true;
        }
        if (prices) state.modelPrices = prices;
        refreshReviewedForm(fresh, render, message);
      } finally {
        publishing = false;
        stop();
      }
    }

    cancel = stop;
    observer.observe(form, { childList: true, subtree: true });
    const view = $('#view-settings');
    if (view) observer.observe(view, { attributes: true, attributeFilter: ['class', 'hidden'] });
    window.addEventListener('pagehide', stop);
    form.addEventListener('input', changed);
    form.addEventListener('change', changed);
    button.setAttribute('aria-busy', 'true');
    button.textContent = '重新检查';
    reviewMessage('正在检查…');
    timer = setTimeout(() => {
      stop();
      if (current()) reviewMessage('检查超时，请重试。');
    }, 10000);
    let plan;
    try {
      plan = await api('/api/config/preview', { ...proof,
        method: 'POST', signal, body: JSON.stringify({ ...JSON.parse(draft), revision })
      });
      if (signal.aborted) return;
      clearTimeout(timer);
      if (!unchanged()) { changed(); return; }
      if (!plan?.ok || !plan.revision || !Array.isArray(plan.changedSections)) throw new Error();
      button.removeAttribute('aria-busy');
      reviewMessage(plan.changedSections.length ? '已检查，等待确认' : '没有变更');
      dialog = reviewDialog(plan, submit, () => {
        stop();
        if (current()) reviewMessage('未写入，草稿已保留');
      });
    } catch (error) {
      if (signal.aborted) return;
      stop();
      if (current()) reviewMessage(reviewError(error));
    }
  });
}

export { bindConfigReview, supportsConfigReview };
