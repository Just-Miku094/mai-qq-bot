'use strict';

function bindTranscriptionService({
  ASR_SERVICES, $, asrSlotOf, state, bindImageGenPreset, bindTtsControls, bindVoicePreview
}) {
  const modeSel = $('#cfg-asr-mode');
  const serviceSel = $('#cfg-asr-service');
  const syncAsrFields = () => {
    const mode = modeSel ? modeSel.value : 'local';
    const localBox = $('#asr-local-mode');
    const apiBox = $('#asr-api-mode');
    if (localBox) localBox.hidden = mode !== 'local';
    if (apiBox) apiBox.hidden = mode !== 'api';
    // 地址/模型行按"这家要不要地址"决定（火山/讯飞/腾讯/百度都不要），别再写死供应商名单
    const picked = ASR_SERVICES.find((x) => x.id === (serviceSel ? serviceSel.value : ''));
    const openaiFields = $('#asr-openai-fields');
    if (openaiFields) openaiFields.hidden = picked?.needsBaseUrl === false;
  };
  if (modeSel) modeSel.addEventListener('change', syncAsrFields);
  if (serviceSel) serviceSel.addEventListener('change', () => {
    const item = ASR_SERVICES.find((x) => x.id === serviceSel.value);
    const urlEl = $('#cfg-asr-baseurl');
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
    // 字段显隐/说明按新服务整体重画：比逐个 toggle 可靠（服务多了以后容易漏）
    // 先把当前草稿落到 state.config 上，重画才不会把它们丢回去
    const draft = state.config || {};
    const prevAsr = draft.asr || {};
    const nextProvider = item?.provider || 'openai';
    const nextBaseUrl = urlEl ? urlEl.value : (draft.asr?.baseUrl || '');
    // 凭据按"这家存过没有"自动填回（2026-10-02 用户要求：切换服务预设时 Key 跟着切换）：
    // 存过 → 显示掩码（保存时服务端取回这家存过的那把）；没存过 → 留空等用户填。
    // 槽位口径与后端 asrCredentialSlot 一致；keySlots 是服务端下发的布尔口径（不下发明文）。
    const slot = asrSlotOf(nextProvider, nextBaseUrl);
    const slotKinds = draft.asr?.keySlots?.[slot] || [];
    const setCred = (id, kind) => {
      const el = $(id);
      if (el) el.value = slotKinds.includes(kind) ? '******' : '';
    };
    setCred('#cfg-asr-key', 'apiKey');
    setCred('#cfg-asr-secretid', 'secretId');
    setCred('#cfg-asr-secretkey', 'secretKey');
    // 与旧行为对齐的"换了一家"判据：凭据域（槽位）变了没有
    const serviceChanged = slot !== asrSlotOf(prevAsr.provider, prevAsr.baseUrl);
    draft.asr = {
      ...(draft.asr || {}),
      provider: item?.provider || 'openai',
      baseUrl: urlEl ? urlEl.value : (draft.asr?.baseUrl || ''),
      model: modelEl ? modelEl.value : (draft.asr?.model || ''),
      hasApiKey: Boolean($('#cfg-asr-key')?.value),
      hasSecretId: Boolean($('#cfg-asr-secretid')?.value),
      hasSecretKey: Boolean($('#cfg-asr-secretkey')?.value),
      // 草稿层面的"凭据要重填"标记：保存后由服务端的 keyUsable/secretKeyUsable 接管。
      // 这家存过（已自动填回掩码）就不该再说"请重填"。
      credentialStale: serviceChanged && slotKinds.length === 0,
      keyUsable: serviceChanged ? slotKinds.includes('apiKey') : draft.asr?.keyUsable,
      secretIdUsable: serviceChanged ? slotKinds.includes('secretId') : draft.asr?.secretIdUsable,
      secretKeyUsable: serviceChanged ? slotKinds.includes('secretKey') : draft.asr?.secretKeyUsable
    };
    state.settingsSection = 'asr';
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
