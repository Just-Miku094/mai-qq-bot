import {
  pinImageGenKeyHost, imageGenKeyResolve, asrCredentialResolve,
  asrCredentialSlotOf, asrCredentialSlot, asrEndpointHost, ASR_PROVIDERS
} from '../../core/config-credentials.js';
import { ttsVoiceSlot, ttsServiceById, ttsServiceOfBaseUrl, ttsServiceOf } from '../../llm/tts-presets.js';
import { sectionBody } from './form-fields.js';

// 服务端维护密钥映射。整节替换和局部提交必须写入同一份映射。
function stampServerKeys(node, nextKeys) {
  for (const target of [node, sectionBody(node)]) {
    delete target.apiKeyTargets;
    delete target.hasApiKeyTargets;
  }
  sectionBody(node).keys = nextKeys;
  node.keys = nextKeys;
}

function prepareTts(patch, cfgNow) {
  const ttsBody = sectionBody(patch.tts);
  // 服务端派生位（GET 时下发的布尔/归属口径）：不回写配置（2026-09-29 审查 P2，
  // 之前 keyServices/currentService 会随保存被持久化进 config.json）
  delete ttsBody.hasApiKey;
  delete ttsBody.keyServices;
  delete ttsBody.currentService;
  // 归属钉同样由服务端算：客户端直接送 apiKeyService 就能把别家的旧 Key 改绑到当前这家，
  // 而 ttsKeyFor 会照新归属把它发出去（与 asr/imageGen 同一条防线，这里原先漏了）
  delete ttsBody.apiKeyService;
  delete ttsBody.hasApiKeyService;
  // 前端只送"这一家新填的 Key"（apiKeyInput）与当前服务：合并进 keys 映射，
  // 绝不接受整份 keys 覆盖（那会把别家的 Key 冲掉）。空/掩码 = 保持不变。
  const keyInput = String(ttsBody.apiKeyInput ?? '').trim();
  delete ttsBody.apiKeyInput;
  delete ttsBody.keys;
  // voices 映射由服务端维护：客户端只送当前 voice，不能整份覆盖别家的记忆。
  delete ttsBody.voices;
  // Key 归属 = UI 选中那家（service），地址反查只作兜底。之前只按地址认：
  // 「自定义/自建」的地址不在预设表里 → 落到 provider 字符串 'openai'，
  // 运行时又读不到 keys['openai']（2026-09-29 审查 P0）
  const uiService = ttsServiceById(String(ttsBody.service || '').trim())?.id || '';
  delete ttsBody.service;
  // 显式送了 baseUrl（哪怕是空串）就按本次的算：切到「自定义」时前端会清空地址，
  // 用 `ttsBody.baseUrl || 旧地址` 会把这一单错误归到上一家（voice/Key 都会存错）。
  const baseForLookup = Object.hasOwn(ttsBody, 'baseUrl')
    ? String(ttsBody.baseUrl || '').trim()
    : String(cfgNow.tts?.baseUrl || '').trim();
  const svc = ttsServiceOfBaseUrl(baseForLookup);
  // UI 选中的预设优先于地址反查：自定义网关可能填了和某家预设相同的地址。
  const targetId = uiService || svc?.id || String(ttsBody.provider || cfgNow.tts?.provider || 'openai');
  // 每家上次用的音色：客户端切预设时只送当前这一家的 voice，服务端按 targetId 记住；
  // 切回来时 UI 从 voices[这家] 恢复，不会把上一家的音色（如 MiMo 的 Chloe）发给豆包。
  const nextTtsVoices = { ...(cfgNow.tts?.voices || {}) };
  const submittedVoice = String(ttsBody.voice ?? '').trim();
  const nextVoiceSlots = { ...(cfgNow.tts?.voiceSlots || {}) };
  if (cfgNow.tts?.voice) nextVoiceSlots[ttsVoiceSlot(cfgNow.tts.baseUrl, cfgNow.tts.model)] = cfgNow.tts.voice;
  if (submittedVoice) nextVoiceSlots[ttsVoiceSlot(baseForLookup, ttsBody.model ?? cfgNow.tts?.model)] = submittedVoice;
  ttsBody.voiceSlots = nextVoiceSlots; // maintained by the server, not accepted from a stale form

  if (submittedVoice) nextTtsVoices[targetId] = submittedVoice;
  ttsBody.voices = nextTtsVoices;
  const nextTtsKeys = keyInput && keyInput !== '******'
    ? { ...(cfgNow.tts?.keys || {}), [targetId]: keyInput }
    : { ...(cfgNow.tts?.keys || {}) };
  // 老客户端/手写配置不带 provider：按地址反查预设，免得火山/MiniMax 的地址走了 openai 兼容实现
  if (!ttsBody.provider && ttsBody.baseUrl) {
    const svc = ttsServiceOfBaseUrl(ttsBody.baseUrl);
    if (svc?.provider) ttsBody.provider = svc.provider;
  }
  const submittedKey = String(ttsBody.apiKey ?? '').trim();
  if (!submittedKey || submittedKey === '******') delete ttsBody.apiKey;
  // ── 单槽 Key 的归属（2026-10-03）── 必须放在上面那句之后：它把 apiKeyInput 清掉、
  //    再判"这次有没有真提交"；而"空/掩码 = 保持原值"那句会把我下面置的空串 delete 掉。
  //
  // ── 归档必须**无条件先跑**（与 imageGen/asr 同一口径，2026-10-04 复审 P1）──
  // 存量实例的 Key 只存在于 tts.apiKey 这一个字段里（keys 映射是控制台从 2026-09-29 起
  // 才写的）。之前归档写在"没填新 Key"那个分支里，于是"切服务 **并** 填一把新 Key"
  // 这条最常见的路径完全绕过了归档：那把旧 Key 留在单槽里、归属钉却被改成新服务 ——
  // 等用户再切回原服务且没填 Key 时，归属比较判成"别家的"，而 keys[原归属] 已被新 Key
  // 占位 → 不归档 → 直接置空 → **旧 Key 永久丢失**，控制台再也找不回来。
  const prevTtsKey = String(cfgNow.tts?.apiKey || '').trim();
  // 归属比较必须用"改动前"的配置：改完之后 current 已经变成新服务，拿它比会判成"就是这家的"。
  const ownerNow = String(cfgNow.tts?.apiKeyService || '').trim() || ttsServiceOf(cfgNow.tts)?.id || '';
  if (prevTtsKey && ownerNow && ownerNow !== targetId && !String(nextTtsKeys[ownerNow] || '').trim()) {
    nextTtsKeys[ownerNow] = prevTtsKey;
  }
  stampServerKeys(patch.tts, nextTtsKeys);
  if (keyInput && keyInput !== '******') {
    // 新填的这把归属就是这一家（切回它时兜底才认）。单槽**同步换成新 Key**：
    // 只改钉不换槽的话，单槽里留的是上一家的 Key，归属钉却指着这一家 —— 与 asr/imageGen
    // 写入时"单槽装新值 + 钉指新归属"的口径反着来（2026-10-04 复审 P1）。
    ttsBody.apiKey = keyInput;
    ttsBody.apiKeyService = targetId;
  } else if (prevTtsKey && ownerNow !== targetId) {
    // 切到**没存过 Key** 的服务且没填 → 不沿用上一家的单槽 Key（与 asr/imageGen 同一口径）。
    // ⚠️ 置空串才是"清空"：delete 只是"这次不提交"（空/掩码 = 保持原值）。
    ttsBody.apiKey = '';
    ttsBody.apiKeyService = '';
  }
}

function prepareImage(patch, cfgNow) {
  const imgBody = sectionBody(patch.imageGen);
  if (imgBody.sendAs !== undefined && !['image', 'sticker'].includes(imgBody.sendAs)) imgBody.sendAs = 'sticker';
  // 服务端派生的布尔/归属口径：不回写配置
  delete imgBody.keyStale;
  delete imgBody.keyHosts;
  // keys 映射由服务端维护：客户端只送"这一家新填的 Key"（apiKey），绝不接受整份覆盖
  // （那会把别家存过的 Key 冲掉 —— 与 tts.keys 同款口径，2026-10-02）。
  // apiKeyHost 同款：归属钉一律由服务端按"本次提交的地址/凭据"重算 —— 客户端直接送它
  // 就能把旧 Key 的归属改到别的主机，等于绕过归属守卫（2026-10-02 全量审查实测）。
  delete imgBody.keys;
  delete imgBody.apiKeyHost;
  // 目标主机：按本次提交的地址算（没有就用当前地址；留空 = 跟聊天模型同家）。
  // ⚠️ 模型地址要用**本次 patch 之后**的值：同一次 POST 里既改 api.baseUrl 又填图 Key 时，
  // 用改动前的地址会把 Key 钉到旧主机（运行期按新地址找不到它；换回旧主机时又把它发给旧主机）。
  // 2026-10-02 全量审查实测的"保存期归属与运行期不一致"；`api.__replace__.baseUrl` 同样算数。
  const apiBody = sectionBody(patch.api);
  const nextApiBase = apiBody && apiBody.baseUrl !== undefined ? apiBody.baseUrl : cfgNow.api?.baseUrl;
  const keyTargetHost = pinImageGenKeyHost(
    { baseUrl: imgBody.baseUrl ?? cfgNow.imageGen?.baseUrl ?? '' },
    nextApiBase
  );
  const nextKeys = { ...(cfgNow.imageGen?.keys || {}) };
  // 归档：当前活动槽那把先记到它自己的主机名下 —— 老配置只有单槽（升级上来的实例），
  // 不归档就会在"切到别家并新填一把"时被覆盖丢掉，切回来再也取不回。
  const prevKey = String(cfgNow.imageGen?.apiKey || '').trim();
  const prevHost = String(cfgNow.imageGen?.apiKeyHost || '').trim().toLowerCase();
  if (prevKey && prevKey !== '******' && prevHost && !String(nextKeys[prevHost] || '').trim()) {
    nextKeys[prevHost] = prevKey;
  }
  const submittedKey = String(imgBody.apiKey ?? '').trim();
  if (submittedKey && submittedKey !== '******') {
    // 新填的 Key：记为当前活动 Key（归属钉照旧）＋ 存进"这家存过的"映射，切回来能自动取回
    if (keyTargetHost) nextKeys[keyTargetHost] = submittedKey;
    pinImageGenKeyHost(imgBody, nextApiBase);
  } else {
    // 留空/掩码 = "用这家存过的"（2026-10-02 用户要求）：切到哪家就取哪家存过的那把 ——
    // 存过就取回（连归属一起）；没存过就**不动现有的那把**：它由归属钉挡住使用
    // （不会发给别家），留着切回去还能用，界面按 keyHosts 显示"这家还没存过"。
    delete imgBody.apiKey;
    const resolved = imageGenKeyResolve(
      {
        ...(cfgNow.imageGen || {}),
        keys: nextKeys,
        ...(imgBody.baseUrl !== undefined ? { baseUrl: imgBody.baseUrl } : {})
      },
      keyTargetHost
    );
    if (resolved.value) {
      imgBody.apiKey = resolved.value;
      // 明确属于这个主机的才写回归属钉/补映射；"没记归属"的老单槽只用值、不认领
      if (resolved.owned) {
        nextKeys[keyTargetHost] = resolved.value;
        imgBody.apiKeyHost = keyTargetHost;
      }
    }
  }
  stampServerKeys(patch.imageGen, nextKeys);
}

function prepareAsr(patch, cfgNow) {
  const asrBody = sectionBody(patch.asr);
  // 显式提交后不再使用迁移时的默认供应商标记。
  delete asrBody.providerDefaulted;
  delete asrBody.keySlots;                // 服务端派生的视图口径：不回写配置
  delete asrBody.keys;                    // 映射由服务端维护，绝不接受整份覆盖
  const curAsr = cfgNow.asr || {};
  // ⚠️ provider 必须在**写盘前**校验：它直接决定槽位名（asrCredentialSlot）。
  // 客户端送 `provider:"constructor"` 时槽位名就成了 "constructor"，而落盘的
  // keys['constructor'] 之后会让 asrKeySlots 取到 Object.prototype.constructor 并抛错，
  // **每一次读 /api/config 都 500**，且没有任何 API 能删掉那个槽位（2026-10-04 复审 P2 实测）。
  // ASR_PROVIDERS 之外的取值一律当"没改这一项"，沿用当前配置（坏输入最该被忽略）。
  const submittedProvider = String(asrBody.provider ?? '').trim().toLowerCase();
  const currentProvider = String(curAsr.provider || 'openai').trim().toLowerCase();
  const nextProvider = (submittedProvider && ASR_PROVIDERS.includes(submittedProvider))
    ? submittedProvider
    : currentProvider;
  if (asrBody.provider !== undefined && submittedProvider !== nextProvider) {
    delete asrBody.provider;   // 非法值/空串都别带进 deepMerge（空 = "这次没改这一项"）
  }
  const nextBaseUrl = asrBody.baseUrl !== undefined ? asrBody.baseUrl : (curAsr.baseUrl || '');
  const targetSlot = asrCredentialSlot(nextProvider, nextBaseUrl);
  const nextKeys = { ...(curAsr.keys || {}) };
  // 槽位条目必须是对象：手改成标量（"keys":{"tencent":"SCALAR"}）时 `{...'SCALAR'}` 会摊成
  // 字符索引的垃圾键写进配置（2026-10-02 推前复审）。migrateConfig 只归一化顶层映射，这里兜条目。
  // 目标槽与归档槽共用这一个守卫：只给目标槽加的话，归档路径仍会把标量摊成 {0:'S',1:'C',…}
  // 写进 config.json（同一段代码两套标准 = 漏改，2026-10-04 复审 P1）。
  const entryOf = (value) => (value && typeof value === 'object' && !Array.isArray(value)
    ? { ...value } : {});
  const prevEntry = nextKeys[targetSlot];
  const slotEntry = entryOf(prevEntry);
  const credentials = [
    ['apiKey', 'apiKeyProvider', 'apiKeyHost'],
    ['secretId', 'secretIdProvider', ''],
    ['secretKey', 'secretKeyProvider', '']
  ];
  // 归属钉同款：一律由服务端按"本次提交的 provider/地址/凭据"重算 —— 客户端直接送它，
  // 就能把别家的旧凭据改绑到当前这家（或反过来），绕过归属守卫（2026-10-02 全量审查实测）。
  for (const [, providerField, hostField] of credentials) {
    delete asrBody[providerField];
    if (hostField) delete asrBody[hostField];
  }
  // 归档：活动槽里"这家还没有副本"的凭据先记到它自己的槽名下 —— 老配置只有单槽，
  // 切到别家新填凭据时会覆盖它，不归档就丢了（切回来取不回）。
  for (const [kind, providerField, hostField] of credentials) {
    const value = String(curAsr[kind] || '').trim();
    if (!value || value === '******') continue;
    // 只归档**归属明确**的那把（pin 非空）：归属未知的老凭据没有"自己的家"可记，而且用
    // 当前 provider 去猜会在同一次保存里被"取回"分支当成这家的凭据认领（推前复审实测：
    // 讯飞/百度的 secretKey 会被写回归属钉并塞进目标槽）
    const owner = String(curAsr[providerField] || '').trim().toLowerCase();
    if (!owner) continue;
    const host = hostField
      ? (String(curAsr[hostField] || '').trim().toLowerCase() || asrEndpointHost(curAsr.baseUrl))
      : '';
    const slot = asrCredentialSlotOf(owner, host);
    const entry = entryOf(nextKeys[slot]);
    if (!String(entry[kind] || '').trim()) entry[kind] = value;
    nextKeys[slot] = entry;
  }
  for (const [kind, providerField, hostField] of credentials) {
    const submitted = String(asrBody[kind] ?? '').trim();
    if (submitted && submitted !== '******') {
      // 新填的凭据：写进"这家存过的"映射 + 更新归属钉（切回来能自动取回）
      if (targetSlot) slotEntry[kind] = submitted;
      asrBody[providerField] = nextProvider;
      if (hostField) asrBody[hostField] = nextProvider === 'openai' ? asrEndpointHost(nextBaseUrl) : '';
      continue;
    }
    // 留空/掩码 = "用这家存过的"：取到就填回；**明确属于这家的**才写回归属钉/补映射 ——
    // "归属未知"的老凭据只用值、不认领（认领会把别家的凭据洗成这家的，2026-10-02 全量审查；
    // migrateConfig 的注释警告的正是这条路）。没取到就不动现有的：那把给别家存的，
    // 归属钉挡着不会被使用（切回去还能用）。
    delete asrBody[kind];
    const resolved = asrCredentialResolve(
      { ...curAsr, keys: nextKeys, baseUrl: nextBaseUrl },
      kind,
      nextProvider,
      nextBaseUrl
    );
    if (!resolved.value) continue;
    asrBody[kind] = resolved.value;
    if (!resolved.owned) continue;
    slotEntry[kind] = resolved.value;                // 取回的同时把映射补全（只补明确属于这家的）
    asrBody[providerField] = nextProvider;
    if (hostField) asrBody[hostField] = nextProvider === 'openai' ? asrEndpointHost(nextBaseUrl) : '';
  }
  if (targetSlot && Object.keys(slotEntry).length) nextKeys[targetSlot] = slotEntry;
  stampServerKeys(patch.asr, nextKeys);
}

export function prepareProviderKeys(patch, cfgNow) {
  if (patch.tts && typeof patch.tts === 'object') prepareTts(patch, cfgNow);
  if (patch.imageGen && typeof patch.imageGen === 'object') prepareImage(patch, cfgNow);
  if (patch.asr && typeof patch.asr === 'object') prepareAsr(patch, cfgNow);
}
