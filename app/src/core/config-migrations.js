import { ASR_DERIVED_KEYS, IMAGEGEN_DERIVED_KEYS } from './config-credentials.js';
import { DEFAULT_CONFIG } from './config-defaults.js';
import { isPlainObject } from './config-merge.js';
import { sanitizeBlacklistKeywordRulesWithReport } from './keyword-rules.js';
import { normalizeMagpieConfig } from './magpie-provider.js';
import { normalizeModelReplacement } from './model-replacement-config.js';
import { PLATFORM_GATE_KEYS, privateFileMaxKiB } from './platform-gates.js';
import { legacySliderToProbability, legacyTierToProbability, sliderToTier } from './tier-slider.js';
import { normalizeTokenSaverMode } from './token-saver.js';

/** 外观 v2 的「主题配色」id → v3 的强调色 id（只用于迁移，别的地方不要用这张表）。 */
const LEGACY_PRESET_TO_ACCENT = { snow: 'indigo', mint: 'emerald', amber: 'amber', violet: 'violet', rose: 'rose' };

/**
 * 插件官方索引搬过家：原来在宿主仓库（qq-agent-plus）里，现在住在独立仓库 qq-agent-plugins。
 * 老实例的 config.json 里存着**旧地址**，而旧地址现在只剩一张"指路牌"（索引是空的）——
 * 界面会显示「索引里暂时没有条目」，用户完全看不出是被搬走了。
 *
 * 所以这里做一次**精确**迁移：只有当值**正好等于我们出厂的那个旧默认值**时才改写；
 * 用户自己填过的地址（哪怕是别的 fork）一律不碰 —— 迁移改的是"我们的旧默认值"，不是"用户的设置"。
 */
const LEGACY_PLUGIN_INDEX_URL = 'https://raw.githubusercontent.com/sakurawwwxh/qq-agent-plus/main/plugins/index.json';

/**
 * 上面那条迁移的**唯一实现**（导出出来给用例直测：config 是进程内缓存的，
 * "换个文件再读一次"测不了，所以这条得能单独调）。
 * 只改"正好等于出厂旧默认值"的那种，其它一律原样返回。
 */
export function migratePluginIndexUrl(plugins) {
  if (!plugins || typeof plugins !== 'object') return plugins;
  if (plugins.indexUrl !== LEGACY_PLUGIN_INDEX_URL) return plugins;
  return { ...plugins, indexUrl: DEFAULT_CONFIG.plugins.indexUrl };
}

/**
 * 秘塔搜索的地址搬家（issue #38）：出厂默认曾经写成 `/api/open/v1/search`（404），
 * 而默认值**会被写进 config.json** —— 只改默认值救不了已经装过的实例，得在读盘时把那一条搬过来。
 * 只搬"正好等于旧出厂值"的，用户自己填的代理/镜像地址一律不动。
 */
const LEGACY_METASO_BASE_URL = 'https://metaso.cn/api/open/v1/search';
export function migrateMetasoBaseUrl(webSearch) {
  if (!webSearch || typeof webSearch !== 'object') return webSearch;
  const metaso = webSearch.metaso;
  if (!metaso || typeof metaso !== 'object' || metaso.baseUrl !== LEGACY_METASO_BASE_URL) return webSearch;
  return { ...webSearch, metaso: { ...metaso, baseUrl: DEFAULT_CONFIG.webSearch.metaso.baseUrl } };
}

const PERSONA_CHAT_KEY_RE = /^(?:group|private):\d+$/;
const PERSONA_OVERRIDE_TEXT_CAP = 20000;
const PERSONA_OVERRIDE_RULE_CAP = 4000;
const PERSONA_OVERRIDE_NAME_CAP = 40;
const PERSONA_OVERRIDE_CARD_CAP = 64;

/**
 * 按群人设的 fail-closed 归一化：只认规范 chatKey 与白名单字段。
 * 不在这里填卡正文 —— 内置卡正文以 roles/*.md 为唯一来源，运行时按 templateId 解析
 *（见 personas.resolvePersona）；自定义卡由控制台把正文写进 roleText。
 */
export function normalizePersonaPerChat(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  // 字符串字段只认字符串：手改成对象/数组时 String() 会写出 "[object Object]" 进提示词，
  // 与"坏值直接丢"的 fail-closed 约定相反（2026-10-19 发版前审查）。
  const text = (value, cap) => (typeof value === 'string' ? value.trim().slice(0, cap) : '');
  for (const [key, value] of Object.entries(raw)) {
    if (!PERSONA_CHAT_KEY_RE.test(key) || !isPlainObject(value)) continue;
    const entry = {};
    const card = text(value.templateId, PERSONA_OVERRIDE_CARD_CAP);
    if (card) entry.templateId = card;
    const roleText = text(value.roleText, PERSONA_OVERRIDE_TEXT_CAP);
    if (roleText) entry.roleText = roleText;
    const botName = text(value.botName, PERSONA_OVERRIDE_NAME_CAP);
    if (botName) entry.botName = botName;
    const selfNickname = text(value.selfNickname, PERSONA_OVERRIDE_NAME_CAP);
    if (selfNickname) entry.selfNickname = selfNickname;
    if (['legacy', 'grounded', 'card'].includes(value.behaviorProfile)) entry.behaviorProfile = value.behaviorProfile;
    if (['low', 'medium', 'high'].includes(value.participation)) entry.participation = value.participation;
    const customRules = text(value.customRules, PERSONA_OVERRIDE_RULE_CAP);
    if (customRules) entry.customRules = customRules;
    // 内部字段：这张覆盖最后一次改变的时间（控制台保存时写，用于"刚换过人设"的提醒）
    // 只接受过去的时间（客户端/手改塞一个未来值会让"刚换过人设"的提醒永远挂着）
    const changedAt = Number(value.changedAt);
    if (Number.isFinite(changedAt) && changedAt > 0) entry.changedAt = Math.min(Math.floor(changedAt), Date.now());
    if (Object.keys(entry).length) out[key] = entry;
  }
  return out;
}

// 丢弃黑名单规则只告警一次（同一份丢弃清单不重复刷屏）：加载与每次保存都会走 migrateConfig。
let lastBlacklistWarn = '';

function warnDroppedBlacklistRules(dropped, shapeInvalid) {
  if (!dropped.length && !shapeInvalid) return;
  const signature = JSON.stringify(dropped) + (shapeInvalid ? '|shape' : '');
  if (signature === lastBlacklistWarn) return;
  lastBlacklistWarn = signature;
  const detail = dropped.slice(0, 3).map((item) => `「${item.rule}」${item.reason}`).join('；');
  console.warn(`[config] 黑名单规则有 ${dropped.length} 条被忽略`
    + (shapeInvalid ? '（blacklistKeywords 必须是数组）' : '')
    + (detail ? `：${detail}` : ''));
}
function migrateConfig(parsed, { quiet = false } = {}) {
  // 顶层必须是对象：手改坏的 config.json 可能是 null / 5 / "x" / true（都是合法 JSON）。
  // 放它过去，下面 out.persona = … 那一步就会抛（Cannot create property 'persona' on number '5'），
  // 被 loadConfig 的 catch 吞掉后静默退回默认值、还会被持久化 —— 用户配置整份没了。
  if (!isPlainObject(parsed)) parsed = {};
  const out = structuredClone(parsed);
  out.modelReplacement = normalizeModelReplacement(out.modelReplacement);
  out.magpie = normalizeMagpieConfig(out.magpie);
  // 名单/数组段统一归一化：手改或 API 传成字符串/对象时，入站路径的 .map、
  // 模型请求的 .find、设置页的 .join 会直接抛，机器人静默不回复。
  // 这里按"空名单/空数组"恢复，而不是把类型错误带进运行期。
  const listOf = (value) => (Array.isArray(value) ? value : []);
  if (!isPlainObject(out.allow)) out.allow = {};
  out.allow.groups = listOf(out.allow.groups);
  out.allow.private = listOf(out.allow.private);
  if (!isPlainObject(out.deny)) out.deny = {};
  out.deny.groups = listOf(out.deny.groups);
  out.deny.private = listOf(out.deny.private);
  if (!isPlainObject(out.blocklist)) out.blocklist = {};
  for (const key of Object.keys(out.blocklist)) {
    out.blocklist[key] = listOf(out.blocklist[key]);
  }
  out.providers = listOf(out.providers);
  out.customPersonas = listOf(out.customPersonas);
  // 技能包：名单数组、按群覆盖键必须是规范 chatKey，值只收字符串 id。
  if (!isPlainObject(out.skills)) out.skills = {};
  out.skills.enabled = out.skills.enabled === true;
  out.skills.enabledIds = listOf(out.skills.enabledIds)
    .map((id) => String(id || '').trim())
    .filter((id) => /^[a-z0-9][a-z0-9-]{1,63}$/.test(id));
  const skillPerChat = {};
  if (isPlainObject(out.skills.perChat)) {
    for (const [key, ids] of Object.entries(out.skills.perChat)) {
      if (!/^(group|private):\d+$/.test(key) || !Array.isArray(ids)) continue;
      skillPerChat[key] = ids
        .map((id) => String(id || '').trim())
        .filter((id) => /^[a-z0-9][a-z0-9-]{1,63}$/.test(id));
    }
  }
  out.skills.perChat = skillPerChat;
  if (typeof out.skills.indexUrl === 'string') {
    const url = out.skills.indexUrl.trim();
    // 2026-10：官方索引从主仓库迁到 qq-agent-skills；只迁移出厂旧地址，
    // 用户自己填的第三方索引保持原样。
    const legacy = 'https://raw.githubusercontent.com/sakurawwwxh/qq-agent-plus/main/skills/market.json';
    out.skills.indexUrl = url === legacy
      ? DEFAULT_CONFIG.skills.indexUrl
      : (/^https?:\/\//i.test(url) ? url.slice(0, 500) : '');
  }
  out.skills.allowPrivateIndex = out.skills.allowPrivateIndex === true;
  // 记忆容量/保留期：夹在可解释范围内；手写条目不受影响。
  if (isPlainObject(out.memory)) {
    const max = Math.round(Number(out.memory.maxImpressionsPerPerson));
    if (Number.isFinite(max)) out.memory.maxImpressionsPerPerson = Math.max(5, Math.min(200, max));
    const days = Math.round(Number(out.memory.impressionRetentionDays));
    if (Number.isFinite(days)) out.memory.impressionRetentionDays = Math.max(0, Math.min(3650, days));
  }
  // store 段缺失或形状坏掉时整段丢掉，交给默认值合并：补一个空对象会让后面的概率迁移
  // 以为"用户明确写了 0%"，把默认的全响应改成不响应。
  if (out.store !== undefined && !isPlainObject(out.store)) delete out.store;
  if (isPlainObject(out.store)) {
    out.store.keywords = listOf(out.store.keywords);
    // 手改的 config.json 也要过同一套安全校验：非法/不安全的正则在这里丢弃（fail-closed），
    // 不能只靠控制台保存路径 —— 这个项目明确支持直接编辑配置文件。
    // 丢弃时必须告警：否则用户只会看到规则"消失"，下一次保存还会把清洗结果写回磁盘。
    const rawBlacklist = out.store.blacklistKeywords;
    const cleaned = sanitizeBlacklistKeywordRulesWithReport(listOf(rawBlacklist));
    out.store.blacklistKeywords = cleaned.rules;
    if (!quiet) warnDroppedBlacklistRules(cleaned.dropped, rawBlacklist !== undefined && !Array.isArray(rawBlacklist));
  }
  // 人设段必须是对象：手改坏的 config.json 里可能是 "persona": "小鲸鱼" 这类标量或数组，
  // 放它过去会在保存时炸（Cannot create property 'behaviorProfile' on string），
  // 而控制台保存与 scripts/configure-linux.mjs 都要走这条路径 —— 恢复成默认人设对象。
  // 恢复时把 templateId 清空（未绑定）：坏字段不该被"治好"成绑定默认卡，那会在下一次
  // 保存时把正文换成默认卡的正文，比报错更难发现。roleText 是空串（故意"不挂卡"）不受影响。
  if (!isPlainObject(out.persona)) {
    out.persona = { ...structuredClone(DEFAULT_CONFIG.persona), templateId: '' };
  }
  // ── 人设模板绑定：老配置没有 persona.templateId ──
  // 必须在这里显式补空串（deepMerge 之前）：默认值里带的是 "xiaojingyu"，
  // 让默认值补上的话，老实例（例如选的是猫娘）载入后会被当成绑定了默认卡、正文被换掉。
  // 空串 = 未绑定（正文按自定义处理，不改动）；在控制台重选一次卡就会自动绑上。
  // null 也要补：deepMerge 把 null 当"没给"、会退回默认卡，随后默认卡正文会盖掉自定义正文。
  if (out.persona.templateId === undefined || out.persona.templateId === null) out.persona.templateId = '';
  // ── 按群人设（personaPerChat）──
  // 键必须是规范 chatKey（group:<数字> / private:<数字>），值只收白名单字段。
  // 手改坏、键写错、字段超长的条目一律丢掉 —— 宁可少一条覆盖，也不让坏配置进提示词。
  out.personaPerChat = normalizePersonaPerChat(out.personaPerChat);
  // 消息类型段必须是对象；四个开关统一收敛成布尔（缺键 = 开，保持既有行为）。
  // 手改成 "messageTypes": null 时不能让整段丢掉 —— 那等于把四项一起打开，静默改变行为。
  if (!isPlainObject(out.messageTypes)) {
    out.messageTypes = { ...DEFAULT_CONFIG.messageTypes };
  } else {
    out.messageTypes = {
      expandForward: out.messageTypes.expandForward !== false,
      videoFrames: out.messageTypes.videoFrames !== false,
      images: out.messageTypes.images !== false,
      stickers: out.messageTypes.stickers !== false,
      // 单个慢请求可以比总预算长，但不能让一个附件把整条入站链拖几十秒；
      // 200ms 下限供弱网测试/极端调优，15000ms 上限防止误配成"永不超时"。
      enrichTimeoutMs: Math.min(15000, Math.max(200,
        Number(out.messageTypes.enrichTimeoutMs) || 5000))
    };
  }
  // ── 平台能力（2026-10-07 键拆细：读/写分离）──
  // 老配置里 avatarWrites 一个键同时管"换头像"和"改昵称/个性说明"。拆细后按老键回填：
  // 显式开过 avatarWrites=true 的实例，昵称也保持开着 —— 否则用户"开过换头像/改资料"的
  // 意图会被拆细静默收掉一半（保存一次控制台即固化）。
  if (isPlainObject(out.platform)) {
    out.platform.privateFileMaxKiB = privateFileMaxKiB(out.platform);
    if (out.platform.nicknameWrites === undefined && out.platform.avatarWrites === true) {
      out.platform.nicknameWrites = true;
    }
    // 拆细后新增的"写侧兄弟键"：老配置里那个伞键**被显式关掉**时，兄弟键也要跟着关 ——
    // 否则 deepMerge 会替老配置补上默认 true，等于"升级即悄悄扩权"（用户当初关掉
    // reactions/profileWrites/groupTools/groupFiles/albumRead 的意图被撕掉一半）。
    // 只在兄弟键**没存过**时回填：控制台保存过一次的 15 键配置永远不被改写
    // （2026-10-07 独立审计 P1）。
    for (const [oldKey, newKey] of [
      ['reactions', 'reactionsWrite'],
      ['profileWrites', 'remarkWrites'],
      ['groupTools', 'groupWrites'],
      ['groupFiles', 'groupFileSend'],
      ['albumRead', 'albumWrites']
    ]) {
      if (out.platform[newKey] === undefined && out.platform[oldKey] === false) out.platform[newKey] = false;
    }
    // perGroup / quotas 的坏形状先归一化：手改坏一个字符不许把整份配置带崩
    // （这两段是 2026-10-07 新增的嵌套结构，别的字段都没有这一层）。
    if (out.platform.perGroup !== undefined && !isPlainObject(out.platform.perGroup)) out.platform.perGroup = {};
    if (isPlainObject(out.platform.perGroup)) {
      for (const [gid, node] of Object.entries(out.platform.perGroup)) {
        if (!isPlainObject(node)) { delete out.platform.perGroup[gid]; continue; }
        // 只留"合法门控键 + 显式布尔值"：字符串 'true'、未知键（如把 readReceipts 写进按群）
        // 都在这里清掉，查找侧也就不必再兜第二遍。
        for (const [key, value] of Object.entries(node)) {
          if (typeof value !== 'boolean' || !PLATFORM_GATE_KEYS.includes(key)) delete node[key];
        }
      }
    }
    if (out.platform.quotas !== undefined && !isPlainObject(out.platform.quotas)) out.platform.quotas = {};
    // 配额键改名：avatarsPerDay → avatarsPerWeek（2026-10-07：换头像的窗口从"每天"改成"每周" ——
    // "每天最多 1 次"一周仍能换 7 次，不符合"按真人标准"）。老键的值搬过去再把老键删掉：
    // 留着它，控制台"留空 = 用默认"那条兜底会读到它，等于改不动这项。
    if (isPlainObject(out.platform.quotas)) {
      const carried = Number(out.platform.quotas.avatarsPerDay);
      if (out.platform.quotas.avatarsPerWeek === undefined && Number.isFinite(carried) && carried > 0) {
        out.platform.quotas.avatarsPerWeek = Math.max(1, Math.min(200, Math.floor(carried)));
      }
      delete out.platform.quotas.avatarsPerDay;
    }
  }
  // ── 省 Token 模式：老配置没有这个键 ──
  // 缺键/坏值一律按 off 处理（默认关闭，行为与升级前完全一致）；坏值不许把整份配置带崩。
  if (!isPlainObject(out.tokenSaver)) out.tokenSaver = { mode: 'off' };
  else out.tokenSaver.mode = normalizeTokenSaverMode(out.tokenSaver.mode);
  // identityPilot 及子段同样可能是手改坏的标量（true / "off" / 5）：直接写 .mode 一样会抛，
  // 落进同一个"静默退回默认值"的坑，所以先归一化成对象再谈迁移。
  if (out.identityPilot !== undefined && !isPlainObject(out.identityPilot)) out.identityPilot = {};
  if (out.identityPilot && out.identityPilot.friendProposal !== undefined && !isPlainObject(out.identityPilot.friendProposal)) {
    out.identityPilot.friendProposal = {};
  }
  if (
    out.identityPilot?.friendProposal
    && out.identityPilot.friendProposal.mode == null
  ) {
    // The experiment has moved to controller-owned message triggers. Existing
    // pilot configs without a mode follow the new path; "prompt" remains an
    // explicit rollback mode in the friend management page.
    out.identityPilot.friendProposal.mode = 'triggered';
  }
  // ── 响应滑条：一次性把"四段式滑条"迁移成"滑条值就是概率" ──
  // ⚠️ 必须在这里做（deepMerge(DEFAULT_CONFIG, ...) **之前**）：默认值里已经带了
  //    sliderMode: 'probability'，合并之后就没法区分"老文件没有这个键"和"已经是新语义"了
  //    —— 放在 updateConfig 里判断会让迁移永远不执行（审查发现的坑）。
  // 老口径：位置 ≤20（1/2 档）不掷骰子 → 0%；20~90 线性；≥90（4 档全响应）→ 100%。
  if (out.store && typeof out.store === 'object' && out.store.sliderMode !== 'probability') {
    const store = out.store;
    const hasPos = store.contextSliderPos !== undefined && store.contextSliderPos !== null;
    const probability = hasPos
      ? legacySliderToProbability(store.contextSliderPos)
      : legacyTierToProbability(store.contextTier, store.randomPercent);
    const derived = sliderToTier(probability);
    const groupSliderPos = {};
    for (const [groupId, pos] of Object.entries(store.groupSliderPos || {})) {
      groupSliderPos[groupId] = legacySliderToProbability(pos);
    }
    out.store = {
      ...store,
      sliderMode: 'probability',
      contextSliderPos: probability,
      contextTier: derived.tier,
      randomPercent: derived.randomPercent,
      groupSliderPos,
      // 分层上下文：手改坏值不能让整段丢回 undefined。关闭时保留旧口径。
      contextLayering: {
        enabled: store.contextLayering?.enabled !== false,
        maxHistoryMessages: Math.min(200, Math.max(1,
          Number(store.contextLayering?.maxHistoryMessages) || 24)),
        maxHistoryChars: Math.min(100000, Math.max(1000,
          Number(store.contextLayering?.maxHistoryChars) || 8000))
      }
    };
  }
  if (out.wakeDelayMinMs == null && out.wakeDelayMaxMs == null && out.wakeDelayMs != null) {
    const legacy = Math.max(0, Number(out.wakeDelayMs) || 0);
    if (legacy === 10000) {
      out.wakeDelayMinMs = 8000;
      out.wakeDelayMaxMs = 12000;
    } else {
      out.wakeDelayMinMs = legacy;
      out.wakeDelayMaxMs = legacy;
    }
  }
  if (!out.onebot && out.snowluma) {
    out.onebot = {
      wsUrl: out.snowluma.wsUrl,
      httpUrl: out.snowluma.httpUrl,
      accessToken: out.snowluma.accessToken,
      httpAccessToken: out.snowluma.httpAccessToken
    };
  }
  if (!out.providerKeys && out.dshProviderKeys) out.providerKeys = out.dshProviderKeys;
  delete out.snowluma;
  delete out.dshProviderKeys;
  delete out.providersSourceYaml;
  delete out.providersImported;
  delete out.telemetry;
  // 插件索引搬家（2026-10-16）：只改"等于出厂旧默认值"的那种，用户自填的地址不动（见上面的注释）
  if (out.plugins) out.plugins = migratePluginIndexUrl(out.plugins);
  // 秘塔搜索地址搬家（2026-10-17 issue #38）：旧出厂值是 /api/open/v1/search（404）
  if (out.webSearch) out.webSearch = migrateMetasoBaseUrl(out.webSearch);
  if (out.server) {
    delete out.server.autoStart;
    delete out.server.closeToTray;
  }
  if (out.ui?.theme === '?') out.ui.theme = 'dark';
  // 外观 v2 → v3（2026-10-08）：v2 只有"主题配色"（ui.preset）一个抽象，v3 把它拆成
  // "表面色板"（scheme）与"强调色"（accentPreset）两条轴 —— 老值按同一份色相搬到 accentPreset，
  // 然后把 preset 删掉。留着它就会出现两个真源：界面读 accentPreset，存档里还躺着一个 preset，
  // 而保存路径（ui/core/appearance.js 的 appearancePatch）根本不写 preset，它只会变成一具干尸。
  if (out.ui && typeof out.ui === 'object') {
    if (out.ui.accentPreset == null && LEGACY_PRESET_TO_ACCENT[out.ui.preset]) {
      out.ui.accentPreset = LEGACY_PRESET_TO_ACCENT[out.ui.preset];
    }
    delete out.ui.preset;
    // v2 的 avatarsPerDay 式"越界历史值"不用在这里修：resolveAppearance 已经是那条唯一入口，
    // 它会夹紧；这里只处理"字段改名/消失"，不做取值规整。
  }
  // ── 派生位 has* 的剥离要覆盖**每一段** ──
  // sanitizeConfigSecrets 会给任何密钥类字段生成 hasXxx；GET /api/config 把它们一起下发，
  // "整份配置展开回传"的客户端就会把它们送回来。不剥的话保存一次就落进 config.json，
  // 往后每份配置都带着上个版本算出来的结论。原先只覆盖了 webSearch/tts/asr/imageGen，
  // 漏了 api 与 providers[]（2026-10-04 复审 P3 实测：api.hasApiKey / api.hasKey /
  // providers[].hasKey 全部落盘）。官方界面逐字段构造 patch，不会回传这些位，
  // 但剥离规则按"所有段"统一，不留例外。
  for (const sec of ['api', 'conversation', 'server', 'onebot', 'tts', 'asr', 'imageGen', 'webSearch', 'identityPilot', 'sticker']) {
    if (isPlainObject(out[sec])) {
      for (const key of Object.keys(out[sec])) if (/^has[A-Z]/.test(key)) delete out[sec][key];
    }
  }
  // api.fallback 是嵌套对象，上面的逐段循环只剥到 api 顶层：
  // 手写客户端把 GET 视图展开回传时，fallback.hasApiKey / keyHost（视图别名）会跟着落盘。
  // apiKeyHost 是真配置（归属钉），必须保留；只剥派生位和视图别名。
  if (isPlainObject(out.api?.fallback)) {
    for (const key of Object.keys(out.api.fallback)) {
      if (/^has[A-Z]/.test(key) || key === 'keyHost') delete out.api.fallback[key];
    }
  }
  if (Array.isArray(out.providers)) {
    for (const item of out.providers) {
      if (isPlainObject(item)) for (const key of Object.keys(item)) if (/^has[A-Z]/.test(key)) delete item[key];
    }
  }
  // ── 带凭据映射的三个段：手改坏成标量/数组时归一化成对象，段内的 keys 同理 ──
  // （`{ ...'sk-x' }` 会把字符串展开成字符索引的垃圾映射；与 persona/identityPilot 同款兜底。
  //   2026-10-02 全量审查：非对象形态的 keys 还会绕过控制台下发的"整包清空"——那条单独在
  //   secret-keys.js 修，这里保证落盘/合并路径拿到的一定是对象。）
  for (const sec of ['asr', 'tts', 'imageGen']) {
    if (out[sec] !== undefined && !isPlainObject(out[sec])) out[sec] = {};
    if (isPlainObject(out[sec]) && out[sec].keys !== undefined && !isPlainObject(out[sec].keys)) out[sec].keys = {};
  }
  // webSearch 同理：sanitize 生成的 hasApiKey 属于派生位，回传展开后会跟着落进 config.json
  // （界面每次展开 { ...c.webSearch } 都会带上；2026-10-03 全量审查）
  if (isPlainObject(out.webSearch)) {
    for (const [key, value] of Object.entries(out.webSearch)) {
      if (/^has[A-Z]/.test(key)) delete out.webSearch[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isPlainObject(item)) for (const sub of Object.keys(item)) if (/^has[A-Z]/.test(sub)) delete item[sub];
        }
      } else if (isPlainObject(value)) {
        for (const sub of Object.keys(value)) if (/^has[A-Z]/.test(sub)) delete value[sub];
      }
    }
  }
  // ── 语音合成（tts）──
  if (isPlainObject(out.tts)) {
    // 派生位不落盘：hasApiKey 是 sanitize 生成的、keyServices/currentService 是 GET 下发的，
    // 而 sanitize 生成的 hasApiKeyService 等一律用 has[A-Z] 通配兜住（与下面 asr/imageGen 两段同口径；
    // 原来 tts 这一段整个缺，别处写入会把它们持久化）
    for (const key of Object.keys(out.tts)) if (/^has[A-Z]/.test(key)) delete out.tts[key];
    for (const key of ['keyServices', 'currentService']) delete out.tts[key];
    if (out.tts.keys !== undefined && !isPlainObject(out.tts.keys)) out.tts.keys = {};
  }
  // ── 语音转写（asr）──
  if (isPlainObject(out.asr)) {
    // 剔掉运行时结论（见 ASR_DERIVED_KEYS 的说明），连 sanitizeConfig 生成的 hasXxx 一起。
    // ⚠️ 这里**不**补凭据归属：合并路径上补会把"归属未知的老凭据"洗成当前服务名下的，
    // 恰好是"把 A 家的 Key 当成 B 家的"那条路。归属只在读盘（loadConfig）或用户重填时记。
    for (const key of ASR_DERIVED_KEYS) delete out.asr[key];
    for (const key of Object.keys(out.asr)) if (/^has[A-Z]/.test(key)) delete out.asr[key];
  }
  // ── 图片生成（imageGen）──
  if (isPlainObject(out.imageGen)) {
    // 同一条道理：GET /api/config 下发的 hasApiKey/available 是"给界面看的派生结论"，
    // 前端会把整份配置展开成 patch 回传 —— 不在这里剔掉，保存一次就落进 config.json，
    // 往后每份配置都带着上个版本算出来的结论（2026-09-30 审查，真实往返复现）。
    for (const key of Object.keys(out.imageGen)) {
      if (/^has[A-Z]/.test(key) || IMAGEGEN_DERIVED_KEYS.includes(key)) delete out.imageGen[key];
    }
    // ⚠️ 这里**不**补归属钉（与上面 asr 同一条纪律，2026-10-04 复审 P2）：合并路径上补会把
    // "归属未知的老凭据"绑到**这次 patch 之后**的地址上。路由层刻意不认领那把（resolved.owned
    // 为 false 就只填值、不写钉），转到这里却被无条件认领 —— 用户把地址换成别家、没填新 Key
    // 保存一次，旧 Key 就被静默绑到新主机，此后 resolveImageGenAuth 会把它发给新主机。
    // 读盘那次该补的照旧补（见 loadConfig 里的 pinUnboundImageGenKey），那时地址没被这次改动带偏。
  }
  // 槽位条目被手改成标量（"keys":{"tencent":"SCALAR"}）时，各处 `{...entry}` 会摊成
  // {0:'S',1:'C',…} 的字符索引垃圾。这里直接把非对象条目归一成 {}，读写两侧都干净
  //（migrateConfig 是所有写入路径的必经口，读盘也走它；2026-10-04 复审 P2）。
  if (isPlainObject(out.asr?.keys)) {
    for (const [slot, entry] of Object.entries(out.asr.keys)) {
      if (!isPlainObject(entry)) out.asr.keys[slot] = {};
    }
  }
  return out;
}

export {
  migrateConfig
};
