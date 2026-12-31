'use strict';

// 一次查询及其返回的选项只属于这份表单。服务 A → B → A 即使值相同也必须重新查询。
function watchTranscriptionList({ $, state, button, hint, pick, field, url, invalidate }) {
  const controller = new AbortController();
  const config = state?.config;
  const epoch = state?.settingsFormEpoch;
  const mode = $('#cfg-asr-mode');
  const service = $('#cfg-asr-service');
  const modeValue = mode?.value;
  const serviceValue = service?.value;
  const form = $('#settings-form');
  const view = $('#view-settings');
  const inputs = ['mode', 'service', 'baseurl', 'key', 'appid', 'secretid', 'secretkey']
    .map(name => ['#cfg-asr-' + name, $('#cfg-asr-' + name)]);
  const current = () => !controller.signal.aborted && button.isConnected
    && (!state || (state.tab === 'settings' && state.settingsSection === 'asr' && state.settingsFormEpoch === epoch && state.config === config))
    && !view?.hidden && !view?.inert && mode?.value === modeValue && service?.value === serviceValue
    && $('#asr-fetch-models-btn') === button && $('#cfg-asr-model') === field
    && $('#cfg-asr-model-pick') === pick && $('#asr-models-hint') === hint
    && inputs.every(([selector, node]) => $(selector) === node)
    && $('#cfg-asr-baseurl')?.value.trim() === url;
  const observer = new MutationObserver(() => { if (!current()) invalidate(); });
  if (form) observer.observe(form, { childList: true, subtree: true });
  if (view) observer.observe(view, { childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'inert'] });
  window.addEventListener('pagehide', invalidate);
  for (const [, el] of inputs) {
    el?.addEventListener('input', invalidate);
    el?.addEventListener('change', invalidate);
  }
  return {
    current, signal: controller.signal,
    stop() {
      observer.disconnect();
      window.removeEventListener('pagehide', invalidate);
      for (const [, el] of inputs) {
        el?.removeEventListener('input', invalidate);
        el?.removeEventListener('change', invalidate);
      }
      controller.abort();
    }
  };
}

// 脚本直接写 .value 不会触发 input/change。仅在本次列表闭包里保留变化检测用的
// 64 位校验值，选择时同步复核，不缓存明文，也不用作身份认证。
function transcriptionKeyStamp(value) {
  let stamp = 0xcbf29ce484222325n;
  for (let i = 0; i < value.length; i++) {
    stamp = ((stamp ^ BigInt(value.charCodeAt(i))) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return stamp;
}

function bindTranscriptionModels({ api, enteredCredential, $, esc, state }) {
  const snapshot = state?.config;
  const button = $('#asr-fetch-models-btn');
  if (!button) return;
  const hint = $('#asr-models-hint');
  const pick = $('#cfg-asr-model-pick');
  const field = $('#cfg-asr-model');
  let active;
  function reset() {
    if (pick) { pick.hidden = true; pick.innerHTML = ''; pick.onchange = null; }
    if (hint) { hint.hidden = true; hint.textContent = ''; }
    button.disabled = false;
  }
  button.addEventListener('click', async () => {
    if (!button.isConnected || button.disabled || $('#asr-fetch-models-btn') !== button) return;
    active?.stop();
    active = null;
    reset();
    const address = $('#cfg-asr-baseurl');
    if (address?.asrTargetCurrent?.() === false) {
      if (hint) {
        hint.hidden = false;
        hint.textContent = '识别服务或地址已变化，请重新选择服务并核对凭据。';
      }
      return;
    }
    if (snapshot !== state?.config || api.protection !== 'scoped-v1') {
      if (hint) { hint.hidden = false; hint.textContent = '配置已变化，请保留草稿并刷新后再试。'; }
      return;
    }
    const url = address?.value?.trim() || '';
    if (!url) {
      if (hint) {
        hint.hidden = false;
        hint.textContent = '这一家（如火山 Seed-ASR）不用选模型，也就没有列表可拉；'
          + '只有 OpenAI 兼容的服务才需要：先在「服务预设」里选硅基流动 / Groq，或自己填服务地址。';
      }
      return;
    }
    const owner = watchTranscriptionList({ $, state, button, hint, pick, field, url, invalidate });
    active = owner;
    function release() {
      if (active !== owner) return;
      active = null;
      owner.stop();
    }
    function invalidate() {
      if (active !== owner) return;
      release();
      reset();
    }
    function valid() {
      if (active !== owner) return false;
      if (owner.current()) return true;
      invalidate();
      return false;
    }
    if (!valid()) return;
    button.disabled = true;
    if (hint) { hint.hidden = false; hint.textContent = '正在从服务商拉取…'; }
    let listed = false;
    let submitted;
    try {
      submitted = enteredCredential('#cfg-asr-key');
      const res = await api('/api/asr/models', {
        configSnapshot: state?.config,
        method: 'POST', signal: owner.signal,
        body: JSON.stringify({ baseUrl: url, apiKey: submitted === '******' ? '' : submitted })
      });
      if (!valid()) return;
      if (enteredCredential('#cfg-asr-key') !== submitted) return invalidate();
      const models = res.models || [];
      if (!models.length) {
        if (hint) hint.textContent = '这家没有返回任何模型（列表是空的）。';
        return;
      }
      if (pick) {
        pick.hidden = false;
        pick.innerHTML = '<option value="">（选择一个模型）</option>'
          + models.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
        const stamp = transcriptionKeyStamp(submitted);
        pick.onchange = () => {
          if (!valid()) return;
          if (transcriptionKeyStamp(enteredCredential('#cfg-asr-key')) !== stamp) return invalidate();
          if (field && pick.value) field.value = pick.value;
        };
        listed = true;
      }
      if (hint) {
        // 被排除的语音合成（TTS）要说出来：否则用户对着官网的"语音"分类数数，会觉得我们漏了
        const ttsNote = res.ttsCount
          ? ` 另有 ${res.ttsCount} 个是文字转语音的（${(res.ttsSample || []).join('、')}${res.ttsCount > (res.ttsSample || []).length ? ' 等' : ''}）—— 它们不能转写，已排除。`
          : '';
        hint.textContent = res.speechOnly
          ? `这家有 ${res.speechCount} 个可转写的语音模型（共 ${res.total} 个模型）：${models.slice(0, 8).join('、')}${models.length > 8 ? ' …' : ''}。选一个即填入上面的模型框。${ttsNote}`
          : `这家没认出语音模型（共 ${res.total} 个），已把全部列出来；挑一个能转写的填进去，或直接手填模型名。`;
      }
    } catch (error) {
      if (!valid()) return;
      if (submitted !== undefined && enteredCredential('#cfg-asr-key') !== submitted) return invalidate();
      const denied = error?.status === 401 || error?.status === 403 || /401|403|invalid|Forbidden|Token/i.test(String(error?.message ?? error));
      if (hint) {
        hint.textContent = error?.status === 409 ? '配置已变化，请保留草稿并刷新后再试。' : denied
          ? '服务商拒绝了这次请求。请核对所选服务与 Key 后再试。'
          : '拉取失败。请稍后重试，也可以直接在上面的输入框里填写模型名。';
      }
    } finally {
      submitted = undefined;
      if (valid()) {
        button.disabled = false;
        if (!listed) release();
      }
    }
  });
}

export { bindTranscriptionModels };
