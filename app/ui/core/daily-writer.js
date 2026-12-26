import { esc } from './dom.js';

const ACP_MODELS = ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium', 'gemini-4-neon', 'claude-sonnet-5-5', 'claude-opus-5-5'];

function dailyWriterFields(config) {
  const view = config?.runtime?.dailyWriter;
  if (!view) return '';
  const follow = view.mode === 'follow';
  const model = view.model;
  const provider = Array.isArray(config.providers) && config.providers.find(p => p?.id === config.api?.provider);
  const options = view.channel === 'acp' ? ACP_MODELS : (Array.isArray(provider?.models) ? provider.models : []).map(m => m?.id || m);
  const levels = [...new Set(['on', ...view.levels, view.thinking])];
  const label = { on: '通道默认', off: '关闭' };
  return `
    <div class="field" data-daily-writer data-channel="${esc(view.channel)}">
      <label class="checkbox-row"><input type="checkbox" id="daily-writer-follow"${follow ? ' checked' : ''} />
        <span>每日动态跟随主对话模型和公共写作档位</span></label>
      <div class="field-row"${follow ? ' hidden' : ''}>
        <label class="field"><span>动态专用模型</span>
          <input id="daily-writer-model" type="text" list="daily-writer-models" maxlength="160"
            placeholder="当前通道的模型 ID" value="${esc(model)}" />
          <datalist id="daily-writer-models">${[...new Set([model, ...options])].filter(Boolean)
    .map(m => `<option value="${esc(m)}"></option>`).join('')}</datalist></label>
        <label class="field"><span>动态思考档位</span>
          <select id="daily-writer-thinking">${levels.map(level =>
    `<option value="${esc(level)}"${view.thinking === level ? ' selected' : ''}>${esc(label[level] || level)}</option>`
  ).join('')}</select></label>
      </div>
      <div class="hint">${esc(view.error || '取消勾选后，换主对话模型或预设会保留原动态设置。共用当前通道，实际档位以模型支持为准。')}</div>
    </div>`;
}

function bindDailyWriter(root = document) {
  const box = root.querySelector('[data-daily-writer]');
  if (!box) return;
  box.addEventListener('input', () => { box.dataset.changed = '1'; });
  box.addEventListener('change', () => {
    box.dataset.changed = '1';
    box.querySelector('.field-row').hidden = box.querySelector('#daily-writer-follow').checked;
  });
}

// 动态页和调度面板共用一个窄补丁，未编辑时不把旧快照写回服务器。
function dailyWriterPatch(root = document, apply = false) {
  const box = root.querySelector('[data-daily-writer]');
  if (!box || (!apply && !box.dataset?.changed)) return null;
  if (box.querySelector('#daily-writer-follow').checked) return { mode: 'follow' };
  return {
    mode: 'fixed', channel: box.dataset.channel, model: box.querySelector('#daily-writer-model').value.trim(),
    thinking: box.querySelector('#daily-writer-thinking').value
  };
}

export { ACP_MODELS, bindDailyWriter, dailyWriterFields, dailyWriterPatch };
