'use strict';

function bindTranscriptionService({
  ASR_SERVICES, $, asrSlotOf, state, bindImageGenPreset, bindTtsControls, bindVoicePreview
}) {
  const modeSel = $('#cfg-asr-mode');
  const serviceSel = $('#cfg-asr-service');
  // Saved configuration is the discard target. Keep the draft entirely in
  // the mounted controls and consult the original credential slots read-only.
  const savedAsr = state.config?.asr;
  const urlEl = $('#cfg-asr-baseurl');
  const selected = () => ASR_SERVICES.find(service => service.id === serviceSel?.value);
  const mounted = () => $('#cfg-asr-mode') === modeSel && $('#cfg-asr-service') === serviceSel
    && $('#cfg-asr-baseurl') === urlEl;
  const origin = value => {
    try { return new URL(value).origin; } catch { return ''; }
  };
  // 槽位与后端一致。另记来源以防同一供应商改主机、协议后沿用上次输入。
  const target = () => JSON.stringify([modeSel?.value, serviceSel?.value, selected()?.provider,
    String(urlEl?.value || '').trim().replace(/\/+$/, '')]);
  let previous = target();
  const resetCredentials = () => {
    previous = target();
    const service = selected();
    const slot = asrSlotOf(service?.provider, urlEl?.value ?? savedAsr?.baseUrl);
    const usable = !service?.needsBaseUrl || (origin(urlEl?.value) && (service.provider === 'openai'
      ? origin(urlEl.value).startsWith('https:') || origin(urlEl.value) === origin(savedAsr?.baseUrl)
      : origin(urlEl.value) === origin(service.baseUrl)));
    // A saved host slot is not evidence that a different tenant path owns it.
    const targetPath = v => String(v || '').trim().replace(/\/+$/, '');
    const changedPath = origin(urlEl?.value) && origin(urlEl?.value) === origin(savedAsr?.baseUrl)
      && targetPath(urlEl?.value) !== targetPath(savedAsr?.baseUrl);
    const kinds = usable && !changedPath && savedAsr?.keySlots?.[slot];
    const setCred = (id, kind) => {
      const el = $(id);
      if (el) el.value = Array.isArray(kinds) && kinds.includes(kind) ? '******' : '';
    };
    setCred('#cfg-asr-key', 'apiKey');
    setCred('#cfg-asr-secretid', 'secretId');
    setCred('#cfg-asr-secretkey', 'secretKey');
  };
  const addressChanged = () => {
    if (!mounted() || target() === previous) return;
    resetCredentials();
  };
  if (urlEl) {
    urlEl.addEventListener('input', addressChanged);
    urlEl.addEventListener('change', addressChanged);
    // 无事件的地址改写不得把本栏输入重新归属到别家。
    urlEl.asrTargetCurrent = () => mounted() && target() === previous;
  }
  const syncAsrFields = () => {
    addressChanged();
    if (!mounted()) return;
    const mode = modeSel ? modeSel.value : 'local';
    const localBox = $('#asr-local-mode');
    const apiBox = $('#asr-api-mode');
    if (localBox) localBox.hidden = mode !== 'local';
    if (apiBox) apiBox.hidden = mode !== 'api';
    // 地址/模型行按"这家要不要地址"决定（火山/讯飞/腾讯/百度都不要），别再写死供应商名单
    const picked = selected();
    const openaiFields = $('#asr-openai-fields');
    if (openaiFields) openaiFields.hidden = picked?.needsBaseUrl === false;
  };
  if (modeSel) modeSel.addEventListener('change', syncAsrFields);
  if (serviceSel) serviceSel.addEventListener('change', () => {
    if (!mounted()) return;
    const item = selected();
    const modelEl = $('#cfg-asr-model');
    if (item && !item.needsBaseUrl) {
      // 这一家不用地址与模型（火山/讯飞/腾讯/百度）：清掉，免得把别家的旧值带过去
      if (urlEl) urlEl.value = '';
      if (modelEl) modelEl.value = '';
    } else if (item && urlEl) {
      const changed = urlEl.value.trim() !== String(item.baseUrl).trim();
      urlEl.value = item.baseUrl;
      // 换了一家就清掉模型：各家模型名不通用，留着会"看起来配好了、实际每次调用必失败"（审查抓到）
      if (changed && modelEl) modelEl.value = '';
    }
    // 拉过的列表属于上一家，一起收起来
    const pick = $('#cfg-asr-model-pick');
    if (pick) { pick.hidden = true; pick.innerHTML = ''; }
    const modelsHint = $('#asr-models-hint');
    if (modelsHint) modelsHint.hidden = true;
    resetCredentials();
    // ⚠️ 这里**不能** renderSettings()（2026-10-03 全量审查）：那一整块重画会把同分区里其它
    // 还没保存的输入（TTS 的音色/语速、图片生成的模型/尺寸…）统统退回后端上次保存的值 ——
    // 与 2026-10-02「屏蔽名单搜索框只能输一个字」同族（那次是输入回调重画了含输入框自己的
    // 整栏，这次是切下拉把整块重画了）。同页的 TTS / 图片生成切换都是**就地更新**，这里对齐。
    const wants = (kind) => !item || (item.creds || []).includes(kind);
    const setFieldVisibility = (id, kind) => {
      const el = $(`#${id}`);
      if (el) el.hidden = !(wants(kind));
    };
    setFieldVisibility('asr-appid-field', 'appId');
    setFieldVisibility('asr-key-field', 'key');
    setFieldVisibility('asr-secretid-field', 'secretId');
    setFieldVisibility('asr-secretkey-field', 'secretKey');
    const serviceNote = $('#asr-service-note');
    if (serviceNote) serviceNote.textContent = item?.note || '';
    const baseUrlRow = $('#asr-openai-fields');
    if (baseUrlRow) baseUrlRow.hidden = item && item.needsBaseUrl === false;
    syncAsrFields();
  });
  syncAsrFields();
  bindTtsControls();
  bindImageGenPreset();

  bindVoicePreview();
}

export { bindTranscriptionService };
