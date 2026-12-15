import { isPlainObject } from './config-merge.js';

/** 语音转写的供应商。四家国内云的转写接口都不是 OpenAI 协议，各有各的签名/换取流程，所以各是一个 provider：
 *  local   本机 whisper.cpp（零 Key）
 *  volc    火山 Seed-ASR（WebSocket，一个 Key）
 *  openai  任意 OpenAI 兼容服务（Key + 地址 + 模型）
 *  aliyun  阿里云百炼（chat + input_audio，一个 Key，地址/模型有默认值）
 *  baidu   百度短语音识别（API Key，可选 Secret Key 换 token）
 *  tencent 腾讯云一句话识别（SecretId + SecretKey，TC3 签名）
 *  iflytek 讯飞语音听写（AppID + APIKey + APISecret，签名 URL + WebSocket）
 */
export const ASR_PROVIDERS = ['volc', 'openai', 'aliyun', 'baidu', 'tencent', 'iflytek', 'local'];
/**
 * 没配 provider（或值非法）时用哪个：OpenAI 兼容的托管服务。
 * 用户 2026-09-26 要求把"用 API Key 的方式"设为默认 —— 默认配置预置硅基流动的地址，
 * 粘一个 Key + 拉一次模型列表就能用；本机 whisper.cpp（零 Key 但要装 466MB）仍是一等选项，
 * 只是不再占默认位。
 */
export const ASR_DEFAULT_PROVIDER = 'openai';

/** 语音转写凭据的绑定粒度：OpenAI 兼容服务里"换地址 = 换了一家"，取主机名比较。 */
export function asrEndpointHost(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return '';
  try { return new URL(raw).host.toLowerCase(); } catch { return ''; }
}

/** 兜底 Key 的目标主机：留空 baseUrl 表示跟随主渠道。 */
function fallbackTargetHost(api) {
  return asrEndpointHost(api?.fallback?.baseUrl || api?.baseUrl || '');
}

/**
 * 老配置只有 api.fallback.apiKey、没有 apiKeyHost：
 * 读盘时按"当前配的地址"补记归属，升级后"换主机不沿用旧 Key"的防线立刻生效。
 * 只在读盘补，不在 migrateConfig 里补 —— 保存路径要靠"改动前"的归属判断这次是否换了家。
 */
function pinUnboundFallbackKey(api) {
  const fb = api?.fallback;
  if (!isPlainObject(fb)) return;
  if (!String(fb.apiKey || '').trim()) {
    fb.apiKeyHost = '';
    return;
  }
  const bound = String(fb.apiKeyHost || '').trim().toLowerCase();
  fb.apiKeyHost = bound || fallbackTargetHost(api);
}

/**
 * /api/config 在 asr 上附加的"运行时结论"：客户端不该回传、更不该落盘。
 * 控制台保存时 patch 是 `{...c.asr, 真配置}`，不剔掉就会把陈旧副本写进 config.json，
 * 保存后的界面还会拿它当结论显示（2026-09-26 审查，实测：刚存好合法配置却显示"没配好"）。
 *
 * ⚠️ 这里只放"每次 GET 都会重算"的字段。绑定记录（apiKeyProvider / apiKeyHost /
 * secretIdProvider / secretKeyProvider）是**配置本身**，不在这个名单里 —— 混进来的话
 * 每合并一次就会被删掉再按当前服务重绑，"换成别家后旧凭据不算数"的防线就没了。
 */
export const ASR_DERIVED_KEYS = [
  'configured', 'available', 'keySource', 'keyProvider', 'keyUsable', 'keyHost',
  'keySlots',                               // "哪几家存过凭据"的布尔口径（GET 时重算），不回写
  'credentialStale',                       // 界面用来表达"刚换了服务、凭据要重填"的草稿标记，不该落盘
  'secretIdUsable', 'secretKeyUsable',
  'localBinResolved', 'localModelResolved', 'localManagedExists', 'localInstalled'
];

/**
 * 同理：/api/config 在 imageGen 上附加的"运行时结论"。
 * `available`（能不能真的画）每次 GET 都重算，前端展开回传后会被写进 config.json，
 * 之后升级改了判定口径、旧结论还留在文件里冒充当前状态（2026-09-30 审查，真实往返复现）。
 * hasApiKey 由 secret-keys 的 walk 自动生成，一并按 /^has[A-Z]/ 剔掉。
 *
 * `keyHost` 是 GET 时的**视图别名**：真身是 apiKeyHost，因为它名字里含 apikey 会被
 * secret-keys 抹掉，所以下发时换个名。前端把整份视图展开成 patch 回传 —— 不在这里剔掉，
 * 保存一次 config.json 里就多出一份陈旧副本（真身改了它不跟着动，读盘的人看到两个说法）。
 */
export const IMAGEGEN_DERIVED_KEYS = ['available', 'keyStale', 'keyHost', 'keyHosts'];

/**
 * 这个凭据能不能用于"当前配的这家"：凭据记着存它时的供应商（OpenAI 兼容的还记地址主机）。
 * 换了服务/换了地址就不再拿旧凭据去发请求 —— 否则"把腾讯的 SecretKey 当讯飞 APISecret 发出去"
 * 会静默发生（2026-09-26 审查，两种情形都实测复现过）。
 * 没记归属的老配置按当前这家算（migrateConfig 会补记），不给升级中的实例制造"突然不生效"。
 */
export function asrCredentialApplies(asr, provider, value, providerField, hostField = '') {
  if (!String(value || '').trim()) return false;
  const storedFor = String(asr?.[providerField] || '').trim().toLowerCase();
  if (!storedFor) return true;
  if (storedFor !== String(provider || '').trim().toLowerCase()) return false;
  if (provider === 'openai' && hostField) {
    const bound = String(asr?.[hostField] || '').trim().toLowerCase();
    if (bound && bound !== asrEndpointHost(asr?.baseUrl)) return false;
  }
  return true;
}

/** 槽位拼装（provider + 主机名；主机名只有 OpenAI 兼容用得上）。 */
export function asrCredentialSlotOf(provider, host) {
  const p = String(provider || '').trim().toLowerCase() || 'openai';
  return p === 'openai' ? `openai|${String(host || '').trim().toLowerCase()}` : p;
}

/**
 * 凭据槽位：一个服务预设对应一个槽（2026-10-02 用户要求："切换服务预设时 Key 跟着切换"）。
 * 粒度与 asrCredentialApplies 的归属判定一致：OpenAI 兼容按**地址主机**分家
 * （硅基流动/Groq/OpenAI 都是 provider=openai，不按地址分就会把 A 家的 Key 发给 B 家），
 * 其余（讯飞/百度/腾讯/火山/百炼/本机）按 provider。
 */
export function asrCredentialSlot(provider, baseUrl) {
  return asrCredentialSlotOf(provider, asrEndpointHost(baseUrl));
}


/**
 * 取"这家存过的"某个凭据（asr.keys 映射优先；老配置的单槽凭据按归属算 —— 与
 * asrCredentialApplies 同一条口径，升级上来的实例行为不变）。
 * 运行时取凭据（core/config.js）用它；"保存时该用哪把、能不能认领"要用
 * asrCredentialResolve（2026-10-02 全量审查拆开的两件事）。
 */
export function asrCredentialFor(asr, kind, provider, baseUrl) {
  const slot = asrCredentialSlot(provider, baseUrl);
  const fromMap = String(credentialSlotEntry(asr?.keys, slot)?.[kind] || '').trim();
  if (fromMap) return fromMap;
  const providerField = kind === 'apiKey' ? 'apiKeyProvider' : `${kind}Provider`;
  const hostField = kind === 'apiKey' ? 'apiKeyHost' : '';
  const stored = String(asr?.[kind] || '').trim();
  if (!stored) return '';
  return asrCredentialApplies({ ...(asr || {}), baseUrl }, provider, stored, providerField, hostField) ? stored : '';
}

/**
 * 保存时解析"目标槽位该用哪把凭据"，返回 { value, owned }（2026-10-02 全量审查定稿）：
 *   owned=true  → 这把凭据**明确属于这家**（活动槽的归属钉匹配，或映射里这家存过的）；
 *                 保存时可以把归属钉写回去、并补进映射。
 *   owned=false → 只是"归属未知的老凭据"（asrCredentialApplies 的兜底规则）：值照用，
 *                 但**不许认领** —— 不回写归属钉、不塞映射，否则会把别家的凭据洗成这家的
 *                 （migrateConfig 的注释警告的正是这条路：只读盘或用户重填时才记归属）。
 * 顺序：活动槽（明确属于目标）→ 这家存过的 → 归属未知的老单槽。活动槽在前是为了让
 * "手改过活动槽、映射里还留着旧值"时**用活动槽那把**（与运行时同一口径）。
 */
export function asrCredentialResolve(asr, kind, provider, baseUrl) {
  const slot = asrCredentialSlot(provider, baseUrl);
  const providerField = kind === 'apiKey' ? 'apiKeyProvider' : `${kind}Provider`;
  const hostField = kind === 'apiKey' ? 'apiKeyHost' : '';
  const stored = String(asr?.[kind] || '').trim();
  const pin = String(asr?.[providerField] || '').trim().toLowerCase();
  if (stored && pin && asrCredentialApplies({ ...(asr || {}), baseUrl }, provider, stored, providerField, hostField)) {
    return { value: stored, owned: true };
  }
  const fromMap = String(credentialSlotEntry(asr?.keys, slot)?.[kind] || '').trim();
  if (fromMap) return { value: fromMap, owned: true };
  if (stored && !pin) return { value: stored, owned: false };
  return { value: '', owned: false };
}

/**
 * 按**槽位字符串**取"明确属于这家"的凭据（只认映射 + 归属钉匹配的活动槽，不含"归属未知"兜底）。
 * 给控制台的「显示」端点用：表单里刚切换、还没保存时，回显的必须是**目标槽位**那把 ——
 * 拿已保存配置的解析结果会把上一家的明文显示在新服务名下（2026-10-02 全量审查）。
 */
export function asrCredentialForSlot(asr, kind, slot) {
  const s = String(slot || '').trim().toLowerCase();
  if (!s) return { value: '', owned: false };
  const sep = s.indexOf('|');
  const provider = sep === -1 ? s : s.slice(0, sep);
  const host = sep === -1 ? '' : s.slice(sep + 1);
  const baseUrl = host ? `https://${host}` : '';
  const providerField = kind === 'apiKey' ? 'apiKeyProvider' : `${kind}Provider`;
  const hostField = kind === 'apiKey' ? 'apiKeyHost' : '';
  const fromMap = String(credentialSlotEntry(asr?.keys, s)?.[kind] || '').trim();
  if (fromMap) return { value: fromMap, owned: true };
  const stored = String(asr?.[kind] || '').trim();
  const pin = String(asr?.[providerField] || '').trim().toLowerCase();
  if (!stored || !pin) return { value: '', owned: false };
  return asrCredentialApplies({ ...(asr || {}), baseUrl }, provider, stored, providerField, hostField)
    ? { value: stored, owned: true } : { value: '', owned: false };
}

/**
 * 按槽位名取条目，**只认自有属性**。槽位名来自 asr.provider / 地址主机，是外部可控的：
 * `keys['constructor']` 会取到 Object.prototype.constructor（一个函数），`keys['__proto__']`
 * 会取到原型对象 —— 既可能把函数源码当成"存过的凭据"，也可能让下游按数组处理时直接抛错
 * （2026-10-04 复审 P2 实测）。与 ttsKeyFor / imageGenKeyResolveCore 同一口径。
 */
function credentialSlotEntry(keys, slot) {
  if (!keys || typeof keys !== 'object' || !Object.hasOwn(keys, slot)) return null;
  const entry = keys[slot];
  return entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
}

/**
 * 哪些槽存过凭据、存的是哪几项（给界面切换预设时显示掩码用；只下发布尔口径，不下发明文）。
 * 形状：{ 'openai|api.siliconflow.cn': ['apiKey'], tencent: ['secretId', 'secretKey'] }
 */
export function asrKeySlots(asr) {
  const out = {};
  const push = (slot, kind, value) => {
    const s = String(slot || '').trim().toLowerCase();
    if (!s || !String(value || '').trim()) return;
    // ⚠️ 必须用自有属性判定：`out` 是普通对象，`out['constructor']` 会取到
    // Object.prototype.constructor（一个函数），接着 `list.includes` 报
    // "list.includes is not a function"，整个 /api/config 500（2026-10-04 复审 P2 实测：
    // 一次 POST 就能把坏值写进 config.json，之后每次读配置都 500，且没有任何 API 能删掉它）。
    // 槽位名来自 asr.provider —— 客户端可控，所以这里按"不可信键名"处理（与 ttsKeyFor 同款）。
    if (!Object.hasOwn(out, s)) out[s] = [];
    const list = out[s];
    if (!list.includes(kind)) list.push(kind);
  };
  for (const [slot, entry] of Object.entries(asr?.keys || {})) {
    for (const kind of ['apiKey', 'secretId', 'secretKey']) push(slot, kind, entry?.[kind]);
  }
  // 老配置的单槽（升级上来、还没在控制台重存过）：按各自记的归属算槽，
  // 让"切走再切回"能照常显示掩码（新写入路径会把它归档进映射）。
  const fallbackProvider = String(asr?.provider || '').trim().toLowerCase();
  const apiKeyProvider = String(asr?.apiKeyProvider || '').trim().toLowerCase() || fallbackProvider;
  const apiKeyHost = String(asr?.apiKeyHost || '').trim().toLowerCase() || asrEndpointHost(asr?.baseUrl);
  push(asrCredentialSlotOf(apiKeyProvider, apiKeyHost), 'apiKey', asr?.apiKey);
  push(asrCredentialSlotOf(asr?.secretIdProvider || fallbackProvider, ''), 'secretId', asr?.secretId);
  push(asrCredentialSlotOf(asr?.secretKeyProvider || fallbackProvider, ''), 'secretKey', asr?.secretKey);
  return out;
}

/**
 * 读盘这一次给"有 Key 却没记归属"的老配置补记归属（与 pinStoredAsrCredentials 同款）。
 * 只在读盘做、合并路径不做 —— 合并时地址可能刚被这次 patch 改过，补记等于把老凭据绑到新主机。
 * 入口条件与 pinStoredAsrCredentials 同款：确实有 Key、确实没记归属。
 */
function pinUnboundImageGenKey(imageGen, apiBaseUrl) {
  if (!isPlainObject(imageGen)) return '';
  if (!String(imageGen.apiKey || '').trim()) return '';
  if (String(imageGen.apiKeyHost || '').trim()) return String(imageGen.apiKeyHost);
  return pinImageGenKeyHost(imageGen, apiBaseUrl);
}

/**
 * 给"有凭据、还没记归属"的老配置补上归属（凭据 → 服务，OpenAI 兼容的再补地址主机）。
 * 两个调用点，口径不同：
 *   · migrateConfig（每次合并都会跑）：只补没记过的（onlyUnbound）—— 否则客户端传来的空值
 *     会把"为别家地址存的"凭据悄悄改绑到当前地址上（2026-09-26 审查踩到过）。
 *   · loadConfig（只跑一次，读的是本机配置文件）：把所有能补的都补齐，老实例升级后
 *     "换服务/换地址要重填"的防线立刻生效。
 */
/**
 * 哪个凭据字段"哪家会用到"（与 config.js 的 asrConfigured 同一套口径）。
 * 补记归属时要看这张表：把一把 secretKey 记到 openai/volc 名下毫无意义，
 * 反而会挡住它真正的主人（腾讯/讯飞/百度），让用户白重填一次。
 */
const ASR_CREDENTIAL_PROVIDERS = {
  apiKey: ['volc', 'openai', 'aliyun', 'baidu', 'iflytek'],
  secretId: ['tencent'],
  secretKey: ['tencent', 'iflytek', 'baidu']
};

/**
 * 给"有凭据、还没记归属"的老配置补上归属（凭据 → 服务，OpenAI 兼容的再补地址主机）。
 * **只在读盘时调用**（loadConfig）：配置合并路径上补会把"归属未知的老凭据"洗成当前服务名下的，
 * 恰好就是"把 A 家的 Key 当成 B 家的"那条路（2026-09-26 审查踩到过）。之后归属只由用户重填更新。
 */
/**
 * "默认 provider 从 local 改成 openai"之后的一次性迁移（只在读盘时调用）。
 *
 * 为什么需要它：没显式存过 `asr.provider` 的老配置，语义会从"本机转写"变成"API Key 托管服务" ——
 * 本机装了 whisper 的实例会静默失效（2026-09-26 审查 P1）。
 * 规则：看得出装过本机转写（<数据目录>/asr 或配置里写了 localBin/localModel）→ local；
 * 否则用新默认，并把**归属未知**的凭据记到 `local` 名下 —— local 用不到凭据，
 * 于是它不会被发到用户从没选过的预置服务去（同一次审查 P1 的另一半）。
 */
export function applyAsrProviderFallback(asr, { localInstalled = false } = {}) {
  if (!isPlainObject(asr)) return '';
  asr.provider = localInstalled ? 'local' : ASR_DEFAULT_PROVIDER;
  // 这次 provider 是"升级默认值"而不是用户选的：记一个标记，让 asrApiKey 不要拿
  // 部署级的环境变量 Key 去请求一个用户从没选过的服务（2026-09-26 审查 P2）。
  // 用户从控制台保存一次（界面总会带上显式的 provider）就会清掉它。
  asr.providerDefaulted = true;
  if (!localInstalled) {
    for (const [field, providerField] of [
      ['apiKey', 'apiKeyProvider'], ['secretId', 'secretIdProvider'], ['secretKey', 'secretKeyProvider']
    ]) {
      if (String(asr[field] || '').trim() && !String(asr[providerField] || '').trim()) {
        asr[providerField] = 'local';
      }
    }
  }
  return asr.provider;
}

export function pinStoredAsrCredentials(asr, providerValue) {
  if (!isPlainObject(asr)) return;
  const provider = String(providerValue || '').trim().toLowerCase();
  if (!provider) return;                       // provider 未知：宁可留着"未绑定"，也不瞎记归属
  const host = asrEndpointHost(asr.baseUrl);
  const pin = (field, providerField, hostField = '') => {
    if (!String(asr[field] || '').trim()) return;
    if (!(ASR_CREDENTIAL_PROVIDERS[field] || []).includes(provider)) return;   // 这家不用它 → 不记
    const bound = String(asr[providerField] || '').trim();
    if (!bound) {
      asr[providerField] = provider;           // 第一次记归属
      // 归属与地址一起记：硅基流动/Groq/OpenAI 这几家 provider 都是 openai，
      // 不记地址的话换预设就不会要求重填，旧 Key 会被发到新域名
      if (hostField && provider === 'openai' && host) asr[hostField] = host;
      return;
    }
    // 已有归属：老配置里 provider 记了、但那时还没有 apiKeyHost 字段 —— 补上缺的主机
    if (hostField && bound === 'openai' && host && !String(asr[hostField] || '').trim()) {
      asr[hostField] = host;
    }
  };
  pin('apiKey', 'apiKeyProvider', 'apiKeyHost');
  pin('secretId', 'secretIdProvider');
  pin('secretKey', 'secretKeyProvider');
}

/**
 * 记下"这把图片生成的 Key 是给哪家的地址存的"，供后续判断"换了地址还能不能拿它发请求"。
 * 与 asr 的 apiKeyProvider/apiKeyHost 是同一条道理：把 A 家的 Key 发给 B 家是**静默事故**
 * （不会报错，只会在别家后台留下一条 401 或一条意外计费）。只在真的提交了新 Key 时调用。
 * 地址留空＝跟聊天模型同一家，按模型地址记；地址解析不出主机就记空串（= 未绑定）。
 */
export function pinImageGenKeyHost(imageGen, apiBaseUrl) {
  if (!isPlainObject(imageGen)) return '';
  const base = String(imageGen.baseUrl || '').trim() || String(apiBaseUrl || '').trim();
  imageGen.apiKeyHost = asrEndpointHost(base);
  return imageGen.apiKeyHost;
}

/**
 * 取"某个主机上存过的图片生成 Key"（活动槽归属匹配优先，其次 keys 映射；老配置只有单槽
 * apiKey + apiKeyHost，"没记归属"的那把按"当前地址能用"算 —— 与 imageGenKeyApplies 一致）。
 * 运行时/判定端读它；"保存时该用哪把、能不能认领"用 imageGenKeyResolve（2026-10-02 全量审查拆开）。
 */
/**
 * 保存时解析"目标主机该用哪把 Key"，返回 { value, owned }（与 asrCredentialResolve 同款）：
 *   owned=true  → 明确属于这个主机（活动槽的 apiKeyHost 就是它，或映射里这家存过的）→ 可写回钉；
 *   owned=false → "没记归属"的老单槽兜底：值照用，但**不认领**（不写 apiKeyHost、不塞映射）。
 */
export function imageGenKeyResolve(imageGen, host) {
  return imageGenKeyResolveCore(imageGen, host, { allowUnbound: true });
}

/** 只认"明确属于这个主机"的那把（控制台「显示」端点给"表单里换到别的主机"时用）。 */
export function imageGenKeyOwnedBy(imageGen, host) {
  return imageGenKeyResolveCore(imageGen, host, { allowUnbound: false }).value;
}

function imageGenKeyResolveCore(imageGen, host, { allowUnbound }) {
  const h = String(host || '').trim().toLowerCase();
  if (!h) return { value: '', owned: false };
  const active = String(imageGen?.apiKey || '').trim();
  const boundHost = String(imageGen?.apiKeyHost || '').trim().toLowerCase();
  if (active && active !== '******' && boundHost && boundHost === h) return { value: active, owned: true };
  // 用**自有属性**读映射：`keys['constructor']` 会命中原型链，把函数的源码当"这家存过的 Key"
  // （2026-10-02 推前复审实测：host=constructor 会返回 "function Object() { [native code] }" 并标 owned）
  const map = imageGen?.keys;
  const fromMap = map && typeof map === 'object' && Object.hasOwn(map, h) ? String(map[h] || '').trim() : '';
  if (fromMap) return { value: fromMap, owned: true };
  if (allowUnbound && active && active !== '******' && !boundHost) return { value: active, owned: false };
  return { value: '', owned: false };
}

/** 哪些主机存过 Key（给界面在切换预设时显示掩码用；只下发布尔口径，不下发明文）。 */
export function imageGenKeyHosts(imageGen) {
  const hosts = Object.entries(imageGen?.keys || {})
    .filter(([, v]) => String(v || '').trim())
    .map(([k]) => String(k).trim().toLowerCase())
    .filter(Boolean);
  const legacyHost = String(imageGen?.apiKeyHost || '').trim().toLowerCase();
  if (legacyHost && String(imageGen?.apiKey || '').trim() && !hosts.includes(legacyHost)) hosts.push(legacyHost);
  return hosts;
}

export {
  fallbackTargetHost, pinUnboundFallbackKey, pinUnboundImageGenKey
};
