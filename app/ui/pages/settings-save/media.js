'use strict';

function collectSpeechSynthesisDraft({ patch, c, val, chk, enteredCredential, intKeepPositive }) {
  patch.tts = (() => {
    const t = c.tts || {};
    const rawKey = enteredCredential('#cfg-tts-key');
    return {
      ...t,
      enabled: chk('#cfg-tts-enabled', t.enabled === true),
      // provider 必须跟着"当前选中的预设"走：少了它，火山/MiniMax 会被当 openai 兼容打（2026-09-28 审查 P1）
      provider: (() => {
        const opt = document.querySelector('#cfg-tts-service')?.selectedOptions?.[0];
        return opt?.dataset?.provider || t.provider || 'openai';
      })(),
      // Key 归属按"选中的预设 id"算（custom/openai/siliconflow/…）：自建地址不在预设
      // 主机表里，服务端只按地址反查会落到 provider 字符串上（2026-09-29 审查 P0）
      service: document.querySelector('#cfg-tts-service')?.value || '',
      baseUrl: String(val('#cfg-tts-baseurl', t.baseUrl || '') || '').trim(),
      appId: String(val('#cfg-tts-appid', t.appId || '') || '').trim(),
      cluster: String(val('#cfg-tts-cluster', t.cluster || '') || '').trim(),
      resourceId: String(val('#cfg-tts-resourceid', t.resourceId || '') || '').trim(),
      groupId: String(val('#cfg-tts-groupid', t.groupId || '') || '').trim(),
      model: String(val('#cfg-tts-model', t.model || '') || '').trim(),
      voice: String(val('#cfg-tts-voice', t.voice || '') || '').trim(),
      director: String(val('#cfg-tts-director', t.director || '') || '').trim(),
      speed: Math.min(4, Math.max(0.25, Number(val('#cfg-tts-speed', t.speed ?? 1)) || 1)),
      gain: Math.min(10, Math.max(-10, Number(val('#cfg-tts-gain', t.gain ?? 0)) || 0)),
      maxPerHour: intKeepPositive(val('#cfg-tts-max', t.maxPerHour ?? 30), t.maxPerHour, 1, 200, 30),
      maxPerHourPerChat: intKeepPositive(val('#cfg-tts-max-perchat', t.maxPerHourPerChat ?? 6), t.maxPerHourPerChat, 1, 200, 6),
      // 只送"这一家新填的"；掩码/空 = 保持（服务端合并进 keys[这家]）
      apiKeyInput: rawKey === '******' ? '' : rawKey
    };
  })();
}

function collectImageGenerationDraft({
  patch, c, val, chk, normalizeImageGenMax, enteredCredential, numKeep, reviewInputError
}) {
  // 图片生成：与 tts 同页（同一个 if 分支内），Key 语义也一样（掩码/空 = 保持原值）
  patch.imageGen = (() => {
    const g = c.imageGen || {};
    const rawKey = enteredCredential('#cfg-img-key');
    const imageStatus = document.querySelector('#cfg-img-service')?.dataset?.presetStatus;
    if (rawKey && rawKey !== '******') {
      if (imageStatus === 'no-key') throw reviewInputError('当前图片服务不需要密钥，请清空图片密钥或切换服务。');
      if (imageStatus === 'loading') throw reviewInputError('图片服务预设加载中，请稍后再检查。');
      if (imageStatus === 'failed') throw reviewInputError('图片服务预设加载失败，请备妥草稿再重新加载。');
    }
    return {
      ...g,
      enabled: chk('#cfg-img-enabled', g.enabled === true),
      autoSend: chk('#cfg-img-autosend', g.autoSend !== false),
      sendAs: val('#cfg-img-send-as', g.sendAs === 'image' ? 'image' : 'sticker') === 'image' ? 'image' : 'sticker',
      baseUrl: String(val('#cfg-img-baseurl', g.baseUrl || '') || '').trim(),
      model: String(val('#cfg-img-model', g.model || '') || '').trim(),
      size: String(val('#cfg-img-size', g.size || '') || '').trim(),
      // 服务商文档里的怪参数（如 Moss 的 output_watermark）走这里；空 = 清空。
      // 用 __replace__ 才能真的删掉旧键，否则深合并会把它一直留着。
      extraBody: (() => {
        const node = document.querySelector('#cfg-img-extra-body');
        if (!node) return g.extraBody || {};
        const raw = node.value.trim();
        if (!raw) return { __replace__: {} };
        try {
          const o = JSON.parse(raw);
          if (o && typeof o === 'object' && !Array.isArray(o)) return { __replace__: o };
          throw reviewInputError('not-object');
        } catch {
          throw reviewInputError('图片请求参数须为 JSON 对象');
        }
      })(),
      maxPerHour: normalizeImageGenMax(val('#cfg-img-max', g.maxPerHour), 6),   // 与运行期 imageGenMaxPerHour 同口径
      responseFormat: (() => {
        const picked = String(val('#cfg-img-response-format', g.responseFormat || '')).trim();
        return ['', 'b64_json', 'url'].includes(picked) ? picked : '';
      })(),
      timeoutMs: Math.round(numKeep(
        val('#cfg-img-timeout', (g.timeoutMs > 0 ? g.timeoutMs : 120000) / 1000),
        (g.timeoutMs > 0 ? g.timeoutMs : 120000) / 1000, 10, 240, 120
      ) * 1000),
      // 服务端据此合并：掩码/空 = 保持原 Key；新输入才替换
      ...(rawKey && rawKey !== '******' ? { apiKey: rawKey } : {})
    };
  })();
}

export { collectSpeechSynthesisDraft, collectImageGenerationDraft };
