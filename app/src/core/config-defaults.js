import { LIVING_MEMORY_DEFAULTS } from '../living-memory/config.js';
import { PERSONAS } from '../personas.js';
import { MAGPIE_DEFAULTS } from './magpie-provider.js';
import { normalizeModelReplacement } from './model-replacement-config.js';
import { PRIVATE_FILE_DEFAULT_MAX_KIB } from './platform-gates.js';
import { DEFAULT_TIME_CONTROL } from './time-control.js';

export const DEFAULT_CONFIG = {
  modelReplacement: normalizeModelReplacement({}),
  // OpenAI 兼容 API（必填才能跑）
  api: {
    // 每日花费上限（改进方案 #8，默认关闭＝升级不改变任何行为）。按**估算价**累计当日用量，
    // 不产生任何实际扣费动作；金额由运营者按自己的渠道价格填（方案 D5）。
    budget: {
      enabled: false,
      dailyYuan: 20,
      onExceed: 'degrade',   // degrade=只回应 @；block=不运行
      notify: true
    },
    // 出厂留空：这是作者本机的网关地址，对其他人毫无意义，
    // 留空能让「就绪度体检」正确提示"还没填 Base URL"。
    baseUrl: '',                             // 例如 https://api.deepseek.com/v1 或自建网关
    apiKey: '',
    model: '',                              // UI 里选择/填写
    provider: '',                           // 当前模型所属提供商（多提供商目录的选中项）
    // 兜底模型：主模型鉴权失败/额度耗尽/可重试错误用尽/两轮被审核拦截时再试一次。
    // 跨服务商必须单独配 apiKey；同主机可留空沿用主渠道 Key。
    // apiKeyHost 是"这把 Key 存给哪家地址"的归属钉：换了主机就不再用它，绝不把 A 家的 Key 发给 B 家。
    fallback: { enabled: false, baseUrl: '', apiKey: '', apiKeyHost: '', model: '' },
    vision: true,                           // 模型是否支持图片输入（关掉则移除看图工具）
    // 思考控制（语义层，见 src/core/provider-presets.js 的渠道形状翻译）：
    //   'on'（默认，不干预）/ 'off'（尽力关闭；渠道关不掉时按最低档近似并提示）
    //   / 'low' / 'medium' / 'high' / 'max'（档位，仅该渠道已核实的档位会发出去）
    //   / 按用途对象 { chat: 'off', default: 'on' }
    // 表外渠道：只有明确 off 时才发历史默认形状 thinking:{type:'disabled'}（不认的网关不会 400）。
    thinking: 'on',
    // 每个供应商的独立思考设置，键为主机名（如 "api.commandcode.ai"）：换供应商不串设置；
    // 没有条目的供应商退回上面的全局 thinking（老配置照常工作）。
    thinkingByService: {},
    // 自定义渠道的档位映射：语义档位 → 请求字段，例：
    //   { "low": {"reasoning_effort": "low"}, "high": {"reasoning_effort": "high"} }
    // 表外/自定义渠道优先用它；内置预设渠道仍走内置形状（不覆盖）。
    thinkingParams: {},
    // 额外请求参数（高级逃生口）：填了就以最高优先级合并进每次请求。
    // 例：某些网关要 {"reasoning":{"enabled":false}} 才能关思考；表外渠道的怪癖参数都填这里。
    extraBody: {},
    temperature: 0.8,
    maxRounds: 12,                          // 单次运行的最多工具轮数
    timeoutMs: 60000,
    runTimeoutMs: 180000,
    maxRunTokens: 160000,                   // 同一 Agent 运行内所有模型调用的累计 Token 上限
    contextWindowTokens: 1000000,           // 当前模型上下文窗口，供批处理裁剪与预算预判
    // 成本核算（仅本地估算展示，不参与任何请求）
    priceInputPerM: 0,      // 输入单价（元 / 百万 token）—— 兜底默认值
    priceOutputPerM: 0,     // 输出单价
    priceCachedPerM: 0,     // 输入且命中缓存的单价；留 0 时按 priceInputPerM 计
    useOfficialPrice: true, // true = 优先用内置官方价格表（按模型 id 匹配）
    // 成本口径（设置页只需用户选一次，不用逐模型配）：
    //   official     默认：按内置/远程价格表估算（"不是你的账单"）
    //   multiplier   渠道价 = 官方价 × costMultiplier（中转站常见：只知道一个折扣）
    //   subscription 按月付：所有模型按固定月费（订阅套餐 / 本地自建）
    costMode: 'official',
    costMultiplier: 1,
    costMonthlyFee: 0,
    // 没有价格的模型按"当前模型"的价估算（默认开）：避免"未定价"变成用户的作业。
    // 数字仍是估算口径，用量页会说明有多少次是按它估的。
    fallbackToCurrentModel: true,
    // 用量页那张"成本想更准？三选一"的引导卡是否已经处理过（选过或点过"以后再说"）
    costGuideDismissed: false,
    // 远程价格表 URL：留空 = 用项目自己的价格表（jsDelivr → raw.githubusercontent 兜底）；
    // 填 'none' = 完全关闭（只用内置表）；填 URL = 用你自己的表（同 prices.json 结构）。
    // 启动时拉取一次，之后每 24 小时自动刷新（失败过 3 小时重试）；
    // 拉取全程异步、失败不清表 —— 对正常使用零影响。
    // 远程条目按模型 id 覆盖内置表，内置表其余条目仍是兜底。
    priceRemoteUrl: '',
    // 按模型单独设定的价格：{ [模型 id]: { in, out, cached } }
    // 键可以是模型 id，也可以是「渠道：模型 id」（全角冒号）—— 后者只对该渠道生效。
    // 用户填的价优先于官方价格表；改动只存在这里，不回写内置价格表。
    modelPrices: {},
    // 每渠道一份价目表（自动拉取）：[{ vendor: '渠道名', url: 'https://.../pricing.json' }]
    // 拉到的价只在该渠道的调用上生效，优先级在"手填的渠道价"之后、官方表之前。
    // 见 src/pricing/channel-prices.js；探测渠道倍率用控制台的「从渠道自动拉价」。
    channelPriceFeeds: []
  },
  // 多提供商模型目录（设置页手动维护）
  providers: [],
  providerKeys: {},      // providerId -> 真实 API Key（providers[] 里不存明文 Key）
  // 联网搜索（默认 Bing 网页解析，无需 key；可选 DeepSeek/智谱/博查/百度/秘塔/360）
  webSearch: {
    enabled: true,
    searchUrl: 'https://cn.bing.com/search',
    maxResults: 6,
    // 可选：'bing' | 'deepseek' | 'zhipu' | 'bocha' | 'baidu' | 'metaso' | 'doubao' | 'tavily' | 'so360' | 'sogou' | 'bilibili' | 'aggregate'
    provider: 'bing',
    deepseek: {
      apiKey: '',                     // 留空时回退环境变量 DEEPSEEK_API_KEY
      baseUrl: 'https://api.deepseek.com',  // 新 Search API 用 /v1/tools/search；老配置的 /responses 会被自动剥掉
      model: 'deepseek-v4-flash',     // 仅旧 Responses 兜底用
      count: 10,                      // 新 Search API 返回条数（1-50；展示上限仍受 maxResults 约束）
      needContent: false,             // true = 每条额外返回 content（更费 token）
      timeoutMs: 60000
    },
    zhipu: {
      apiKey: '',                     // 留空时回退环境变量 ZHIPU_API_KEY
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4/web_search',
      engine: 'search_std',           // search_std(¥0.01) | search_pro(¥0.03) | search_pro_sogou | search_pro_quark
      count: 10,
      timeoutMs: 20000
    },
    bocha: {
      apiKey: '',                     // 留空时回退环境变量 BOCHA_API_KEY
      baseUrl: 'https://api.bochaai.com/v1/web-search',
      count: 10,
      timeoutMs: 20000
    },
    baidu: {
      apiKey: '',                     // 留空时回退环境变量 BAIDU_SEARCH_API_KEY
      baseUrl: 'https://qianfan.baidubce.com/v2/ai_search/web_search',
      count: 6,
      timeoutMs: 20000
    },
    metaso: {
      apiKey: '',                     // 留空时回退环境变量 METASO_API_KEY（无 key 也尝试官方免费额度）
      baseUrl: 'https://metaso.cn/api/v1/search',   // 官方路径；/api/open/v1/search 是 404（issue #38）
      count: 6,
      timeoutMs: 20000
    },
    doubao: {
      apiKey: '',                     // 火山 Agent Plan 搜索服务 Key；留空时回退环境变量 DOUBAO_SEARCH_API_KEY
      baseUrl: 'https://open.feedcoopapi.com/search_api/web_search',
      count: 6,
      timeoutMs: 20000
    },
    tavily: {
      apiKey: '',                     // tavily.com 搜索 Key；留空时回退环境变量 TAVILY_API_KEY
      baseUrl: 'https://api.tavily.com/search',
      count: 5,
      searchDepth: 'basic',
      timeoutMs: 20000
    },
    // 360 / 搜狗网页解析（均无 Key）：中文新词和抖音梗的命中率明显好于 Bing。
    // Bing 仍是默认主源；疑似梗查询会先用搜狗补一次，再以 360 兜底；也可以把 provider 直接切到其中之一。
    so360: {
      searchUrl: 'https://www.so.com/s'
    },
    sogou: {
      searchUrl: 'https://www.sogou.com/web'
    },
    // B 站视频搜索（无 Key）：很多新梗会先出现「梗知识/梗百科」类视频，标题和简介比搜索引擎直接。
    bilibili: {
      searchUrl: 'https://api.bilibili.com/x/web-interface/wbi/search/type'
    },
    // 聚合搜索（provider='aggregate'）：并发跑多个源，URL 去重、结果带 source 标注，
    // 单源失败不影响整体，全部失败才报错。sources 顺序 = 结果优先级。
    aggregate: {
      sources: ['tavily', 'doubao', 'bing'],
      count: 4
    },
    // 自定义搜索提供商列表（设置页可像添加模型提供商一样自行添加，可多个）。
    // 每项：{ id, name, type, baseUrl, apiKey, model, count, timeoutMs }
    // type: 'openai' = POST JSON 搜索接口；'bing' = GET 页面并按 b_algo 解析
    // 在「搜索提供方」下拉框里以 custom:<id> 的形式出现
    providers: [],
    // 自定义搜索服务（旧的单槽位，保留以兼容；新添加的建议用上面的 providers 数组）
    custom: {
      name: '',                       // 展示名，如"我的 SearXNG"
      type: 'openai',                 // 'openai' = OpenAI 风格的 JSON 搜索 API；'bing' = 抓 HTML 解析 b_algo
      baseUrl: '',                    // openai: 搜索端点；bing: 搜索页地址
      apiKey: '',                     // openai 类型需要（可选，视服务而定）
      model: '',                      // openai 类型可选： Responses API 风格的模型名
      count: 6,
      timeoutMs: 20000
    }
  },
  // 语音转文字（ASR，可选）：把语音/视频里的音轨转成文字，任何聊天模型都能用。
  // 供应商可换，与「搜索服务」的 Key/服务完全无关：
  //   openai —— **默认**：任意 OpenAI 兼容的转写服务（硅基流动 / Groq / 自建 faster-whisper 网关…）：
  //             填 baseUrl（到 /v1 那层）+ model 即可，不用等我们适配
  //   volc   —— 火山引擎语音技术的大模型录音识别（Seed-ASR，走 WebSocket，按量计费）
  //   local  —— 本机 whisper.cpp：不联网、不要 Key、音频不出机器，代价是要自己装二进制与模型
  // 不同供应商的 API 不必是同一家，甚至不必是同一个账号。
  asr: {
    enabled: true,
    // 默认走"API Key 的托管服务"（用户 2026-09-26 要求）：预置推荐的免费服务（硅基流动）地址，
    // 粘一个 Key、从官网拉一次模型列表就能用；不想注册账号可以切到 local（本机 whisper.cpp，
    // 控制台里一键装/卸，约 466MB 模型）。地址预置只是默认值，服务预设里一键换别家。
    provider: 'openai',
    maxPerHour: 12,           // 按量计费服务的硬闸门：每小时最多转写几次（全局，#9 双闸的全局侧）
    maxPerHourPerChat: 4,     // 每会话每小时上限（#9 双闸：防单个群刷爆全局额度）
    apiKey: '',               // volc / openai / 百度(API Key) / 讯飞(APIKey) 用；留空回退环境变量 ASR_API_KEY
    apiKeyProvider: '',       // 上面这个 Key 是给哪家存的：换供应商后不再拿它发请求（避免把旧 Key 发给新服务）
    apiKeyHost: '',           // 再细一层：OpenAI 兼容里"哪家的地址"（主机名）。硅基流动/Groq/OpenAI 都是 openai 一家，只看 provider 分不出来
    // 少数几家要"两个/三个凭据"（都不走 OpenAI 协议，需要各自的签名/换取流程）：
    appId: '',                // 讯飞 AppID
    secretId: '',             // 腾讯云 SecretId
    secretIdProvider: '',     // 上面这个 SecretId 是给哪家存的（同 apiKeyProvider 的道理）
    secretKey: '',            // 百度 Secret Key / 腾讯云 SecretKey / 讯飞 APISecret
    secretKeyProvider: '',    // 上面这个 SecretKey 是给哪家存的（三个服务共用这一个字段，不记归属就会串用）
    // 「每家存过的那套凭据」按**槽位**记（2026-10-02 用户要求）：切服务预设时自动取回 ——
    // 存过就填回、没存过就留空等用户填。槽位口径见 asrCredentialSlot：
    // OpenAI 兼容按"地址主机"分家（硅基流动/Groq/OpenAI 都是 openai），其余按 provider。
    // 活动凭据仍是上面的单槽 + 归属钉；这个映射只作"切换预设时的记忆"（与 tts.keys / imageGen.keys 同款思路）。
    keys: {},
    baseUrl: 'https://api.siliconflow.cn/v1',  // 默认预置硅基流动（免费模型，国内可直连）；可换任意兼容服务
    model: '',                // openai 兼容的模型名，例：whisper-large-v3-turbo
    language: '',             // 可选：提示语言（zh / en…），留空由服务自己判
    localBin: '',             // 本机转写可执行文件，留空按 whisper-cli → whisper-cpp → main 找
    localModel: ''            // 本机转写的模型文件路径（如 ggml-base.bin）
  },
  // 语音回复（与 asr 对称：OpenAI 兼容的 /audio/speech，如硅基流动/自建网关）：默认关。
  // 开启前填好 baseUrl 与 model（voice 按服务商文档填）。
  tts: {
    enabled: false,
    provider: 'openai',       // openai（兼容 /audio/speech）/ volc（火山 v1）/ doubao（豆包语音合成 2.0，v3）/ minimax（T2A v2）/ mimo（小米 token-plan）
    baseUrl: '',
    apiKey: '',
    appId: '',                // 火山 v1：语音技术控制台的 AppID（纯数字）；豆包 2.0 可不填
    cluster: '',              // 火山 v1：cluster（默认 volcano_tts；**不是音色**）
    resourceId: '',           // 豆包 2.0：资源 ID（默认 seed-tts-2.0；1.0 音色要 seed-tts-1.0）
    groupId: '',              // MiniMax：账户里的 GroupId
    // 按服务分别存 Key（切预设不串用；切回来还能看到已存的那把）：
    //   { "siliconflow": "sk-…", "volc": "<access token>", "doubao": "<api key>", "minimax": "…" }
    keys: {},
    apiKeyService: '',          // 上面那个单槽 apiKey 是给哪家存的（提交时记；老配置留空 = 按"当前这家"兜底）
    // 每家上次用的音色（切预设时恢复，不把小米的 Chloe 原样发给豆包）：
    //   { "doubao": "ICL_uranus_zh_female_bingruoshaonv_tob", "mimo": "Chloe" }
    voices: {},
    model: '',
    voice: '',
    format: 'mp3',
    // MiMo 的导演指令（角色/场景/语气）。send_voice 的 emotion 会追加一行具体情绪；
    // 其它供应商忽略这一栏。留空用内置的「群聊口语」默认提示。
    director: '',
    speed: 1,                 // 语速（0.25~4；实测硅基流动真实生效，聊天语速 1.05~1.15 更活）
    gain: 0,                  // 音量增益 dB（-10~10；觉得发闷可以 +2~+4）
    maxPerHour: 30,           // 全局每小时最多合成几次（按次/按字符计费，发送限频之前就消耗）
    maxPerHourPerChat: 6,     // 每会话每小时上限（防单个群刷爆全局额度）
    timeoutMs: 30000
  },
  // 图片生成（与 tts/asr 对称：OpenAI 兼容的 /images/generations）：默认关。
  // 计费按张，闸门只有 maxPerHour 这一道 —— 默认给得很保守。
  imageGen: {
    enabled: false,
    baseUrl: '',              // 留空表示"跟聊天模型同域"（很多网关同域就带 images 端点）
    apiKey: '',               // 单独填的 Key；留空只在"与模型同域"时复用模型 Key，否则拒绝（见 resolveImageGenAuth）
    apiKeyHost: '',           // 上面这把 Key 是给哪家的**地址**存的（主机名）：换预设/换地址后不再拿它发请求
    // 「每家存过的那把 Key」按主机记（2026-10-02 用户要求）：切服务预设时自动取回 ——
    // 存过就填回、没存过就留空等用户填。活动 Key 仍是上面的 apiKey + apiKeyHost 归属钉；
    // 这个映射只作"切换预设时的记忆"（与 tts.keys 同款思路）。
    keys: {},

    model: '',                // 如 gpt-image-1 / seedream-3.0 / cogview-3
    size: '',                 // 如 1024x1024；留空由服务商默认
    responseFormat: '',       // 留空最兼容（新版 OpenAI 会因未知参数 400）；可填 b64_json / url
    maxPerHour: 6,            // 全局每小时最多生成几张（按张计费，硬闸门）
    autoSend: true,           // 生成成功后直接发到当前会话（false = 只入库，等 send_sticker）
    sendAs: 'sticker',        // 自动发送格式：sticker=表情（默认，旧行为）/ image=普通图片（可保存）
    timeoutMs: 120000,        // 生图比对话慢
    extraBody: {}             // 额外请求参数（个别网关要 quality/style 之类）
  },
  // 安全例外（默认只放行 fake-ip 的 DNS 结果，其余全部关闭）
  security: {
    allowPrivateImageHosts: false,          // true 时图片下载允许内网地址（仅本地测试/自建图床）
    // true 时价目类 URL（价格探测/渠道价目表/远程价格表）允许内网地址。
    // 默认 false：这些 URL 由用户在控制台填写，必须走 safe-fetch 的 SSRF 防线；
    // 只有确实要拉内网 one-api 的部署才打开（2026-10-31 复审）。
    allowPrivatePriceHosts: false,
    // 代理软件（Clash/mihomo 等）的 fake-ip 模式会把任意域名解析到 198.18.0.0/15。
    // 只对「DNS 解析结果」放行这些网段；直接写 IP 的 URL 仍然拦，
    // 127/10/192.168/169.254 等真正的内网地址也仍然拦。需要 fake-ip6 时
    // 在这里追加 "fc00::/18" 等用户自己确认过的网段。
    allowFakeIpDns: false,
    fakeIpCidrs: ['198.18.0.0/15']
  },
  // 外部 OneBot v11 服务
  onebot: {
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: '',           // WebSocket 令牌
    httpAccessToken: '',       // HTTP API 令牌（SnowLuma 可与 WS 不同；留空沿用 accessToken）
    // WebSocket 心跳 ping 策略：auto（默认）第一次遇到"发 ping 就被断开"的对端后不再发
    // （NapCat 的实测行为，Issue #22）；on 始终发；off 从不发。改完要重启才生效。
    wsHeartbeat: 'auto',
    // 断线/重启后补回的消息超过这个时长只入库不回复（0 = 一律只补记录，不唤醒模型）。默认 30 分钟。
    catchupReplyWindowMs: 30 * 60 * 1000,
    // 每次补课从协议端拉多少条历史（1-500）。长停机时可调大；只补窗口内可回复的，更早的只入库。
    catchupHistoryCount: 100
  },
  // 人设与行为
  persona: {
    botName: '小鲸鱼',
    selfNickname: '',                       // 在群里的展示名（留空用 QQ 昵称）
    roleText: PERSONAS.xiaojingyu.text,     // 默认人设：原版"小鲸鱼"角色卡（适配版）
    behaviorProfile: 'legacy',             // legacy | grounded | card，选择模板时一起切换
    participation: 'medium',                // low | medium | high —— 参与度参考
    customRules: '',                        // 追加自定义规则（可选）
    // 选中的内置卡 id（roles/*.md 的登记名）。非空表示"正文跟着卡文件走"：
    // 载入配置时若正文与文件不一致就按文件刷新，改了卡不用再去控制台重选一次。
    // 手改正文、或用自定义卡时是空串（正文不受文件影响）。
    templateId: 'xiaojingyu'
  },
  // 用户自定义人设库（保存在配置里，可在设置页添加/选择）
  customPersonas: [],
  // 按群人设：chatKey（`group:<群号>` / `private:<QQ>`）→ 覆盖字段。
  // 空 = 所有会话跟随全局 persona，行为与升级前完全一致。
  personaPerChat: {},
  // 接入白名单
  allow: { groups: [], private: [] },
  deny: { groups: [], private: [] },
  allowAllWhenEmpty: false,
  // 运行节奏
  wakeDelayMs: 10000,
  wakeDelayMinMs: 8000,
  wakeDelayMaxMs: 12000,
  // 被 @ / 私聊 / 引用机器人时的短聚批：不再等 8-12 秒，但仍留一点窗口合并连发
  directWakeDelayMs: 300, burstMergeDelayMs: 1200,
  drainDelayMs: 1000,
  maxBatchWaitMs: 20000,
  // 模型最终失败时，直接互动（@/私聊/引用）给一句短兜底；普通群消息不发
  failureNotice: { enabled: true, cooldownMinutes: 8 },
  runtime: { mode: 'observe', paused: false },
  timeControl: DEFAULT_TIME_CONTROL,
  maxConcurrentRuns: 2,     // 全局同时进行的 agent 运行数
  // 对话线程试点：默认关闭，可从控制台动态切换，不影响旧触发模式。
  conversation: {
    mode: 'legacy',                  // legacy | threaded | lifecycle
    unifiedMode: true,               // false 时允许 groupModes 按群覆盖
    groupModes: {},                  // { [groupId]: legacy | threaded | lifecycle }
    continuationWindowMs: 180000,    // 机器人发言后，同一参与者确定性续接窗口
    threadTtlMs: 1800000,            // 线程空闲多久后关闭
    continuationContextCount: 100,   // threaded 续接唤醒时携带的历史消息条数
    silentIdleMs: 300000,            // lifecycle：沉默状态 5 分钟无消息即结束
    activeIdleMs: 1200000,           // lifecycle：活跃状态 20 分钟无消息即结束
    hardLifetimeMs: 1800000,         // lifecycle：绝对生命周期上限 30 分钟
    // 该回没发时的补救（私聊 / 被 @ / 引用机器人 / 点名）：模型只输出了正文、没调 send_message
    // 时做一次纠正；仍未发送就发一条固定说明。默认开（只在失败时多一次调用）。
    replyGuardEnabled: true,
    // 拍一拍机器人算直接互动（必回、即时处理、纳入回复纠正）。关掉后按普通群消息处理。
    pokeReplyEnabled: true,
    rolloverArmedMs: 600000,         // 活跃线程撞硬上限后，一次性任意消息触发期限
    lifecycleContextCount: 100,      // 生命周期首次运行携带的历史条数
    lifecycleRolloverInputTokens: 32000, // 上次实际输入达到此值时，下一批先换代
    maxTranscriptChars: 240000, recallSyncEnabled: true, burstMergeEnabled: true // 撤回同步 / 同人连发合并（新功能默认开，可关）
  },
  // 发送保护
  send: {
    minGapMs: 1000,         // 相邻两条消息最小间隔
    maxGapMs: 3000,         // 最大间隔
    byLengthMs: 20,         // 按字数附加的间隔（毫秒/字）
    maxPerMinute: 80,
    maxPerHour: 500,
    hardSplitAt: 4000,      // QQ 硬限制切分（0 = 不限制）
    typingIndicator: true   // 私聊发言前亮「正在输入」（群聊 QQ 没有这个能力）
  },
  // 外发账本策略
  outbox: {
    // 超过 N 天且同会话此后再无新 unknown 的记录，自动按“已发送”留痕释放（不再阻塞会话）。
    // 默认 0 = 关闭；开启前先确认这个群的发送结果可以接受人工不核对。
    unknownAutoReleaseDays: 0
  },
  // 人类化（可选）：只影响"怎么发"，不改模型内容本身。
  // 默认关闭：延迟发送会改变用户可感知的节奏，升级后应由管理员显式打开。
  humanize: {
    enabled: false,
    // 角色卡优先（behaviorProfile='card'）时，平台不再用状态行/助手腔过滤去改卡的语气。
    respectPersonaCard: true,
    // 回复前的等待：按本轮总字数模拟"读完再打字"的时间，夹在 [minMs,maxMs] 内再叠加字数。
    replyDelay: {
      enabled: true,
      minMs: 500,
      maxMs: 1800,
      perCharMs: 12,
      capMs: 8000
    },
    // 反 AI 味：去掉/拦截"作为一个 AI""希望对你有帮助"这类客服腔。
    antiAi: {
      enabled: true,
      blockSevere: true
    },
    // 气泡整形：模型只给一段时按句子拆成 1-3 条；已分好的数组不重排。
    shape: {
      enabled: true,
      maxBubbles: 3,
      maxChars: 60
    },
    // 精力/心情/作息影响语气（同一人设跨群共享；只写一句提示词，不调模型）。
    personaState: {
      enabled: true,
      sleepStart: '00:00',
      sleepEnd: '07:00'
    },
    // 记住和每个人的互动次数，格式化成"关系：刚认识/有点熟/熟/很熟"。
    relationship: {
      enabled: true
    },
    // 梗密度：off=不主动用梗；light=只接对方用过的梗；normal=贴合时用一次；heavy=闲聊里更主动。
    // 技术/学习/情绪严肃场景仍由平台规则压住，不受这里影响。
    memeUse: {
      level: 'normal'
    },
    // 动作策略：同一种动作在会话内有冷却，整轮有次数上限，避免连续贴纸/拍一拍/语音。
    actions: {
      enabled: true,
      maxPerRun: 4,
      stickerCooldownMs: 60000,
      pokeCooldownMs: 300000,
      voiceCooldownMs: 600000,
      reactCooldownMs: 30000
    }
  },
  // 主动开话题（可选）
  proactive: {
    enabled: false,
    checkIntervalMinMs: 1800000,
    checkIntervalMaxMs: 5400000,
    idleThresholdMs: 1800000,   // 会话静默多久才算"冷场"
    probability: 0.25,
    // 冷场开话题的作用范围（控制台「主动开话题」的两个复选框）：
    // groupEnabled 沿用 allow.groups；privateEnabled 沿用 allow.private（deny 优先）。
    // 群聊默认开（保持升级前行为）；私聊默认关 —— 主动私聊是直接打扰，需显式打开。
    groupEnabled: true,
    privateEnabled: false,
    // shared = 群聊/私聊范围各共用一次机会；perChat = 每个群/私聊独立判定。
    scopeMode: 'shared',
    perChatMaxPerTick: 2,
    // 下面两条是独立开关（控制台「主动开话题」分区各一个复选框），**不跟随上面的 enabled**：
    // 补话与模型自安排唤醒在引入开关之前一直是常开，默认 true 保持升级前后行为一致；
    // 只想关掉它们的人各关各的，不想主动开口的几个一起关。
    followUpEnabled: true,      // 发言后没人接话，过十来分钟补一句
    followUpDelayMinutes: 10,   // 补话的基准延迟（实际会加 0-2 分钟抖动）
    followUpCooldownMinutes: 20,// 同一会话两次补话机会的最小间隔
    selfWakeEnabled: true       // 模型用 schedule_wake 给自己安排稍后的主动发言
  },
  // 生活层（见闻）：定期觅食 B 站公开内容，存候选队列，供主动发言轮次挑选分享。
  // 默认关闭；按实验功能管理（enabled = 运行开关，graduated = 是否转正）。
  // 觅食是宿主能力而不是插件：插件协议没有 llm/wake 能力，拿不到人设与上下文。
  lifeFeed: {
    enabled: false,
    graduated: false,
    sources: ['bilibili', 'plugin'],
    rssUrls: [],                  // 可选 RSS/Atom feed，显式加入 sources: ['rss'] 才拉取
    rssPerForage: 10,
    forageIntervalMinutes: 360,   // 6 小时 ±20% 抖动
    maxCandidates: 200,
    maxPerForage: 30,
    maxOffersPerDay: 2,           // 每天最多真正分享几次（防刷屏）
    maxPicksPerDay: 10,           // 每天最多从候选队列领取几次（筛选/跳过不占分享额度）
    shareMode: 'auto',            // auto=模型在主动轮次自行决定；manual=只允许控制台手动分享
    shareGroups: [],              // 分享目标会话（group:<群号> / private:<QQ>）；空 = 沿用聊天白名单（与兴趣来源群分开）
    cooldownDays: 7,              // 已分享/跳过的 UP 和标签冷却天数
    minDurationSec: 60,           // 太短的（切片/广告）不要
    maxDurationSec: 3600,         // 超过 1 小时的看不完，不要
    extraKeywords: [],
    excludeKeywords: [],
    groups: []                    // 空 = 沿用 allow.groups
  },
  // 自主节奏（可选）：消息不再即时触发，改由模型按自己安排的节奏醒来统一处理。
  // 默认关闭；开启后建议先观察一段，确认能接受"延迟接话"的节奏。
  pacing: {
    enabled: false,
    // group | all —— 目前只有群聊与私聊两种会话，私聊永远即时，所以两种取值效果一致；
    // 控制台只开放开关与节奏参数，scope 留在配置文件里。
    scope: 'group',
    instantOnMention: true,    // 被 @ 时立刻处理，不排队
    defaultWakeMinutes: 20,    // 默认多久后自己醒一次看看
    minWakeMinutes: 5,         // 两次自主醒来之间的最短间隔
    maxSilenceMinutes: 45      // 最长沉默上限（超过就重排一次更早的醒来）
  },
  // GitHub 自动更新。外部 systemd timer 只负责唤醒，是否实际检查由 enabled 控制。
  autoUpdate: {
    enabled: false,
    ownerUin: '',
    repository: 'https://github.com/sakurawwwxh/qq-agent-plus.git',
    branch: 'main',
    intervalHours: 6,
    // 协议端（SnowLuma）镜像的自动更新：默认关（它会重启协议端容器，虽然数据卷不动、
    // 登录态保留，但仍应显式打开）。打开后控制台进程每 6 小时比一次镜像版本，
    // 落后于项目基线就自动更新；失败会自动回滚到旧镜像。
    // image 留空 = 用项目基线（并沿用当前镜像的国内镜像站前缀）。
    snowluma: { enabled: false, image: '' }
  },
  // 群日报：每天定时把"昨天群里聊了啥"汇总成一条发到指定群。
  // 白名单制（chats 为空则不发任何群）；默认关。
  groupDigest: {
    enabled: false,
    time: '09:30',
    chats: [],
    maxChars: 300
  },
  // 管理员早报：每天定时把过去 24 小时群里的见闻私聊给全局管理员（admin.ownerUin）。
  // chats 留空 = 所有当前可运行的白名单群；默认关。
  adminBriefing: {
    enabled: false,
    time: '09:30',
    chats: [],
    maxChars: 300
  },
  // 群游戏（实验性，默认关）：白名单制、每群同时一局；私聊发词默认关闭（风控考虑）。
  groupGame: {
    enabled: false,
    chats: [],
    allowPrivateInvite: false,
    // 游戏期间私聊豁免（默认关）：开启后引擎发给**本局在册玩家**的私聊不再要求对方在
    // 私聊白名单里（报名=同意接收；deny 仍优先），用于狼人杀这类全程私聊行动的游戏。
    // 关着也能玩——把想玩的人加进 allow.private（推荐顺手加好友）即可。
    allowGamePrivateDm: false,
    // 开局报名时长（秒）：需要私聊的游戏（谁是卧底/狼人杀）先挂报名，够 minPlayers 才发牌；
    // 0 = 不报名（直接按"最近发过言的群友"发牌）。报名阶段不发任何私聊，避免把围观者拉进局。
    recruitSeconds: 45,
    // 允许开局的游戏（控制台勾选的那三个）：引擎按这个白名单拒绝 start（以前勾选是死控件）
    games: ['number-bomb', 'undercover'],
    // 白天讨论时长（秒；0 = 用插件默认 120）与结算是否公开词/身份
    discussSeconds: 0,
    revealWords: true,
    // 这两项一直在 UI/文档里当默认值用（10 / 0=插件默认），但配置对象里没有，
    // 于是"没保存过实验页"的实例实际用的是插件上限（2026-09-29 审查 P2）
    maxPlayers: 10,
    roundSeconds: 0,
    maxDurationMin: 60,
    dailyLimitPerChat: 6
  },
  // 定时提醒（"X 点提醒我 Y"）：持久化、到点主动唤醒说出来。默认开；
  // 关闭后 remind 工具与到期派发都停，已存数据保留（重新打开继续用）。
  // 控制台「设置 → 定时提醒」可开关并查看/取消已立的提醒。
  reminders: {
    enabled: true
  },
  // 每日群聊记忆总结与 QQ 空间动态
  dailyMoments: {
    enabled: false,
    // self=只写人设自己的观点/兴趣；group=从群聊候选瞬间取材；mixed=人设为主、群聊作灵感
    source: 'self',
    // 人设动态是否可参考生活层高分见闻（只作灵感，不强制发、不复述标题）
    useLifeFeed: false,
    // false=定时只生成草稿，等管理员在控制台点发布；true=定时直接发空间
    autoPublish: false,
    hour: 23,                    // 上海时间
    minute: 30,
    scheduleWindows: null,       // null 保留固定时刻；数组为 {start, end, count}
    intervalDays: 1,             // 固定时刻模式的发送间隔（天）：1=每天；以上次成功发布为基准
    startupCatchup: true,        // 错过定时点后，服务恢复时补一次
    minMessagesPerGroup: 3,
    maxGroups: 12,
    maxMessagesPerGroup: 80,
    maxPromptChars: 120000,
    allowImages: true,
    maxImages: 1,
    visibility: 4,              // 1=所有人 4=好友 64=仅自己
    targetUins: [],
    maxResearchCalls: 4,
    maxRounds: 8
  },
  // 好友动态阅览、点赞评论与评论回复。默认关闭，启用后按上海时间周期轮询。
  qzoneInteractions: {
    enabled: false,
    startupCatchup: false,
    activeHours: null,            // {start:'07:00',end:'01:00'}；null/相同 = 全天
    feedIntervalMinutes: 60,
    feedIntervalMinMinutes: null,
    feedIntervalMaxMinutes: null,
    replyIntervalMinutes: 5,
    replyIntervalMinMinutes: null,
    replyIntervalMaxMinutes: null,
    skipProbability: 0,
    feedFetchCount: 30,
    ownPostCount: 10,
    maxAgeHours: 72,
    maxBatchItems: 20,
    maxLikesPerRun: 3,
    maxCommentsPerRun: 2,
    maxRepliesPerRun: 5,
    commentMaxChars: 60,
    replyMaxChars: 60,
    allowLikes: true,
    allowComments: true,
    allowReplies: true,
    actionDelayMinMs: 700,
    actionDelayMaxMs: 1800,
    maxDecisionRounds: 3
  },
  // 跨会话人物画像与好友关系试点。第一阶段只提供总开关；
  // 关闭时不得注册工具、注入提示词、启动任务或创建实验数据文件。
  // graduated 只控制独立产品入口，不改变 enabled 的运行语义。
  identityPilot: {
    enabled: false,
    graduated: false,
    incomingFriendRequest: {
      enabled: false,
      autoWhitelist: true,
      maxPending: 50
    },
    friendProposal: {
      enabled: false,
      graduated: false,
      activeDispatchEnabled: false,
      ownerUin: '',
      mode: 'triggered',
      minMessageCount: 50,
      cooldownDays: 30,
      maxPending: 10,
      triggered: {
        probability: 0.05,
        historyDays: 30,
        minMessages: 50,
        minActiveDays: 3,
        minDirectExchanges: 3,
        maxTriggerAgeMinutes: 10,
        friendStatusMaxAgeMinutes: 15,
        drawCooldownMinutes: 30,
        maxDrawsPerUserPerDay: 6,
        maxReviewsPerDay: 10,
        skipCooldownDays: 7,
        errorCooldownMinutes: 60,
        maxQueueAgeSeconds: 120,
        scoreThreshold: 70,
        weights: {
          quality: 40,
          interest: 30,
          reciprocity: 20,
          stability: 10
        }
      }
    }
  },
  // 黑话语料库试点。关闭时不建库、不扫描消息、不注册任务或改变模型请求。
  slangPilot: {
    enabled: false,
    graduated: false,
    ownerUin: '',
    minOccurrences: 3,
    minSpeakers: 2,
    windowHours: 72,
    maxPending: 100,
    perChatDailyLimit: 5,
    rejectCooldownDays: 14,
    maxEvidence: 12,
    webResearch: true,
    maxSearchResults: 5,
    maxFetchPages: 2,
    maxResearchRounds: 2
  },
  // 异常处理试点。关闭时不建库、不改变会话阻塞策略、不发送管理员告警。
  incidentPilot: {
    enabled: false,
    graduated: false,
    ownerUin: '',
    notifyWarnings: true,
    duplicateWindowMinutes: 10,
    unknownWritesBlockChat: false,
    retentionDays: 90
  },
  // 表情包
  sticker: {
    enabled: true,
    promptMaxStickers: 3,
    collectEnabled: true,
    // 别人发来的表情包自动进库（同图只存一次，受 maxCollectPerHour 限频）
    autoCollect: true,
    maxCollectPerHour: 10,
    maxCollectPerHourPerChat: 3,   // 每会话每小时收藏上限（#9 双闸；上一行是全局）
    // 收藏判定的「判定标准」（可选）：只写"收什么 / 不收什么"，身份那句由代码补在前面。
    // 留空 = 内置默认（行为与之前完全一致）；填了 = 用配置的，上限 2000 字。
    collectCriteria: '',
    // 发表情包的积极程度（0=不鼓励 1=偶尔 2=较积极 3=很积极）。
    // 这是在提示词层面引导模型"更愿意用表情回应"，不是强制每次都发 ——
    // 强制会显得机械，引导才能让它在合适的时候自然用上。
    encourage: 1
  },
  // QQ 平台能力（协议端 SnowLuma ≥1.14.20 提供）：每个开关关掉后，对应工具会从模型工具表
  // 里摘除、提示词也不再教用法（与"表情包/搜索/ASR"同一口径，避免模型调用必然失败的工具）。
  // 2026-10-07 拆细：读与写分开（"只让它看、不让它动手"要能单独配）；映射表在
  // core/platform-gates.js（控制台渲染、orchestrator 过滤、提示词共用同一份）。
  // 默认值取向：读/轻互动默认开；会改变**账号级外观**或**往群里发布内容**的默认关
  // （换头像、改昵称/个性说明、传相册）。拆细后的默认组合与拆分前逐项等价。
  platform: {
    reactions: true,        // 【读】看谁贴了什么表情（get_message_reactions；[贴表情] 记录一直会落存档）
    reactionsWrite: true,   // 【写】给群里的消息贴表情（react_to_message）
    qqVoice: true,          // QQ 原生 AI 语音（send_qq_voice）
    // QQ 语音音色（协议端 character_id，如 lucy-voice-laibixiaoxin=小新）。
    // 空 = 不固定：模型每次自己从协议端返回的角色目录里挑一个。
    qqVoiceCharacter: '',
    profileWrites: true,    // 【写】改签名 / 在线状态（账号侧可见，带 24h 闸门）
    remarkWrites: true,     // 【写】给好友/群设备注（独立闸门）
    // 换头像 / 改 QQ 昵称与个性说明（set_my_avatar / set_my_profile）——账号级外观，
    // 所有人都看得到、且不像发言那样可以被上下文解释，默认关（与相册上传同一档）。
    avatarWrites: false,
    nicknameWrites: false,
    groupTools: true,       // 【读】群资料/公告/荣誉（get_group_profile）
    groupWrites: true,      // 【写】群签到 / 设群待办
    ocr: true,              // 服务端 OCR（读图上的文字）
    groupFiles: true,       // 【读】群文件：看目录 / 取下载链
    groupFileSend: true,    // 【写】发文件到群
    privateFileSend: false, // 【写】仅当前私聊的纯文本文件，须显式开启
    privateFileMaxKiB: PRIVATE_FILE_DEFAULT_MAX_KIB, // 正文上限，可调但不能取消硬上限
    albumRead: true,        // 【读】群相册：看相册与照片
    albumWrites: true,      // 【写】相册点赞 / 评论
    albumUpload: false,     // 【写】把图传进相册（默认关：会往群里发布内容）
    readReceipts: false,    // 处理完的消息在 QQ 里标已读（默认关：会改变你自己各端的未读观感）
    forwardCards: true,     // 长内容（群日报）用「合并转发卡片」发送，而不是一大段文本
    legacyToyTools: true,   // 杂项玩具工具（translate_text / dice）；false 可裁减零用工具
    // 写入类动作的闸门上限（滑动窗口内的全局次数；0/非法 = 用内置默认，硬顶 200）。
    // 语义与 PLATFORM_QUOTA_DEFAULTS 一一对应：这是防模型抽风的刹车，不是"限额玩法"。
    quotas: {
      reactionsPerHour: 10,   // 贴表情：每小时
      profilePerDay: 1,       // 签名 + 在线状态（共享一个额度）
      remarksPerDay: 1,       // 备注
      avatarsPerWeek: 1,      // 换头像（窗口 7 天：真人按周/月换）
      albumWritesPerHour: 5,  // 相册点赞 / 评论（评论是公开内容，卡得比贴表情紧）
      privateFilesPerDay: 10  // 私聊文本文件：每天
    },
    // 按群覆盖：{ "<群号>": { "<门控键>": true|false } }。只认显式布尔值，
    // 其余键/坏值一律回落全局开关；键名合法性在控制台与 migrateConfig 两处校验。
    perGroup: {}
  },
  // 消息类型：按类型决定机器人**读不读**这类内容（控制台「消息类型」页）。
  // 只是不让内容进提示词、不进模型；消息本身照常进聊天记录，存档与检索不受影响。
  // 图片与表情包在这里各有一个开关（默认开）；它们**叠加**在 api.vision 之上 ——
  // 模型本身不能看图时这两个开关没有意义，相关工具同样会被摘掉。
  messageTypes: {
    // 入站自动展开「合并转发 / 聊天记录卡片」。关掉后正文只留一行占位符
    // （[合并转发聊天记录] / [卡片聊天记录 …]），模型需要时自己调 read_forward 展开；
    // **被 @ 的那条仍然自动展开** —— 用户点名要看的东西不该再多花一轮工具调用。
    // 一条 20 条的记录展开后是几千字符，而且会跟着进存档与后续每一轮的上下文，省的是这块。
    expandForward: true,
    // 视频画面（get_message_images 抽 4 帧拼 2×2）。关掉后视频只剩声音（get_message_audio），
    // 提示词同步改成"你只能拿到声音"，不再教它调一个对视频什么都不给的工具。
    videoFrames: true,
    // 消息里发来的图片与表情包：关掉后不再把 get_message_images 交给模型，提示词改成
    // "看不到图片内容"。表情包的**自动收藏**由 sticker.collectEnabled 单独控制，
    // 不受这里影响（那条链路在后台看图，不占对话上下文）。
    images: true,
    // 表情库里的图片（get_sticker_image）：关掉后模型不能查看库里没备注的图；
    // 按备注名发送表情（send_sticker）不受影响。
    stickers: true,
    // 入站富化（解析引用/@昵称/合并转发）的总预算。到点就按占位符落库/放行，
    // 不再让弱网下的一个慢下载卡住该会话后续消息（Issue #85）。范围 200–15000ms。
    enrichTimeoutMs: 5000
  },
  // 插件（第三方扩展，默认全关；契约与信任声明见 docs/PLUGINS.md）
  plugins: {
    // 总开关。关着 = 一个插件都不加载（装了但不开也是这样，落地没有任何副作用）。
    enabled: false,
    // 允许运行的插件 id。**默认空 = 一个都不跑**：装上 ≠ 授权，授权是这份显式清单。
    // 插件目录约定 $DATA_DIR/plugins/<id>/（数据目录不会被版本更新覆盖，见 deploy.sh 的保留清单）。
    enabledIds: [],
    // 本机 Node 不支持权限模型（--permission）时是否拒绝加载插件。默认 true = fail-closed：
    // 没有隔离就不执行第三方代码 —— 至于"没有隔离"这件事本身会在控制台与巡检里说明白。
    requireIsolation: true,
    // 网络隔离：Linux 上把插件进程放进**没有网络接口**的命名空间（unshare --user --net），
    // 插件连不出去，要联网只能走宿主的 cap.http.request（有内网拦截、体积上限、超时与审计）。
    // 默认开（有就用）；Windows/macOS 与关了非特权 userns 的内核上做不到，控制台会如实标出来。
    networkIsolation: true,
    // 要求网络隔离（fail-closed）：本机做不到就**拒绝加载插件**。默认 false —— 打开它等于
    // 在 Windows/macOS 上直接禁用整个插件生态，这个取舍交给用户自己拍。
    requireNetworkIsolation: false,
    // 懒启动：进程只在"第一次真的要用"时起（模型调它的工具、或有消息要观察），
    // 空闲 idleMinutes 分钟后自动停掉（声明了 schedule 的插件不自动停 —— 它们要一直待命）。
    // 装了十个插件也不会有十个常驻进程；代价是第一次调用多等一次进程启动（约 100ms）。
    lazy: true,
    idleMinutes: 15,
    // 每个插件的资源上限（宿主强制，插件自己声明的不算）：
    //   memoryMb      堆上限 + 常驻内存超过就重启（Linux 上采样 /proc/<pid>/statm）
    //   callsPerMinute 工具调用每分钟上限（防模型连调打爆宿主；周期任务不受此限）
    //   concurrency   单个插件同时在途的工具调用数
    //   diskMb        单个插件 plugin-data 的磁盘上限
    //   totalMemoryMb 所有运行中插件的 RSS 总和上限（0=不限；只在 Linux 有可靠读数）
    limits: { memoryMb: 128, callsPerMinute: 120, concurrency: 4, diskMb: 256, totalMemoryMb: 0 },
    // 插件工具怎么交给模型：'meta'（默认）只挂一个 `plugin_call`，里面列出可用的插件工具；
    // 'direct' 是每个插件工具各挂一个（老行为）。工具定义每轮都占提示词，装多了差别很明显。
    toolMounting: 'meta',
    // 发布者公钥（Ed25519，base64/hex 都认）：索引条目里写了 publisher + signature 时，
    // 安装前会用这里的公钥验签，验不过就拒绝安装。没登记公钥的发布者按其未签名处理（如实标注）。
    publishers: {},
    // 撤回名单：命中就不加载、也不给模型用（条目不消失，控制台标成"已撤回"）。两种写法：
    //   "some-plugin"          撤回该插件所有版本
    //   "some-plugin@1.2.3"    只撤回这一个版本（发新版修复后老版本仍不许跑）
    revoked: [],
    // 额外的索引来源（多条，**配置顺序即优先级**：同一个 id 只取最靠前那份，落选的在页面上列出来）。
    // 不填也能用：下面 indexUrl 那一条就是官方索引。想加第三方索引就往这里追加；
    // 想清空所有来源（完全离线）就把这里清掉、indexUrl 也留空。
    indexUrls: [],
    // 官方插件索引（一份 JSON）：控制台「插件」页据此列出可一键安装的插件。
    // 索引住在独立仓库 `qq-agent-plugins`（包挂它的 Release；仓库内也提交一份供 CDN 走）。
    // 自建索引改这里即可（拉取走 safe-fetch：内网被拦、有体积与超时上限；取不动时会自动换镜像）。
    indexUrl: 'https://raw.githubusercontent.com/sakurawwwxh/qq-agent-plugins/main/plugins/index.json',
    // 取索引与包时的镜像前缀（形如 `https://ghproxy.example/https://github.com/...`）。
    // 默认用内置的几个；配成空数组＝只用原始地址（不绕第三方）；也可以写自己的代理。
    mirrorPrefixes: null,
    // 每个插件自己的配置段：{ "<插件id>": { … } }（插件通过 cap.config.get 只能读自己这段）
    settings: {}
  },
  // MCP（Model Context Protocol）客户端：把外部 MCP Server 的工具接进模型。
  // 默认关闭；每个 server 的 command 由管理员在配置里显式填写，等同于执行本机命令。
  mcp: {
    enabled: false,
    servers: []
    // 单个 server 形状：
    // { id, enabled, transport: 'stdio', command, args: [], env: {}, cwd,
    //   timeoutMs: 30000, maxCallsPerMinute: 30, toolMounting: 'direct' | 'meta',
    //   networkIsolation: false, permissionIsolation: false, memoryMb: 0,
    //   sandbox: { mode: 'off'|'auto'|'required', kind: 'auto'|'bwrap'|'docker'|'node-permission',
    //              network: 'none'|'loopback'|'host', writablePaths: [] },
    //   allowUnsandboxed: false }
    // permissionIsolation 只对 command=node 的 server 生效：只读入口目录，禁止写/子进程/Worker。
    // docker 不会被套 CLI netns：要求隔离时强制 --network none + 只读根 + cap-drop=ALL。
    // npx/uvx 在 Linux 上用 bwrap；没有 bwrap 时 required fail-closed，auto 需要 allowUnsandboxed。
  },
  // 群管理动作（禁言/踢人/撤回/设管理员）：只对全局管理员开放。
  moderation: {
    enabled: true,
    actions: { ban: true, kick: true, recall: true, admin: true },
    groups: []
  },
  mute: { enabled: false, dryRun: true, maxMinutes: 60, cooldownMinutes: 360, dailyLimit: 3 }, // 自主禁言：默认关+dry-run
  // 轻量知识库：读取 data/knowledge 下的 .md/.txt；默认关闭，不做向量库。
  knowledge: {
    enabled: false,
    dir: '',
    maxResults: 4,
    chunkChars: 900,
    overlapChars: 120
  },
  // 存储
  store: {
    // 单群 JSON 最大保留条数。**0 = 不限制**。
    // 用户明确要求取消上限（原为 2000）。配套措施：
    //   - 前端存档页已分页（首屏 500 条、滚动追加 200 条），不会因数据多而卡
    //   - store 的 #trim 在 maxPerChat<=0 时直接跳过
    // 注意：单群文件会随时间增长，磁盘占用请自行留意。
    maxMessagesPerChat: 0,
    // 按天保留：0 = 不删。只由 `node src/ops.js prune --confirm` 显式执行，
    // 不会在运行时自动删历史；只删 state='acked' 的行，未处理/held 永不删除。
    retentionDays: 0,
    // ── 响应概率（滑条上的数字就是概率）──
    // 0 = 只回 @ 和关键词；100 = 任何消息都响应；中间值 = 普通消息按该概率响应。
    // 被 @ 或命中关键词一定响应，不受这个数字影响。
    contextSliderPos: 100,      // 滑条位置 = 概率（0~100）
    sliderMode: 'probability',  // 标记这套语义；老配置（四段式滑条）保存时一次性换算
    contextTier: 4,             // 派生：0%→1、中间→3、100%→4（决定读多少条已读、触发方式展示）
    atCount: 300,               // 被艾特时读多少条已读
    keywordCount: 100,          // 命中关键词时读多少条
    // 白名单关键词：命中后必回。黑名单优先，命中黑名单的消息不入库。
    keywords: [],
    blacklistKeywords: [],
    randomPercent: 100,         // 派生 = 概率（运行时判定用的就是它）
    randomCount: 60,            // 按概率响应时读多少条
    allCount: 300,              // 全响应时读多少条
    batchLimit: 100,
    batchMaxChars: 32000,
    pastStateMaxChars: 24000,
    // 分层上下文（Issue #86）：默认只带最近 24 条 / 8000 字，避免 300 条历史把每轮输入顶到
    // 几万字符。需要恢复旧行为时把 enabled 设为 false（这时仍用 atCount/allCount 与
    // pastStateMaxChars 的原口径）。
    contextLayering: {
      enabled: true,
      maxHistoryMessages: 24,
      maxHistoryChars: 8000
    },
    // ── 响应档位的作用范围 ──
    unifiedTier: true,          // true = 上方滑条对所有会话生效；false = 可按群单独设置
    groupSliderPos: {},         // { [群号]: 概率 0~100 } 仅 unifiedTier=false 时生效；未设置的群/私聊跟随全局
    keepSessionFiles: 2000,
    // 运行中会话 JSON 的落盘间隔（毫秒）。会话文件含完整记录、越跑越大，2 秒一次会把
    // 小云盘的 IOPS 打满（Issue #45）；10 秒一次最多丢 10 秒运行中进度，finish 仍立即落盘。
    sessionPersistMs: 10000,
    // 多少天前结束的留档压成 .json.gz（压缩比通常 8–10 倍）。0 = 不压缩。
    // 读取方已全部兼容压缩归档；只在每日保留期调度里跑，不占启动时间。
    sessionCompressAfterDays: 30,
    // 留档目录总量上限（MB）。超出后按最旧优先删（运行中/等待中永不删）。0 = 不限制。
    // 默认 1024MB 足够单群跑很多年；多群/大提示词的部署不会再无声无息吃满磁盘。
    sessionMaxTotalMb: 1024,
    // messages.sqlite 的 synchronous：FULL（默认，最稳）/ NORMAL（WAL 下同样防损坏，
    // 但掉电可能丢最近几条提交；磁盘 IOPS 紧张时可选）。见 Issue #45。
    sqliteSynchronous: 'FULL'
  },
  // 屏蔽名单：{ [群号]: [QQ号, ...] }
  // 被屏蔽群员的消息在入口处直接丢弃——不存档、不触发会话、不作为提示词背景。
  // 机器人自己的消息不受影响。仅群聊有意义（私聊要屏蔽请直接用白名单/黑名单）。
  blocklist: {},
  // 记忆自动整理：条数超阈值且距上次超过冷却时间时，在运行结束后后台合并/去重/删过时
  memory: {
    consolidateEnabled: true,
    consolidateMinIntervalMs: 21600000,  // 默认 6 小时
    handoffEnabled: true,
    handoffTtlMinutes: 1440,
    handoffMaxChars: 4000,
    // 每条人物印象最长 300 字；每人最多保留多少条、自动印象保留多少天。
    // manual（控制台手写）永远不因这两项被删除；默认 0 天 = 不按时间过期（只受条数上限约束）。
    // 不默认按时间删，是为了升级老库时不把几年前的历史印象当成“过期垃圾”直接清掉；
    // 需要自动过期时由管理员显式设 1–3650 天。
    maxImpressionsPerPerson: 50,
    impressionRetentionDays: 0,
    useChatModel: true,                   // true = 整理模型跟随聊天模型；false = 使用下方专用模型
    provider: '',                         // 专用模型所属提供商 id（useChatModel=false 时生效）
    model: '',                            // 专用模型 id（useChatModel=false 时生效）
    // 记忆可见性（#13）：默认与历史行为逐字一致（global + 不隐藏），切换必须显式操作
    visibility: { mode: 'global', hidePrivateInGroup: false },
    // 私聊上下文共享（issue #14）：默认关，保持每个私聊各自的历史/交接。
    // 打开后只在**读取**侧把最近私聊消息与交接合并；写入、发送目标、群聊都不变。
    privateSharedContext: false,
    // 群聊与私聊共用最近上下文（issue #14 第二项）：默认关。打开后只在读取侧把群聊/私聊
    // 的最近消息与交接合并，消息标明来源；写入、发送目标、长记忆可见性都不变。
    crossScopeSharedContext: false
  },
  // 长期语义记忆：独立服务 + 向量库，默认关闭且先走 shadow，不改变既有 MemoryStore 行为。
  livingMemory: structuredClone(LIVING_MEMORY_DEFAULTS),
  // 技能包（Skill Pack）：只读 Markdown 流程 + 工具白名单，不执行第三方代码。
  // enabled=false 时不注册 skill_list / skill_use，也不读技能目录。
  skills: {
    enabled: false,
    enabledIds: [],
    perChat: {},
    // 官方技能索引；留空 = 不显示市场。索引只提供元数据与文件哈希，安装时逐文件校验。
    indexUrl: 'https://raw.githubusercontent.com/sakurawwwxh/qq-agent-skills/main/index.json',
    // 自建/局域网索引只在管理员显式打开时允许；默认仍然只访问公网地址。
    allowPrivateIndex: false
  },
  // 省 Token 模式：只给"可控项"夹上限（上下文档位条数、单次运行轮数与预算、
  // 交接/印象注入字符数、提示词里的表情清单条数），不改写上面那些用户填的值。
  // off = 完全按用户设置；balanced = 省；aggressive = 很省。见 src/core/token-saver.js
  tokenSaver: {
    mode: 'off'
  },
  // Linux Web 控制台
  server: {
    port: 3210,
    host: '127.0.0.1',
    strictPort: true,
    token: '',                // 留空 = 只监听 127.0.0.1
    // 反代（nginx/宝塔）地址白名单：只有 TCP 对端命中这里时，才采信
    // x-forwarded-for/x-real-ip 作为登录限流键；空数组 = 不信任任何转发头。
    trustedProxies: [],
    // 同一数据目录只允许一个实例；陈旧 pid 会自动接管（<DATA_DIR>/.server.lock）。
    singleInstanceLock: true
  },
  ui: {
    // ── 外观（2026-10-08 v3，七轴）────────────────────────────────────────────
    // 主题：'dark' | 'light' | 'system'（system = 跟随系统偏好）。
    // 前端以 localStorage 为准做到即时生效，这里只是跨设备/重装后保留用。
    // 默认浅色（2026-10-19：项目默认外观 = 浅色 + 液态玻璃）。
    theme: 'light',
    darkIntensity: 'soft',    // 深色强度：soft | oled（纯黑）
    scheme: 'default',        // 表面色板：default | slate | nord | forest | rose
    accentPreset: 'indigo',   // 强调色预设 id（见 ui/core/appearance.js 的 ACCENTS）
    accent: '',               // 自定义强调色（#rrggbb）；非空时压过预设
    accentScope: 'global',    // 强调色作用范围：global | sidebar
    sidebarStyle: 'follow',   // 侧栏底色：follow | panel | accent
    // 侧栏是不是"悬停展开的图标条"：false = 鼠标移开收成 64px 图标条、移上去自动展开（参照控制台的默认），
    // true = 常驻展开。与参照实现同名同义（它的 appearance.sidebarPinned）。
    sidebarPinned: false,
    background: 'none',       // 整页背景：none | solid | gradient
    // 材质：off | frost | liquid | acrylic | outline。默认液态玻璃（2026-10-19）；
    // 与 ui/core/appearance.js 的 DEFAULTS.glass 同一口径，未存过的配置按这里走。
    glass: 'liquid',
    bgColor: '#0b1220',
    bgFrom: '#4c8dff',
    bgTo: '#a78bfa',
    bgAngle: 135,
    font: 'default',          // 界面字体：default | rounded | serif
    radius: 1,                // 圆角倍率（0.6 / 1 / 1.2 / 1.45 四档）
    zoom: 1,                  // 界面缩放 0.8~1.3
    density: 'cozy',          // 显示密度：cozy | compact | roomy
    tweaks: {},               // 主题微调：白名单 CSS 变量 → 颜色（未设的保持色板默认）
    showBadges: true,         // 顶栏显示连接/用量徽章
    showTopbarTheme: true,    // 顶栏显示主题切换按钮
    reduceMotion: false,      // 减弱动效
    noMotion: false,          // 关闭全部动效
    contrast: 'normal',       // 对比度：normal | high
    // ── 其它界面项 ─────────────────────────────────────────────────────────
    showVision: true,         // 模型目录显示图片输入能力徽标
    refreshMs: 15000          // 界面轮询间隔
  },
  magpie: { ...MAGPIE_DEFAULTS },
  maibot: {
    heartflow: {
      enabled: true,
      driftEnabled: false,
      driftLevel: 'active',
      anchorPolicy: 'balanced',
      reactionStyle: 'natural'
    },
    factVerifier: {
      enabled: true
    }
  }
};
