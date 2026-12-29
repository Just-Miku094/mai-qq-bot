'use strict';

function bindTranscriptionModels({ api, enteredCredential, $, esc }) {
  // 拉模型列表：从服务商官网的 /models 拉（预设里的模型名会过时，官网不会）
  const fetchModelsBtn = $('#asr-fetch-models-btn');
  if (fetchModelsBtn) fetchModelsBtn.addEventListener('click', async () => {
    const hintEl = $('#asr-models-hint');
    const pick = $('#cfg-asr-model-pick');
    const url = $('#cfg-asr-baseurl')?.value?.trim() || '';
    if (!url) {
      if (hintEl) {
        hintEl.hidden = false;
        hintEl.textContent = '这一家（如火山 Seed-ASR）不用选模型，也就没有列表可拉；'
          + '只有 OpenAI 兼容的服务才需要：先在「服务预设」里选硅基流动 / Groq，或自己填服务地址。';
      }
      return;
    }
    fetchModelsBtn.disabled = true;
    if (hintEl) { hintEl.hidden = false; hintEl.textContent = '正在从服务商拉取…'; }
    try {
      const submitted = enteredCredential('#cfg-asr-key');
      const res = await api('/api/asr/models', {
        method: 'POST',
        body: JSON.stringify({ baseUrl: url, apiKey: submitted === '******' ? '' : submitted })
      });
      const models = res.models || [];
      if (!models.length) {
        if (hintEl) hintEl.textContent = '这家没有返回任何模型（列表是空的）。';
        return;
      }
      if (pick) {
        pick.hidden = false;
        pick.innerHTML = '<option value="">（选择一个模型）</option>'
          + models.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
        pick.onchange = () => { const field = $('#cfg-asr-model'); if (field && pick.value) field.value = pick.value; };
      }
      if (hintEl) {
        // 被排除的语音合成（TTS）要说出来：否则用户对着官网的"语音"分类数数，会觉得我们漏了
        const ttsNote = res.ttsCount
          ? ` 另有 ${res.ttsCount} 个是文字转语音的（${(res.ttsSample || []).join('、')}${res.ttsCount > (res.ttsSample || []).length ? ' 等' : ''}）—— 它们不能转写，已排除。`
          : '';
        hintEl.textContent = res.speechOnly
          ? `这家有 ${res.speechCount} 个可转写的语音模型（共 ${res.total} 个模型）：${models.slice(0, 8).join('、')}${models.length > 8 ? ' …' : ''}。选一个即填入上面的模型框。${ttsNote}`
          : `这家没认出语音模型（共 ${res.total} 个），已把全部列出来；挑一个能转写的填进去，或直接手填模型名。`;
      }
    } catch (error) {
      const msg = String(error?.message ?? error);
      if (hintEl) {
        hintEl.textContent = /401|403|invalid|Forbidden|Token/i.test(msg)
          ? `服务商拒绝了这次请求（${msg}）—— 多数家要先有 Key 才给列模型：先把 Key 填进下面的输入框（新 Key 会随这次请求一起发过去），再点一次。`
          : `拉取失败：${msg}。也可以直接把模型名手填进上面的输入框。`;
      }
    } finally {
      fetchModelsBtn.disabled = false;
    }
  });
}

export { bindTranscriptionModels };
