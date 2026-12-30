'use strict';

function collectSpeechRecognitionDraft({
  patch, c, val, chk, ASR_SERVICES, asrHostOf, normalizeAsrMax, enteredCredential, intKeepPositive,
  reviewInputError
}) {
  const presetStatus = document.querySelector('#cfg-tts-service')?.dataset?.presetStatus;
  if (presetStatus === 'loading') throw reviewInputError('语音服务预设加载中，请稍后再检查。');
  if (presetStatus === 'failed') throw reviewInputError('语音服务预设加载失败，草稿未提交。请备妥草稿再重新加载。');
  // 语音识别的 Key 与搜索的 Key 各自独立：****** = 保持原 Key 不变，明文/新输入才更新
  // 界面上只有两个模式 + 一个服务预设；这里把它们翻译成真实配置：
  //   免费本机 → provider=local；API Key → 火山=volc，其余=openai（地址来自预设或手填）
  const asrMode = val('#cfg-asr-mode', String(c.asr?.provider || 'local') === 'local' ? 'local' : 'api');
  const asrService = val('#cfg-asr-service', '');
  // provider 一律取自"当前选中的服务预设" —— 硬编码几个 id 会漏（新加的服务会静默落到 openai：
  // 2026-09-26 审查就抓到过同类问题，那次是 apiKeyProvider 读了个不存在的元素）
  const pickedService = ASR_SERVICES.find((item) => item.id === asrService);
  let asrProviderNext;
  if (asrMode === 'local') asrProviderNext = 'local';
  else if (pickedService) asrProviderNext = pickedService.provider;
  else asrProviderNext = String(c.asr?.provider || 'openai');   // 预设控件没渲染时保留原值
  // Hidden API fields still exist in local mode. Only the active service's
  // visible credential types are eligible for a replacement.
  const asrField = kind => asrProviderNext !== 'local' && pickedService?.creds?.includes(kind)
    && !document.querySelector('#asr-' + kind.toLowerCase() + '-field')?.hidden;
  const address = document.querySelector('#cfg-asr-baseurl');
  if (asrProviderNext !== 'local' && address?.asrTargetCurrent?.() === false) {
    throw reviewInputError('识别服务或地址已变化，请重新选择服务并核对凭据。');
  }
  const enteredAsrKey = asrField('key') ? enteredCredential('#cfg-asr-key') : '';
  const enteredAsrSecretId = asrField('secretId') ? enteredCredential('#cfg-asr-secretid') : '';
  const enteredAsrSecretKey = asrField('secretKey') ? enteredCredential('#cfg-asr-secretkey') : '';
  // Never carry secret values or ownership metadata from a stale snapshot.
  const unchanged = { ...c.asr };
  for (const name of ['apiKey', 'secretId', 'secretKey', 'apiKeyProvider', 'apiKeyHost',
    'secretIdProvider', 'secretKeyProvider', 'keys', 'keySlots']) delete unchanged[name];
  patch.asr = {
    ...unchanged,
    enabled: chk('#cfg-asr', c.asr?.enabled !== false),
    provider: asrProviderNext,
    // 自己填 1-200；**清空 = 保持原值**（不是变成 1），其余一律走 normalizeAsrMax ——
    // 与显示口径、后端 config.asrMaxPerHour 完全一致（非正数/坏值按 12，不是夹到 1；
    // 2026-09-26 审查：原来用 clampInt 会把 -5 存成 1，和"非正数按 12"的文档口径打架）
    maxPerHour: normalizeAsrMax(
      val('#cfg-asr-max', '').trim() || c.asr?.maxPerHour
    ),
    maxPerHourPerChat: intKeepPositive(
      val('#cfg-asr-max-perchat', c.asr?.maxPerHourPerChat ?? 4),
      c.asr?.maxPerHourPerChat, 1, 200, 4
    ),
    baseUrl: val('#cfg-asr-baseurl', c.asr?.baseUrl || '').trim(),
    model: val('#cfg-asr-model', c.asr?.model || '').trim(),
    language: val('#cfg-asr-lang', c.asr?.language || '').trim(),
    localBin: val('#cfg-asr-bin', c.asr?.localBin || '').trim(),
    localModel: val('#cfg-asr-localmodel', c.asr?.localModel || '').trim(),
    // 少数几家要两个/三个凭据（百度/腾讯/讯飞）；掩码 ****** 表示保持原值不变。
    // 新填/替换凭据时都记下"是给哪家存的"：换了服务/地址后后端不再拿旧凭据去请求别家
    // （2026-09-26 审查，跨服务串用已实测）
    ...(asrField('appId') ? { appId: val('#cfg-asr-appid', c.asr?.appId || '').trim() } : {}),
    ...(enteredAsrSecretId && enteredAsrSecretId !== '******'
      ? { secretId: enteredAsrSecretId, secretIdProvider: asrProviderNext } : {}),
    ...(enteredAsrSecretKey && enteredAsrSecretKey !== '******'
      ? { secretKey: enteredAsrSecretKey, secretKeyProvider: asrProviderNext } : {}),
    ...(enteredAsrKey && enteredAsrKey !== '******'
      ? {
        apiKey: enteredAsrKey,
        apiKeyProvider: asrProviderNext,
        // OpenAI 兼容还要记地址主机（硅基流动/Groq/OpenAI 都是 openai 这一家）
        ...(asrProviderNext === 'openai'
          ? { apiKeyHost: asrHostOf(val('#cfg-asr-baseurl', c.asr?.baseUrl || '')) }
          : {})
      }
      : {})
  };
}

export { collectSpeechRecognitionDraft };
