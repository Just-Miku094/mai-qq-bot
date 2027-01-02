import { pendingRuntimeConfig } from './runtime-transition.js';
import { retireChangedChannels } from './channel-cache.js';
import { invalidateMovedVision } from './vision-target.js';
import { planCredentialPins, planFallbackPin } from './credential-pins.js';
import { credentialTarget } from './credential-target.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { prepareDailyWriter } from './daily-writer.js';
import path from 'node:path';
import { CONFIG_FILE, DATA_DIR } from './paths.js';
import { normalizeMomentWindows } from '../features/moment-schedule.js';
import { normalizeLivingMemoryConfig } from '../living-memory/config.js';
import { applyPersonaPerChatTemplates, applyPersonaTemplate, normalizeBehaviorProfile } from '../personas.js';
import { asrLocalBinFor, asrLocalModelFor, findWhisperBinSyncFor } from './asr-local-paths.js';
import {
  ASR_PROVIDERS, applyAsrProviderFallback, asrEndpointHost, fallbackTargetHost, pinStoredAsrCredentials,
  pinUnboundFallbackKey, pinUnboundImageGenKey
} from './config-credentials.js';
import { DEFAULT_CONFIG } from './config-defaults.js';
import { deepMerge, isPlainObject } from './config-merge.js';
import { migrateConfig } from './config-migrations.js';
import { idList } from './list.js';
import {
  clampProbability, legacySliderToProbability, legacyTierToProbability, sliderToTier
} from './tier-slider.js';
import { normalizeTimeControl } from './time-control.js';
import { normalizeTokenSaverMode } from './token-saver.js';

export { ROOT, DATA_DIR, CONFIG_FILE } from './paths.js';
export { WHISPER_BIN_CANDIDATES } from './asr-local-paths.js';
export { DEFAULT_CONFIG } from './config-defaults.js';
export {
  ASR_PROVIDERS, ASR_DEFAULT_PROVIDER, asrEndpointHost, ASR_DERIVED_KEYS, IMAGEGEN_DERIVED_KEYS,
  asrCredentialApplies, asrCredentialSlotOf, asrCredentialSlot, asrCredentialFor, asrCredentialResolve,
  asrCredentialForSlot, asrKeySlots, applyAsrProviderFallback, pinStoredAsrCredentials, pinImageGenKeyHost,
  imageGenKeyResolve, imageGenKeyOwnedBy, imageGenKeyHosts
} from './config-credentials.js';
export { migratePluginIndexUrl, migrateMetasoBaseUrl, normalizePersonaPerChat } from './config-migrations.js';

// 配置管理：data/config.json，UI 可写。所有字段都有默认值。

/** 本机转写模型 / 可执行文件定位：实现在 asr-local-paths.js，这里保留带 getConfig() 默认值的原名。 */
export function asrLocalModel(cfg = getConfig()) { return asrLocalModelFor(cfg); }
export function asrLocalBin(cfg = getConfig()) { return asrLocalBinFor(cfg); }
export function findWhisperBinSync(cfg = getConfig()) { return findWhisperBinSyncFor(cfg); }

// 控制台把 updateConfig 的校验失败映射成 400：用显式标记，不靠匹配错误文案
//（英文校验信息会被当成 500，文件系统错误也可能反而被误判成用户输入）。
function invalidConfig(message) {
  return Object.assign(new Error(message), { httpStatus: 400 });
}
function configConflict(message, conflict) {
  return Object.assign(new Error(message), {
    httpStatus: 409,
    code: 'CONFIG_CONFLICT',
    configConflict: conflict || null
  });
}

// 最近一次读盘看到的原文，用于识别"进程运行期间 config.json 被外部改过"。
let lastDiskText = null;
let lastConfigConflict = null;
let pendingExternalDiskText = null;
// The revision must describe the file that produced the *installed* config.
// A separate loadConfig() call can inspect another file without installing it.
let installedDiskText = null;

export function peekInitializedConfig() {
  return currentConfig;
}

function unavailable() {
  return Object.assign(new Error('Configuration snapshot unavailable'), { httpStatus: 503 });
}

// Never load, migrate, back up, or acknowledge an external file in a preview.
// An absent file is a legitimate baseline for a fresh installation.
function checkedDiskText() {
  if (!currentConfig) throw unavailable();
  let text = null;
  try {
    if (!fs.statSync(CONFIG_FILE).isFile()) throw unavailable();
    text = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw unavailable();
  }
  if (text !== installedDiskText) throw configConflict('配置已更改，请重新加载', null);
  return text;
}

export function initializedSnapshot() {
  const diskText = checkedDiskText();
  return { config: structuredClone(currentConfig), diskText };
}

/** 最近一次检测到的外部修改冲突（控制台用；不随保存清空）。 */
export function getConfigConflict() {
  return lastConfigConflict ? { ...lastConfigConflict } : null;
}

/**
 * 写盘前先看磁盘是否被外部改过：是则把磁盘版本另存一份，再继续写内存快照。
 * 备份失败时直接抛错，宁可不保存也不静默覆盖用户刚改的文件。
 */
function backupExternalConfigIfNeeded() {
  let diskText;
  try {
    diskText = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (lastDiskText === null) {
    lastDiskText = diskText;
    return null;
  }
  if (diskText === lastDiskText) return null;
  // 同一次外部修改只备份一次：用户选“覆盖”重试时不能又生成一份。
  if (pendingExternalDiskText === diskText && lastConfigConflict?.backupPath) return lastConfigConflict.backupPath;
  const backupPath = `${CONFIG_FILE}.conflict-${Date.now()}-${process.pid}.bak`;
  // 先写备份再动 config.json：备份失败会抛错，调用方本次保存直接失败，不会覆盖磁盘版本。
  fs.writeFileSync(backupPath, diskText, { mode: 0o600, flush: true });
  try { fs.chmodSync(backupPath, 0o600); } catch { /* 备份已写入 */ }
  lastConfigConflict = { at: Date.now(), backupPath };
  pendingExternalDiskText = diskText;
  console.warn(`[config] 检测到 config.json 被进程外修改，磁盘版本已备份到 ${path.basename(backupPath)}`);
  return backupPath;
}

/** 统一的配置落盘：冲突备份 + 原子写 + 0600 + 更新 lastDiskText。 */
function writeConfigFile(config, { force = false, protectedWrite = false } = {}) {
  const text = JSON.stringify(config, null, 2);
  if (protectedWrite) checkedDiskText();
  const backupPath = protectedWrite ? null : backupExternalConfigIfNeeded();
  if (backupPath && !force) {
    throw configConflict('config.json 已被外部修改，本次保存未写入；请选择重新加载或确认覆盖', {
      ...lastConfigConflict
    });
  }
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp.${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx', flush: true });
    // An editor may have replaced the file while the temporary copy flushed.
    if (protectedWrite) checkedDiskText();
    // 普通保存、预检确认和独立渠道操作共用此处。缓存写入可能耗时，
    // 因此在作废后再核对一次外部编辑；任何一步失败都不提交配置。
    if (retireChangedChannels(currentConfig, config) && protectedWrite) checkedDiskText();
    fs.renameSync(tmp, CONFIG_FILE);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      try { fs.unlinkSync(tmp); } catch { /* nothing was created or already gone */ }
    }
    throw error;
  }
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* 保留已成功写入 */ }
  lastDiskText = installedDiskText = text;
  pendingExternalDiskText = null;
}

export function loadConfig({ strict = false } = {}) {
  const checkpoint = pendingRuntimeConfig();
  let rawText = null;
  try {
    if (checkpoint) {
      const file = fs.lstatSync(CONFIG_FILE, { throwIfNoEntry: false });
      if (file && !file.isFile()) throw invalidConfig('Invalid configuration');
    }
    rawText = fs.readFileSync(CONFIG_FILE, 'utf8');
    lastDiskText = rawText;
    let text = rawText;
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const object = JSON.parse(text);
    if (checkpoint && (!isPlainObject(object) || (Object.hasOwn(object, 'runtime') && (
      !isPlainObject(object.runtime)
      || (Object.hasOwn(object.runtime, 'mode') && !['active', 'observe'].includes(object.runtime.mode))
      || (Object.hasOwn(object.runtime, 'paused') && typeof object.runtime.paused !== 'boolean')
    )))) throw invalidConfig('Invalid configuration');
    if (strict && !isPlainObject(object)) throw invalidConfig('Invalid configuration');
    const parsed = migrateConfig(object);
    const merged = deepMerge(DEFAULT_CONFIG, parsed);
    // ── provider 迁移（2026-09-26）──
    // 默认 provider 从 local 改成 openai 之后，**没显式存过 provider** 的老配置语义会变：
    // 本机装了 whisper 的实例会从"能用"变成"没配齐"（静默失效，2026-09-26 审查 P1）。
    // 按"能不能看出装过本机转写"回填：装了 → local；没装 → 保持新默认（openai）。
    const declaredProvider = String(parsed?.asr?.provider || '').trim().toLowerCase();
    if (!ASR_PROVIDERS.includes(declaredProvider)) {
      // 判"这台机器装过本机转写吗"**必须用运行期同一套解析**（配置 > 环境变量 > <数据目录>/asr、
      // 仓库 models/、~/.cache/whisper.cpp、PATH 里的 whisper-cli）——只认安装脚本落点会漏掉
      // PATH/标准目录装的用户，把他们静默切成 openai（2026-09-26 审查 P1）。
      const localCfg = { asr: (parsed && parsed.asr) || {} };
      const localLooksInstalled = asrLocalModel(localCfg) !== '' && Boolean(findWhisperBinSync(localCfg));
      const next = applyAsrProviderFallback(merged.asr, { localInstalled: localLooksInstalled });
      console.warn(`[config] 语音转写没记过 provider：按本机 ${localLooksInstalled ? '装过 whisper.cpp → local' : '没装 whisper.cpp → 新默认 ' + next}`
        + '（用户从控制台保存一次即固化）');
    }
    // 读盘这一次把老配置的凭据归属补齐（provider + OpenAI 兼容的地址主机）：
    // 升级后"换服务/换地址要重填"的防线立刻生效，而不是等用户碰一次设置才生效
    const asrProviderValue = String(merged.asr?.provider || '').trim().toLowerCase();
    if (asrProviderValue) pinStoredAsrCredentials(merged.asr, asrProviderValue);
    // 图片生成同款：老配置只有单槽 apiKey、没有 apiKeyHost，不补记的话升级后"换个预设"就拿旧
    // Key 去撞新地址 —— 而那在升级前一直是好用的。只在读盘补，合并路径不补（见 migrateConfig）
    pinUnboundImageGenKey(merged.imageGen, merged.api?.baseUrl);
    // 兜底模型同款：老配置只有 api.fallback.apiKey，按当前地址补记归属；换主机后运行期据此拒用旧 Key
    pinUnboundFallbackKey(merged.api);
    applyPersonaTemplate(merged);
    applyPersonaPerChatTemplates(merged);   // 绑了内置卡就按 roles/*.md 刷新正文（卡文件是唯一来源）
    return merged;
  } catch (error) {
    // 启动时没有文件 = 基线是“空”；之后若外部先放了一份 config.json 进来，
    // 首次保存也要把它当外部修改备份，而不是当成自己的初始文件直接覆盖。
    // Never install defaults over a broken or unexpectedly missing baseline
    // while a runtime transition awaits verification, even on the lock read.
    if (checkpoint && !(checkpoint.allowAbsent && rawText === null && error?.code === 'ENOENT')) {
      throw Object.assign(new Error('Runtime transition requires verification'), { code: 'RUNTIME_TRANSITION' });
    }
    if (strict) throw error;
    if (error?.code === 'ENOENT') lastDiskText = '';
    // 读不动/解析不了就**先把原件留一份**再退回默认值：config.js 的 stabilize 会把结果持久化，
    // 原来这里只是静默返回默认配置 —— 手改坏一个字符，apiKey、白名单、人设就整份被覆盖掉了。
    if (fs.existsSync(CONFIG_FILE)) {
      try { fs.copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.broken-${Date.now()}`); } catch { /* 备份失败不阻断启动 */ }
      console.warn('[config] 读取 config.json 失败，原文件已备份成 config.json.broken-*：', error?.message ?? error);
    }
    const fresh = structuredClone(DEFAULT_CONFIG);
    applyPersonaTemplate(fresh);
    applyPersonaPerChatTemplates(fresh);
    return fresh;
  }
}

let currentConfig = null;
let saveTimers = new Map();
const timeControlListeners = new Set();

export function onTimeControlChange(listener) {
  timeControlListeners.add(listener);
  return () => timeControlListeners.delete(listener);
}

function notifyTimeControlChange() {
  for (const listener of timeControlListeners) listener();
}

/** 取当前生效配置（未初始化时从磁盘读）。 */
export function getConfig() {
  if (!currentConfig) {
    currentConfig = loadConfig();
    installedDiskText = lastDiskText || null;
  }
  return currentConfig;
}

/** 所有实验画像能力的唯一总闸门。 */
export function identityPilotEnabled(cfg = getConfig()) {
  return cfg?.identityPilot?.enabled === true;
}

export function friendProposalEnabled(cfg = getConfig()) {
  return identityPilotEnabled(cfg) && cfg?.identityPilot?.friendProposal?.enabled === true;
}

export function triggeredFriendProposalEnabled(cfg = getConfig()) {
  return friendProposalEnabled(cfg)
    && cfg?.identityPilot?.friendProposal?.mode === 'triggered';
}

export function promptFriendProposalEnabled(cfg = getConfig()) {
  return friendProposalEnabled(cfg)
    && cfg?.identityPilot?.friendProposal?.mode !== 'triggered';
}

export function incomingFriendRequestEnabled(cfg = getConfig()) {
  return identityPilotEnabled(cfg)
    && cfg?.identityPilot?.incomingFriendRequest?.enabled === true;
}

export function friendRequestDispatchEnabled(cfg = getConfig()) {
  return friendProposalEnabled(cfg)
    && cfg?.identityPilot?.friendProposal?.activeDispatchEnabled === true;
}

export function slangPilotEnabled(cfg = getConfig()) {
  return cfg?.slangPilot?.enabled === true;
}

export function incidentPilotEnabled(cfg = getConfig()) {
  return cfg?.incidentPilot?.enabled === true;
}

/** 控制台可粘贴的长文本上界（见 updateConfig 里的说明）。 */
const PERSONA_ROLE_TEXT_MAX = 20000;
const PERSONA_CUSTOM_RULES_MAX = 4000;
const MEMBER_NOTE_MAX = 200;
const MEMBER_NOTES_MAX = 2000;
const STICKER_COLLECT_CRITERIA_MAX = 2000;   // 与 src/onebot/sticker-manager.js 的判定期截断同口径

/** 备注表归一化：值去空白并截断，丢空值，条目数设上限（防止备注表无限膨胀）。 */
function clampMemberNotes(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  let count = 0;
  for (const [key, note] of Object.entries(value)) {
    if (count >= MEMBER_NOTES_MAX) break;
    const text = String(note ?? '').trim();
    if (!text) continue;
    out[String(key)] = text.slice(0, MEMBER_NOTE_MAX);
    count += 1;
  }
  return out;
}

/** 从调用方提供的快照规划配置（深合并到当前值：对象字段递归合并、数组整体替换；
 *  映射型字段（如 api.modelPrices）要"删掉旧键"时传 `{ __replace__: X }` 整体替换）。 */
export function planLegacyConfigUpdate(current, patch) {
  // 人设段传了 null / 数组 / 标量（手写 API 调用、坏客户端）时当"没改人设"处理：
  // 直接把这个键从 patch 里摘掉，免得它在合并/迁移里被当成"恢复默认人设"，甚至抛错。
  const safePatch = isPlainObject(patch) ? structuredClone(patch) : {};
  if ('persona' in safePatch && !isPlainObject(safePatch.persona)) delete safePatch.persona;
  // 按群人设同理：标量/数组/null 当"这次没改"处理，别让一次坏请求把所有群的覆盖清空
  if ('personaPerChat' in safePatch && !isPlainObject(safePatch.personaPerChat)) delete safePatch.personaPerChat;
  // 三个带凭据的段同理：它们被 migrateConfig 归一化成 {}，等于**整段清空**（连 keys 映射与
  // 归属钉一起丢），而不是"这次没改"。坏输入最该被忽略，不该当成用户要求清空（2026-10-03 全量审查）。
  for (const sec of ['asr', 'tts', 'imageGen']) {
    if (sec in safePatch && !isPlainObject(safePatch[sec])) delete safePatch[sec];
  }
  // 下面这些段是直接写属性用的（next.api.maxRunTokens = …），客户端送来标量或数组时
  // 会抛 TypeError（ESM 是严格模式）→ 整个 /api/config 返回 500。坏输入最该被忽略，
  // 不该把整次保存带崩（2026-10-04 复审 P2）。
  for (const sec of ['api', 'conversation', 'dailyMoments', 'qzoneInteractions']) {
    if (sec in safePatch && !isPlainObject(safePatch[sec])) delete safePatch[sec];
  }
  // 兜底 Key 的归属钉只由服务端算：客户端送来的 apiKeyHost / keyHost 一律不认，
  // 否则可以把存给 A 家的旧 Key 改绑到 B 家，绕过下面运行期的同主机校验。
  const patchApi = isPlainObject(safePatch.api) ? safePatch.api : null;
  const patchApiBody = patchApi && isPlainObject(patchApi.__replace__) ? patchApi.__replace__ : patchApi;
  const patchFbRaw = isPlainObject(patchApiBody?.fallback) ? patchApiBody.fallback : null;
  const patchFbBody = patchFbRaw && isPlainObject(patchFbRaw.__replace__) ? patchFbRaw.__replace__ : patchFbRaw;
  const patchFbKeyRaw = patchFbBody && Object.hasOwn(patchFbBody, 'apiKey')
    ? String(patchFbBody.apiKey ?? '').trim()
    : null;
  if (patchFbBody) {
    delete patchFbBody.apiKeyTarget;
    delete patchFbBody.hasApiKeyTarget;
    delete patchFbBody.apiKeyHost;
    delete patchFbBody.keyHost;
    delete patchFbBody.hasApiKey;
    delete patchFbBody.hasApiKeyHost;
    // 掩码 = 保持原 Key：不能把字面量 ****** 存成新 Key
    if (patchFbKeyRaw === '******') delete patchFbBody.apiKey;
  }
  // 归属钉的基准必须用"改动前"的值：保存路径里 next 已经被合并成新地址了。
  const prevFallback = current.api?.fallback || {};
  const prevFallbackHost = String(prevFallback.apiKeyHost || '').trim().toLowerCase();
  const next = migrateConfig(deepMerge(current, safePatch), { quiet: true });
  prepareDailyWriter(current, next, safePatch);
  planCredentialPins(current, next, safePatch);
  // ── 兜底模型的凭据归属与可用性 ──
  // Key 只在"这次提交了新的非掩码 Key"时改绑到本次目标主机；其他保存只沿用旧绑定。
  // 换了主机却没重填 Key 时保留旧绑定，运行期会因主机不一致拒绝切兜底（见 llm.js 的 pickFallback），
  // 这样切回原地址时旧 Key 还能用，也不会静默把旧 Key 发给新主机。
  if (isPlainObject(next.api?.fallback)) {
    const fb = next.api.fallback;
    const targetHost = fallbackTargetHost(next.api);
    const key = String(fb.apiKey || '').trim();
    const submittedNewKey = Boolean(patchFbKeyRaw && patchFbKeyRaw !== '******');
    if (!key) {
      fb.apiKeyHost = '';
    } else if (submittedNewKey) {
      fb.apiKeyHost = targetHost;
    } else {
      fb.apiKeyHost = prevFallbackHost || String(fb.apiKeyHost || '').trim().toLowerCase() || targetHost;
    }
    planFallbackPin(current, next, submittedNewKey);
    fb.model = String(fb.model || '').trim();
    // 只在这次确实改了 api 段时校验：别的页面保存（插件、技能、外观）不该被一份
    // 早已失效的兜底配置挡住；而改地址/开关/Key 时必须当场把"看起来生效、实际不兜底"挡下。
    if (fb.enabled === true && Object.hasOwn(safePatch, 'api')) {
      if (!fb.model) throw invalidConfig('api.fallback.model is required when fallback is enabled');
      const primaryHost = asrEndpointHost(next.api?.baseUrl);
      // 跨服务商却没有独立 Key：运行期本来就会拒绝（绝不沿用主渠道 Key），保存时就别谎报成功。
      if (targetHost && primaryHost && targetHost !== primaryHost && !key) {
        throw invalidConfig('api.fallback.apiKey is required when the fallback host differs from the primary host');
      }
      // 旧 Key 绑在另一家：换地址后没重填，切兜底也不会生效（运行期同口径）。
      const target = credentialTarget(String(fb.baseUrl || '').trim() || next.api.baseUrl);
      if (key && ((targetHost && fb.apiKeyHost && targetHost !== String(fb.apiKeyHost).toLowerCase())
        || (Object.hasOwn(fb, 'apiKeyTarget') && (!target || fb.apiKeyTarget !== target)))) {
        throw Object.assign(invalidConfig('api.fallback.apiKey belongs to another host; re-enter it after changing the base URL'), {
          code: 'INVALID_PROVIDER_KEY'
        });
      }
    }
  }
  // 目录优先：当前选中的 provider 在 providerKeys 里有 Key 时，顶层 api.apiKey（手动模式遗留字段）
  // 已经没有任何用处 —— 留着它就是"换过主模型 API，config.json 里却还躺着旧 Key"的来源
  //（2026-10-13 用户反馈：换过 API 之后仍能读到那把没额度的旧 Key）。任何一次保存都会走这里，于是自愈。
  // 只有当**没有**目录 Key 时才保留它（手动模式 / 老配置的真实凭据）。
  const pidNow = String(next.api?.provider || '');
  if (pidNow && String(next.providerKeys?.[pidNow] || '').trim() && String(next.api?.apiKey || '').trim()) {
    next.api.apiKey = '';
  }
  // 人设绑定与正文的优先级，只在配置保存这一层定：
  //   1) patch 里写了 roleText 但没给 templateId = 手写正文 → 自动解绑，正文按你写的来；
  //   2) patch 里给了 templateId（控制台选卡）→ 卡文件说了算，正文按 roles/*.md 刷新；
  //   3) 两者都没给（改别的字段、升级带的正文更新）→ 绑着就刷新。
  const patchPersona = safePatch.persona ?? {};
  if (patchPersona.templateId === undefined && patchPersona.roleText !== undefined) {
    next.persona.templateId = '';
  }
  next.persona.behaviorProfile = normalizeBehaviorProfile(next.persona.behaviorProfile);
  if (patchPersona?.templateId !== undefined || patchPersona?.roleText === undefined) {
    applyPersonaTemplate(next);
    applyPersonaPerChatTemplates(next);
  }
  // 长文本字段在"写入这一侧"设上界（放在 applyPersonaTemplate 之后，保证最终值也被夹住）：
  // roleText / customRules 每次请求都会进系统提示词，memberNotes 会进控制台回包与 config.json，
  // 而 /api/config 唯一的兜底是 2MB 请求体 —— 一次粘贴事故就能把模型上下文打爆，
  // 并让之后每次保存都搬运这几百 KB（2026-09-29 审查 P2）。
  // 触发条件是"这次 patch 带了该字段"：不带就不动它，所以无关保存不会改写存量值。
  // 注意 memberNotes 是按整张表夹的：控制台每次保存都整表回传，做不到只夹被改的那个键。
  if (patchPersona.roleText !== undefined && typeof next.persona.roleText === 'string') {
    next.persona.roleText = next.persona.roleText.slice(0, PERSONA_ROLE_TEXT_MAX);
  }
  if (patchPersona.customRules !== undefined && typeof next.persona.customRules === 'string') {
    next.persona.customRules = next.persona.customRules.slice(0, PERSONA_CUSTOM_RULES_MAX);
  }
  if ('memberNotes' in safePatch) next.memberNotes = clampMemberNotes(next.memberNotes);
  // 表情判定标准（2026-10-10 补上控制台输入后同口径）：只在本次 patch 带了该字段时夹到 2000 字
  // （与 src/onebot/sticker-manager.js 判定期的截断一致）；无关保存不改写存量值。
  if (safePatch.sticker?.collectCriteria !== undefined && typeof next.sticker?.collectCriteria === 'string') {
    next.sticker.collectCriteria = next.sticker.collectCriteria.slice(0, STICKER_COLLECT_CRITERIA_MAX);
  }
  next.tokenSaver = { ...(next.tokenSaver || {}), mode: normalizeTokenSaverMode(next.tokenSaver?.mode) };
  next.timeControl = normalizeTimeControl(next.timeControl);
  next.livingMemory = normalizeLivingMemoryConfig(next.livingMemory);
  next.dailyMoments.scheduleWindows = normalizeMomentWindows(next.dailyMoments.scheduleWindows);
  if (!['observe', 'active'].includes(next.runtime?.mode)) throw invalidConfig('Invalid runtime mode');
  if (!['legacy', 'threaded', 'lifecycle'].includes(next.conversation?.mode)) {
    throw invalidConfig('Invalid conversation mode');
  }
  for (const mode of Object.values(next.conversation?.groupModes || {})) {
    if (!['legacy', 'threaded', 'lifecycle'].includes(mode)) {
      throw invalidConfig('Invalid group conversation mode');
    }
  }
  next.api.maxRunTokens = Math.min(
    1000000,
    Math.max(20000, Math.round(Number(next.api.maxRunTokens) || DEFAULT_CONFIG.api.maxRunTokens))
  );
  next.api.contextWindowTokens = Math.min(
    2000000,
    Math.max(
      16000,
      Math.round(Number(next.api.contextWindowTokens) || DEFAULT_CONFIG.api.contextWindowTokens)
    )
  );
  let wakeMin = Math.min(
    20000,
    Math.max(0, Math.round(Number(next.wakeDelayMinMs) || 0))
  );
  let wakeMax = Math.min(
    20000,
    Math.max(0, Math.round(Number(next.wakeDelayMaxMs) || 0))
  );
  if (wakeMin > wakeMax) [wakeMin, wakeMax] = [wakeMax, wakeMin];
  next.wakeDelayMinMs = wakeMin;
  next.wakeDelayMaxMs = wakeMax;
  next.wakeDelayMs = Math.round((wakeMin + wakeMax) / 2);
  next.conversation.lifecycleRolloverInputTokens = Math.min(
    500000,
    Math.max(
      5000,
      Math.round(
        Number(next.conversation.lifecycleRolloverInputTokens)
        || DEFAULT_CONFIG.conversation.lifecycleRolloverInputTokens
      )
    )
  );
  const interactions = next.qzoneInteractions || {};
  next.qzoneInteractions = {
    ...interactions,
    enabled: interactions.enabled === true,
    startupCatchup: interactions.startupCatchup === true,
    feedIntervalMinutes: Math.min(1440, Math.max(5, Number(interactions.feedIntervalMinutes) || 60)),
    replyIntervalMinutes: Math.min(1440, Math.max(1, Number(interactions.replyIntervalMinutes) || 5)),
    feedFetchCount: Math.min(50, Math.max(1, Number(interactions.feedFetchCount) || 30)),
    ownPostCount: Math.min(30, Math.max(1, Number(interactions.ownPostCount) || 10)),
    maxAgeHours: Math.min(720, Math.max(1, Number(interactions.maxAgeHours) || 72)),
    maxBatchItems: Math.min(50, Math.max(1, Number(interactions.maxBatchItems) || 20)),
    maxLikesPerRun: Math.min(20, Math.max(0, Number(interactions.maxLikesPerRun) || 0)),
    maxCommentsPerRun: Math.min(10, Math.max(0, Number(interactions.maxCommentsPerRun) || 0)),
    maxRepliesPerRun: Math.min(20, Math.max(0, Number(interactions.maxRepliesPerRun) || 0)),
    commentMaxChars: Math.min(200, Math.max(5, Number(interactions.commentMaxChars) || 60)),
    replyMaxChars: Math.min(200, Math.max(5, Number(interactions.replyMaxChars) || 60)),
    allowLikes: interactions.allowLikes !== false,
    allowComments: interactions.allowComments !== false,
    allowReplies: interactions.allowReplies !== false,
    actionDelayMinMs: Math.min(10000, Math.max(0, Number(interactions.actionDelayMinMs) || 0)),
    actionDelayMaxMs: Math.min(15000, Math.max(0, Number(interactions.actionDelayMaxMs) || 0)),
    maxDecisionRounds: Math.min(5, Math.max(1, Number(interactions.maxDecisionRounds) || 3))
  };
  const identity = next.identityPilot || {};
  const incomingFriendRequest = identity.incomingFriendRequest || {};
  const friendProposal = identity.friendProposal || {};
  const triggered = friendProposal.triggered || {};
  const rawWeights = triggered.weights || {};
  const finiteNumber = (value, fallback) => (
    Number.isFinite(Number(value)) ? Number(value) : fallback
  );
  const clampNumber = (value, min, max, fallback) => Math.min(
    max,
    Math.max(min, finiteNumber(value, fallback))
  );
  const clampInteger = (value, min, max, fallback) =>
    Math.round(clampNumber(value, min, max, fallback));
  const weights = {
    quality: clampInteger(rawWeights.quality, 0, 100, 40),
    interest: clampInteger(rawWeights.interest, 0, 100, 30),
    reciprocity: clampInteger(rawWeights.reciprocity, 0, 100, 20),
    stability: clampInteger(rawWeights.stability, 0, 100, 10)
  };
  if (Object.values(weights).reduce((sum, value) => sum + value, 0) !== 100) {
    throw invalidConfig('主动好友评估权重合计必须为 100');
  }
  next.identityPilot = {
    ...identity,
    enabled: identity.enabled === true,
    graduated: identity.graduated === true,
    incomingFriendRequest: {
      ...incomingFriendRequest,
      enabled: incomingFriendRequest.enabled === true,
      autoWhitelist: incomingFriendRequest.autoWhitelist !== false,
      maxPending: Math.min(
        500,
        Math.max(1, Math.round(Number(incomingFriendRequest.maxPending) || 50))
      )
    },
    friendProposal: {
      ...friendProposal,
      enabled: friendProposal.enabled === true,
      graduated: friendProposal.graduated === true,
      activeDispatchEnabled: friendProposal.enabled === true
        && friendProposal.activeDispatchEnabled === true,
      ownerUin: /^\d{5,15}$/.test(String(friendProposal.ownerUin || '').trim())
        ? String(friendProposal.ownerUin).trim()
        : '',
      mode: friendProposal.mode === 'prompt' ? 'prompt' : 'triggered',
      minMessageCount: Math.min(
        10000,
        Math.max(1, Math.round(Number(friendProposal.minMessageCount) || 50))
      ),
      cooldownDays: Math.min(
        365,
        Math.max(1, Math.round(Number(friendProposal.cooldownDays) || 30))
      ),
      maxPending: Math.min(
        100,
        Math.max(1, Math.round(Number(friendProposal.maxPending) || 10))
      ),
      triggered: {
        ...triggered,
        probability: clampNumber(triggered.probability, 0, 1, 0.05),
        historyDays: clampInteger(triggered.historyDays, 1, 365, 30),
        minMessages: clampInteger(triggered.minMessages, 0, 10000, 50),
        minActiveDays: clampInteger(triggered.minActiveDays, 0, 365, 3),
        minDirectExchanges: clampInteger(triggered.minDirectExchanges, 0, 1000, 3),
        maxTriggerAgeMinutes: clampInteger(
          triggered.maxTriggerAgeMinutes,
          1,
          1440,
          10
        ),
        friendStatusMaxAgeMinutes: clampInteger(
          triggered.friendStatusMaxAgeMinutes,
          1,
          1440,
          15
        ),
        drawCooldownMinutes: clampInteger(triggered.drawCooldownMinutes, 1, 10080, 30),
        maxDrawsPerUserPerDay: clampInteger(
          triggered.maxDrawsPerUserPerDay,
          1,
          1000,
          6
        ),
        maxReviewsPerDay: clampInteger(triggered.maxReviewsPerDay, 0, 1000, 10),
        skipCooldownDays: clampInteger(triggered.skipCooldownDays, 0, 365, 7),
        errorCooldownMinutes: clampInteger(
          triggered.errorCooldownMinutes,
          1,
          10080,
          60
        ),
        maxQueueAgeSeconds: clampInteger(triggered.maxQueueAgeSeconds, 5, 3600, 120),
        scoreThreshold: clampInteger(triggered.scoreThreshold, 0, 100, 70),
        weights
      }
    }
  };
  if (
    next.identityPilot.enabled
    && (
      next.identityPilot.friendProposal.enabled
      || next.identityPilot.incomingFriendRequest.enabled
    )
  ) {
    const ownerUin = next.identityPilot.friendProposal.ownerUin;
    if (!ownerUin) throw invalidConfig('好友审批功能需要配置管理员 QQ');
    if (
      next.allowAllWhenEmpty !== true
      && !idList(next.allow?.private).includes(ownerUin)
    ) {
      throw invalidConfig('审批管理员 QQ 必须同时加入私聊白名单');
    }
  }
  const outbox = next.outbox || {};
  next.outbox = {
    ...outbox,
    // 0 = 关闭；上限 90 天，避免误填成“永久自动释放”。
    unknownAutoReleaseDays: Math.min(
      90,
      Math.max(0, Math.round(Number(outbox.unknownAutoReleaseDays) || 0))
    )
  };
  const incidentPilot = next.incidentPilot || {};
  next.incidentPilot = {
    ...incidentPilot,
    enabled: incidentPilot.enabled === true,
    graduated: incidentPilot.graduated === true,
    ownerUin: /^\d{5,15}$/.test(String(incidentPilot.ownerUin || '').trim())
      ? String(incidentPilot.ownerUin).trim()
      : '',
    notifyWarnings: incidentPilot.notifyWarnings !== false,
    duplicateWindowMinutes: Math.min(
      1440,
      Math.max(1, Math.round(Number(incidentPilot.duplicateWindowMinutes) || 10))
    ),
    unknownWritesBlockChat: incidentPilot.unknownWritesBlockChat === true,
    retentionDays: Math.min(
      3650,
      Math.max(1, Math.round(Number(incidentPilot.retentionDays) || 90))
    )
  };
  if (next.incidentPilot.enabled) {
    if (!next.incidentPilot.ownerUin) {
      throw invalidConfig('异常处理试点需要配置告警管理员 QQ');
    }
    if (
      next.allowAllWhenEmpty !== true
      && !idList(next.allow?.private).includes(next.incidentPilot.ownerUin)
    ) {
      throw invalidConfig('异常告警管理员 QQ 必须同时加入私聊白名单');
    }
  }
  const autoUpdate = next.autoUpdate || {};
  const updateRepository = String(
    autoUpdate.repository || DEFAULT_CONFIG.autoUpdate.repository
  ).trim();
  const isLocalRepo = updateRepository === 'local' || updateRepository.startsWith('local:');
  const updateBranch = String(
    autoUpdate.branch || DEFAULT_CONFIG.autoUpdate.branch
  ).trim();
  if (
    !(isLocalRepo && autoUpdate.enabled !== true)
    && !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(
      updateRepository
    )
  ) {
    throw invalidConfig('自动更新仓库必须是 GitHub HTTPS 地址');
  }
  if (
    !/^[A-Za-z0-9._/-]{1,100}$/.test(updateBranch)
    || updateBranch.startsWith('-')
    || updateBranch.includes('..')
    || updateBranch.endsWith('/')
  ) {
    throw invalidConfig('自动更新分支名称无效');
  }
  next.autoUpdate = {
    ...autoUpdate,
    enabled: autoUpdate.enabled === true,
    ownerUin: /^\d{5,15}$/.test(String(autoUpdate.ownerUin || '').trim())
      ? String(autoUpdate.ownerUin).trim()
      : '',
    repository: isLocalRepo
      ? updateRepository
      : (updateRepository.endsWith('.git') ? updateRepository : `${updateRepository}.git`),
    branch: updateBranch,
    intervalHours: Math.min(
      168,
      Math.max(1, Math.round(Number(autoUpdate.intervalHours) || 6))
    )
  };
  if (next.autoUpdate.enabled) {
    if (!next.autoUpdate.ownerUin) {
      throw invalidConfig('自动更新需要配置告警管理员 QQ');
    }
    if (
      next.allowAllWhenEmpty !== true
      && !idList(next.allow?.private).includes(next.autoUpdate.ownerUin)
    ) {
      throw invalidConfig('自动更新管理员 QQ 必须同时加入私聊白名单');
    }
  }
  const slangPilot = next.slangPilot || {};
  next.slangPilot = {
    ...slangPilot,
    enabled: slangPilot.enabled === true,
    graduated: slangPilot.graduated === true,
    ownerUin: /^\d{5,15}$/.test(String(slangPilot.ownerUin || '').trim())
      ? String(slangPilot.ownerUin).trim()
      : '',
    minOccurrences: Math.min(
      20,
      Math.max(2, Math.round(Number(slangPilot.minOccurrences) || 3))
    ),
    minSpeakers: Math.min(
      20,
      Math.max(1, Math.round(Number(slangPilot.minSpeakers) || 2))
    ),
    windowHours: Math.min(
      720,
      Math.max(1, Math.round(Number(slangPilot.windowHours) || 72))
    ),
    maxPending: Math.min(
      500,
      Math.max(1, Math.round(Number(slangPilot.maxPending) || 100))
    ),
    perChatDailyLimit: Math.min(
      50,
      Math.max(1, Math.round(Number(slangPilot.perChatDailyLimit) || 5))
    ),
    rejectCooldownDays: Math.min(
      365,
      Math.max(1, Math.round(Number(slangPilot.rejectCooldownDays) || 14))
    ),
    maxEvidence: Math.min(
      30,
      Math.max(3, Math.round(Number(slangPilot.maxEvidence) || 12))
    ),
    webResearch: slangPilot.webResearch !== false,
    maxSearchResults: Math.min(
      10,
      Math.max(1, Math.round(Number(slangPilot.maxSearchResults) || 5))
    ),
    maxFetchPages: Math.min(
      3,
      Math.max(0, Math.round(Number(slangPilot.maxFetchPages) || 0))
    ),
    maxResearchRounds: Math.min(
      3,
      Math.max(1, Math.round(Number(slangPilot.maxResearchRounds) || 2))
    )
  };
  if (next.slangPilot.enabled) {
    const ownerUin = next.slangPilot.ownerUin;
    if (!ownerUin) throw invalidConfig('黑话语料库试点需要配置审批管理员 QQ');
    if (
      next.allowAllWhenEmpty !== true
      && !idList(next.allow?.private).includes(ownerUin)
    ) {
      throw invalidConfig('黑话审批管理员 QQ 必须同时加入私聊白名单');
    }
  }
  if (!Number.isInteger(Number(next.server?.port)) || next.server.port < 1 || next.server.port > 65535) {
    throw invalidConfig('Invalid server port');
  }
  if (!['127.0.0.1', 'localhost', '::1'].includes(next.server.host) && !String(next.server.token || '').trim()) {
    throw invalidConfig('A console token is required for LAN access');
  }

  // ── 响应概率：以滑条位置为唯一真相 ──
  // 滑条上的数字就是概率（0~100）；前端只负责上报位置，档位与概率一律由这里派生，
  // 这样即使前端算错、或者有人直接调接口只传位置，配置也不会自相矛盾。
  // 老配置的迁移在 migrateConfig（读盘时）做；这里的 legacy 分支只兜住"没走读盘"的配置
  // （测试用 setRuntimeConfig 注入的那类）—— 正常配置到这里时已经带 sliderMode 标记了。
  const storeNow = next.store || {};
  const migrated = storeNow.sliderMode !== 'probability';
  const probability = migrated
    ? (storeNow.contextSliderPos !== undefined && storeNow.contextSliderPos !== null
        ? legacySliderToProbability(storeNow.contextSliderPos)
        : legacyTierToProbability(storeNow.contextTier, storeNow.randomPercent))
    : clampProbability(storeNow.contextSliderPos);
  const derived = sliderToTier(probability);
  const groupSliderPos = {};
  for (const [groupId, pos] of Object.entries(storeNow.groupSliderPos || {})) {
    groupSliderPos[groupId] = migrated ? legacySliderToProbability(pos) : clampProbability(pos);
  }
  next.store = {
    ...storeNow,
    sliderMode: 'probability',
    contextSliderPos: probability,
    contextTier: derived.tier,
    randomPercent: derived.randomPercent,
    groupSliderPos
  };

  return invalidateMovedVision(current, next);
}

// Always plan again against the live snapshot. Do not install a draft or
// expose it to time-control listeners until the single atomic rename succeeds.
export function updateConfig(patch, options = {}) {
  const current = options.protectedWrite ? peekInitializedConfig() : getConfig();
  if (!current) throw unavailable();
  const oldTimeControl = JSON.stringify(current.timeControl);
  const next = (options.plan || planLegacyConfigUpdate)(current, patch);
  writeConfigFile(next, options);
  clearTimeout(saveTimers.get('cfg'));
  saveTimers.delete('cfg');
  currentConfig = next;
  options.onInstalled?.(next);
  if (oldTimeControl !== JSON.stringify(next.timeControl)) {
    if (!options.protectedWrite) notifyTimeControlChange();
    else {
      for (const listener of timeControlListeners) {
        try { listener(); } catch { options.onTimeControlWarning?.(); }
      }
    }
  }
  return currentConfig;
}

/** 内存态改动（不落盘）——用于运行期覆盖（如自测注入 mock）。 */
export function setRuntimeConfig(cfg) {
  currentConfig = invalidateMovedVision(currentConfig, cfg);
  notifyTimeControlChange();
}

/** 放弃内存快照，重新读盘（冲突弹窗的“重新加载磁盘配置”）。 */
export function reloadConfig(check = null) {
  // A rejected hot reload cannot acknowledge an external file as our own.
  // Check the effective migrated values, including whole-section replacement.
  const previousText = lastDiskText;
  let candidate;
  try {
    candidate = loadConfig({ strict: Boolean(check) });
    if (check) {
      check(candidate, currentConfig);
      if (fs.readFileSync(CONFIG_FILE, 'utf8') !== lastDiskText) throw configConflict('配置已更改', null);
    }
  } catch (error) {
    lastDiskText = previousText;
    throw error;
  }
  currentConfig = invalidateMovedVision(currentConfig, candidate, { reload: true });
  installedDiskText = lastDiskText || null;
  lastConfigConflict = null;
  pendingExternalDiskText = null;
  notifyTimeControlChange();
  return currentConfig;
}

/**
 * 取某个会话实际生效的 store 档位配置。
 * unifiedTier 开启 → 全局 store 原样返回；
 * 关闭 → 群聊查 groupSliderPos（存的就是概率），换算出该群的 tier/randomPercent，
 * 其余字段（各档读取条数、关键词表）沿用全局值。私聊永远跟随全局档位。
 */
export function storeConfigForChat(chatKey) {
  const store = getConfig().store || {};
  if (store.unifiedTier !== false) return store;
  const [kind, id] = String(chatKey || '').split(':');
  if (kind !== 'group' || !id) return store;
  const pos = store.groupSliderPos?.[id];
  if (pos === undefined || pos === null) return store;
  // 老配置（还没保存过）里的分群位置是四段式的，先换算成概率
  const probability = store.sliderMode === 'probability'
    ? clampProbability(pos)
    : legacySliderToProbability(pos);
  const { tier, randomPercent } = sliderToTier(probability);
  return { ...store, contextTier: tier, randomPercent };
}

/** 获取某个会话实际生效的对话引擎配置。私聊始终使用全局模式。 */
export function conversationConfigForChat(chatKey, cfg = getConfig()) {
  const conversation = cfg.conversation || {};
  if (conversation.unifiedMode !== false) return conversation;
  const [kind, id] = String(chatKey || '').split(':');
  if (kind !== 'group' || !id) return conversation;
  const mode = conversation.groupModes?.[id];
  return ['legacy', 'threaded', 'lifecycle'].includes(mode)
    ? { ...conversation, mode }
    : conversation;
}

/** 防抖保存：高频小改动合并写盘。 */
export function scheduleConfigSave(mayWrite = () => true) {
  clearTimeout(saveTimers.get('cfg'));
  saveTimers.set('cfg', setTimeout(() => {
    try {
      // 与 updateConfig 共用同一落盘路径：外部修改检测、冲突备份、原子写、0600 都只维护一处。
      if (mayWrite()) writeConfigFile(getConfig());
    } catch (error) {
      console.error('[config] 保存失败:', error);
    }
  }, 400));
}
