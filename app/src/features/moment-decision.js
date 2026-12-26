import { dailyWriterRequest, dailyWriterView } from '../core/daily-writer.js';
import { getConfig } from '../core/config.js';
import { assertTimeAllowed } from '../core/time-gate.js';
import { formatFullTime, sanitizeUserText } from '../core/util.js';
import { addUsage, cachedTokensOfUsage, emptyUsage } from '../llm/llm.js';
import { MOMENT_PROMPT_VERSION, buildMomentSystemPrompt, momentPersonaHash } from '../llm/moment-prompt.js';
import {
  buildDailyMomentUserPrompt, collectRecentEmotionalMoments, pickLifeFeedIdeas, pickMomentFormat, pickMomentMood,
  resolvePersonaInterests, stanzaTemplateReason, summarizeRecentPostsForPrompt
} from '../llm/moment-style.js';
import { createMomentCaptureBilibiliToolDef } from '../social/media-snapshot.js';
import { resolveToolCalls } from '../tools/inline-tools.js';
import { cleanText, momentError, redactPublicContent } from './moment-content.js';
import { loadImageCandidate, loadPersonaInterests } from './moment-snapshot.js';

function openAiTools(defs) {
  return defs.map((def) => ({
    type: 'function',
    function: {
      name: def.name,
      description: def.description,
      parameters: def.parameters
    }
  }));
}

function auditMessages(messages) {
  return structuredClone(messages).map((message) => {
    if (!Array.isArray(message?.content)) return message;
    message.content = message.content.map((part) => {
      const url = String(part?.image_url?.url || '');
      if (part?.type !== 'image_url' || !url.startsWith('data:')) return part;
      return {
        ...part,
        image_url: {
          ...part.image_url,
          url: `[inline image omitted from audit snapshot; ${url.length} chars]`
        }
      };
    });
    return message;
  });
}

/**
 * self 查重：与最近已发动态的相似度（字符 4-gram Jaccard）。过近 = 换汤不换药，
 * 拒一次让模型换角度重写；没有历史或历史很短时直接放行。
 */
export function similarityReason(text, previous = []) {
  const t = String(text || '').replace(/\s+/g, '');
  if (t.length < 12 || !Array.isArray(previous) || !previous.length) return '';
  const grams = (str) => {
    const set = new Set();
    for (let i = 0; i <= str.length - 4; i += 1) set.add(str.slice(i, i + 4));
    return set;
  };
  const mine = grams(t);
  for (const prev of previous) {
    const text = String(prev || '').replace(/\s+/g, '');
    if (text.length < 12) continue;
    const theirs = grams(text);
    if (!theirs.size) continue;
    let hit = 0;
    for (const g of mine) if (theirs.has(g)) hit += 1;
    if (hit / Math.max(1, Math.min(mine.size, theirs.size)) > 0.45) {
      return '与最近发过的动态太像（大段同样的表达）';
    }
  }
  return '';
}

export function fabricationReason(text) {
  const t = String(text || '');
  if (!t.trim()) return '';
  const action = /(今天|刚|刚刚|上午|下午|晚上|昨天|上周|周末)[^。！？\n]{0,12}?(去|到)了|我(今天|刚|刚刚)[^。！？\n]{0,10}?(吃了|买了|看了|见了|遇到|拿到|做了)|我刚(吃完|到家|下班|跑完)/;
  if (action.test(t)) return '断言了现实行动（去了/吃了/买了这类“我做过”的现场）';
  return '';
}

export function dayRecapReason(text) {
  const t = String(text || '');
  if (!t.trim()) return '';
  // 「N 点」类时间点：裸的「一点」不算（快一点 / 简单一点 / 差一点 / 多留一点 都是口语，
  // 一篇正常动态里出现三次很常见）；带时间前缀的（下午一点）才算。
  // 比较前先把"时间前缀"归一掉：同一个时刻写成「凌晨三点」+「三点」+「三点」时，那本是
  // 同一件事说了三遍，原来会被算成"两种写法"而误判成时间线（2026-10-14 复审）。
  // 后缀 `(?!式)` 放行「三点式支架 / 五点式安全带」这类不含时间的用法。
  // 阿拉伯数字也收（3点起床 / 5点跑步）：提示词的反例是中文数字，模型混用时闸门不能等于不存在。
  const clockPrefix = /^(?:凌晨|早上|上午|中午|下午|傍晚|晚上|半夜|清晨|夜里)/;
  const clockOf = (token) => token.replace(/\s+/g, '').replace(clockPrefix, '');
  const all = t.match(/(?:凌晨|早上|上午|中午|下午|傍晚|晚上|半夜|清晨|夜里)?\s*[零〇一二三四五六七八九十百两\d]{1,3}\s*点(?:半|整|\d{1,2}\s*分?)?(?!式)/g) || [];
  // 只滤掉口语里的**裸「一点」**（快一点 / 简单一点 / 差一点 / 多留一点，一篇正常动态出现三次很常见）；
  // 「一点半/一点整」是真时间，不能一起滤掉，否则"一点半、三点、五点"这种时间线会漏过去。
  const clocks = all.map(clockOf).filter((token) => !/^一点$/.test(token))
    .concat(t.match(/\d{1,2}\s*[:：]\s*\d{2}/g) || []);
  // 三处以上、且有至少两种写法，才算"按时间线讲当天"
  if (clocks.length >= 3 && new Set(clocks).size >= 2) {
    return '出现了三处以上具体时间点';
  }
  // 不写具体钟点、但按早中晚一路推进，同样是"我的一天"；线上 9/30 的样本就是这样漏过去的。
  const periods = t.match(/早上|上午|中午|下午|傍晚|晚上|夜里|凌晨/g) || [];
  if (periods.length >= 3) return '出现了从早到晚的时间段';
  if (/(今天群里|群里今天|一天下来|一整天|我的一天|从早到晚)/.test(t)) {
    return '出现了“今天群里/一天下来”这类日报口径';
  }
  // 统计口径：必须紧挨"次/回"这类计数才算（"一共就这点事""一共三个人搭话"不算）
  if (/(回我的?总共|总共\s*[^。！？\n]{0,6}?(?:次|回)|一共\s*[^。！？\n]{0,6}?(?:次|回)|全天最长|全天最短|一天里我)/.test(t)) {
    return '出现了“总共 / 全天最长”这类统计口径';
  }
  const counts = t.match(/(?:回了|报了|发了|念了|数了)\s*[零一二三四五六七八九十两\d]{1,3}\s*(?:次|回|句|条)/g) || [];
  if (counts.length >= 2) return '在两处数自己说了几次、别人回了几句';
  return '';
}

function sanitizeDecision(raw, snapshot, cfg, { allowRecap = false } = {}) {
  const fail = (message) => { throw momentError('MOMENT_DECISION_INVALID', message, 422); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('提交参数必须为 JSON 对象');
  const source = raw;
  if (!['publish', 'skip'].includes(source.decision)) fail('decision 必须为 publish 或 skip');
  if (typeof source.reason !== 'string' || !source.reason.trim()) fail('reason 必须填写一句非空的决定理由');
  if (typeof source.content !== 'string') fail('content 必须为字符串');
  if (source.decision === 'publish' && !source.content.trim()) fail('发布正文不能为空');
  if (source.decision === 'skip' && source.content.trim()) fail('skip 时正文应为空；要发布请使用 publish');
  if (!Array.isArray(source.imageIds) || source.imageIds.some((id) => typeof id !== 'string')) {
    fail('imageIds 必须为图片 ID 数组，不配图时填 []');
  }
  if (source.decision === 'skip' && source.imageIds.length) fail('skip 时 imageIds 应为空数组');
  if (source.imageIds.length > cfg.maxImages) fail(`配图不能超过 ${cfg.maxImages} 张`);
  if (!Array.isArray(source.groupSummaries)) fail('groupSummaries 必须为内部群摘要数组');
  const decision = source.decision;
  const knownGroups = new Map(snapshot.groups.map((group) => [group.chatKey, group]));
  const submitted = new Map();
  for (const item of source.groupSummaries) {
    const chatKey = String(item?.chatKey || '');
    if (!knownGroups.has(chatKey) || submitted.has(chatKey)) fail('群摘要包含未知或重复的 chatKey');
    if (typeof item?.summary !== 'string' || !item.summary.trim()) fail('每个群的 summary 必须非空');
    submitted.set(chatKey, cleanText(item.summary, 500));
  }
  if (submitted.size !== knownGroups.size) fail('请为材料中的每个群提交一条内部摘要');
  const groupSummaries = snapshot.groups.map((group) => ({
    chatKey: group.chatKey,
    groupName: group.groupName,
    summary: submitted.get(group.chatKey)
  }));
  const knownImages = new Set(snapshot.imageCandidates.map((image) => image.id));
  if (source.imageIds.some((id) => !knownImages.has(id))) fail('只能选择本次候选图片 ID');
  if (!cfg.allowImages && source.imageIds.length) fail('配图已关闭，请使用空 imageIds');
  const imageIds = [...new Set(source.imageIds)];
  const content = decision === 'publish' ? redactPublicContent(source.content, snapshot) : '';
  if (decision === 'publish' && snapshot.source === 'self') {
    const fabricated = fabricationReason(content);
    if (fabricated) {
      const error = momentError('MOMENT_DECISION_INVALID',
        `正文${fabricated}，但今天没有任何现实素材。改成观点、感受或打算（“想吃”“想去”），不要写成已经发生的事。`, 422);
      error.fabricationRejected = true;
      throw error;
    }
  }
  if (decision === 'publish' && snapshot.source === 'self') {
    const dup = similarityReason(content, (snapshot.recentPublished || []));
    if (dup) {
      const error = momentError('MOMENT_DECISION_INVALID',
        `正文${dup}。换个角度重写：换一个话题或换一种说法，不要沿用上次的大段表达。`, 422);
      error.duplicateRejected = true;
      throw error;
    }
  }
  if (decision === 'publish' && !allowRecap) {
    const recap = dayRecapReason(content);
    if (recap) {
      const error = momentError('MOMENT_DECISION_INVALID',
        `正文${recap}，读起来像在给当天做纪要。请压成一件事重写：不排时间线、不做统计、不逐条引用群友，只写你此刻最想说的那一点，其余素材丢掉。`, 422);
      error.recapRejected = true;
      throw error;
    }
    const stanza = stanzaTemplateReason(content);
    if (stanza) {
      const error = momentError('MOMENT_DECISION_INVALID', `正文${stanza}，像模板 AI 分行小作文。请改用真人随手发 QQ 空间的口吻重写（单行短句或自然连贯短段，不逐句回车、不用「……」开头转折）。`, 422);
      error.recapRejected = true;
      throw error;
    }
  }
  return {
    decision,
    reason: cleanText(source.reason, 500),
    content,
    imageIds: cfg.allowImages ? imageIds : [],
    groupSummaries
  };
}

async function decideMoment(manager, snapshot, cfg, session, signal) {
  const rootConfig = getConfig();
  const view = dailyWriterView(rootConfig);
  const writer = dailyWriterRequest(view);
  const mood = pickMomentMood(manager.random);
  const fmt = pickMomentFormat(manager.random);
  const systemPrompt = buildMomentSystemPrompt(rootConfig.persona, { accountNickname: manager.onebot?.selfNickname || '' });
  const personaHash = momentPersonaHash(rootConfig.persona, manager.onebot?.selfNickname || '');
  const recentPosts = summarizeRecentPostsForPrompt(manager.state.records, 6);
  const groupsForPrompt = snapshot.groups.map(({ messages, ...group }) => group);
  const source = snapshot.source === 'self' ? 'self' : (snapshot.source === 'mixed' ? 'mixed' : 'group');
  const interests = resolvePersonaInterests(rootConfig.persona, loadPersonaInterests());
  const lifeFeedIdeas = source !== 'group' && rootConfig.dailyMoments?.useLifeFeed === true
    ? pickLifeFeedIdeas(manager.getLifeFeed?.()?.status?.().candidates || [], recentPosts, manager.random, 4) : [];
  const emotionalMoments = collectRecentEmotionalMoments(manager.dataDir, { now: manager.now() });
  const userPrompt = buildDailyMomentUserPrompt({
    nowText: formatFullTime(manager.now()), dayKey: snapshot.dayKey, source, mood, fmt,
    maxResearchCalls: cfg.maxResearchCalls, maxImages: cfg.maxImages, recentPosts, interests,
    lifeFeedIdeas, emotionalMoments, groupsForPrompt, snapshotGroups: snapshot.groups,
    momentCandidates: snapshot.momentCandidates, imageCandidates: snapshot.imageCandidates,
    webSearchEnabled: rootConfig.webSearch?.enabled !== false
  });
  const context = {
    snapshot,
    cfg,
    signal,
    researchCalls: 0,
    researchSources: [],
    inspectedImages: new Set(),
    visionEnabled: rootConfig.api?.vision !== false,
    searchEnabled: rootConfig.webSearch?.enabled !== false,
    finalDecision: null,
    recapRetryUsed: false,    // 「纪事体」只强制重写一次，见 dayRecapReason
    extraRounds: 0            // 退回重写给的那一轮预算：不能让重写落在最后一轮上，否则当天直接失败
  };
  const defs = buildMomentTools(manager, context);
  const tools = openAiTools(defs);
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ];
  const usage = emptyUsage();
  let model = view.model;
  let finalDecision = null;

  if (session) {
    session.systemPrompt = systemPrompt;
    session.userPrompt = userPrompt;
    session.promptChars = systemPrompt.length + userPrompt.length;
    session.promptLayout = MOMENT_PROMPT_VERSION;
    session.inputTools = structuredClone(tools);
    session.inputRequestOptions = { toolChoice: 'auto', temperature: 1 };
    manager.sessions.update(session.id);
    manager.emit('session-update', { sessionId: session.id });
  }

  for (let round = 0; round < cfg.maxRounds + (context.extraRounds || 0) && !finalDecision; round++) {
    signal.throwIfAborted();
    assertTimeAllowed();
    // DeepSeek thinking mode rejects named/required tool choices, including
    // on the final retry. Validation below still requires an explicit submit.
    const toolChoice = 'auto';
    if (session) {
      session.inputRequestOptions.toolChoice = toolChoice;
      session.inputRound = round + 1;
      session.inputPayloadChars = JSON.stringify({ messages, tools }).length;
      session.inputMessages = auditMessages(messages);
      session.activity = '正在整理每日动态…';
      manager.sessions.update(session.id);
      manager.emit('session-update', { sessionId: session.id });
    }
    const response = await manager.complete({
      messages,
      tools,
      toolChoice,
      temperature: 1,
      ...(writer ? { dailyWriter: writer } : {}),
      purpose: 'write',   // 每日动态（说说）= 写作类任务
      signal,
      cacheKey: `qq-agent:daily-moments:${personaHash.slice(0, 24)}`
    });
    model = response.model || model;
    addUsage(usage, response.usage);
    usage.calls += 1;
    if (session) {
      session.usage = { ...usage };
      session.model = model;
      session.rounds = round + 1;
      session.callUsage ||= [];
      const promptTokens = Number(response.usage?.prompt_tokens) || 0;
      const cachedTokens = Math.min(promptTokens, cachedTokensOfUsage(response.usage));
      session.callUsage.push({
        round: round + 1,
        promptTokens,
        cachedTokens,
        cacheHitRate: promptTokens ? cachedTokens / promptTokens : 0,
        completionTokens: Number(response.usage?.completion_tokens) || 0,
        totalTokens: Number(response.usage?.total_tokens) || 0
      });
    }
    const message = response.message || {};
    const assistant = {
      role: 'assistant',
      content: typeof message.content === 'string' ? message.content : (message.content ?? null),
      ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
      ...(resolveToolCalls(message).length ? { tool_calls: resolveToolCalls(message) } : {})
    };
    messages.push(assistant);
    if (session) {
      session.messages.push({ ...structuredClone(assistant), raw: response.raw ?? null });
      session.activity = '';
      manager.sessions.update(session.id);
      manager.emit('session-update', { sessionId: session.id });
    }
    const calls = resolveToolCalls(message);
    if (!calls.length) {
      messages.push({
        role: 'user',
        content: '请继续，最终必须调用 submit_daily_moment 明确 publish 或 skip。'
      });
      continue;
    }

    const toolMessages = [];
    const imageMessages = [];
    for (const call of calls) {
      signal.throwIfAborted();
      assertTimeAllowed();
      const name = String(call?.function?.name || '');
      let args = null;
      let parseError = '';
      try {
        const raw = call?.function?.arguments;
        args = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected object');
      } catch {
        parseError = '工具参数不是合法 JSON 对象。请按工具 schema 重新提交，字符串内双引号必须转义；不要把正文或摘要包成未转义的引号。';
      }
      const def = defs.find((item) => item.name === name);
      let result;
      try {
        if (parseError) result = { content: `错误：${parseError}`, isError: true };
        else if (context.finalDecision) result = { content: '已有有效决定，忽略后续操作', isError: true };
        else result = def
            ? await def.execute(args)
            : { content: `错误：未知工具 ${name}，本任务不能使用群聊工具`, isError: true };
      } catch (error) {
        result = { content: `错误：${error?.message ?? error}`, isError: true };
      }
      let content = '';
      let images = [];
      if (Array.isArray(result.content)) {
        content = result.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
        images = result.content.filter((part) => part.type === 'image_url');
      } else {
        content = String(result.content ?? '');
      }
      toolMessages.push({
        role: 'tool',
        tool_call_id: call.id,
        name,
        content
      });
      if (images.length) {
        imageMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: `[系统：这是候选图片 ${args?.imageId || ''}，仅供判断是否适合作为说说配图]` },
            ...images
          ]
        });
      }
      if (session) {
        session.messages.push({
          toolCall: {
            name,
            args,
            result: content.slice(0, 2000),
            isError: Boolean(result.isError)
          }
        });
      }
    }
    messages.push(...toolMessages, ...imageMessages);
    finalDecision = context.finalDecision;
  }

  if (!finalDecision) throw momentError(
    'MOMENT_DECISION_INVALID', '模型未在轮次预算内提交有效决定，本次生成失败；没有发布，可重新生成', 422
  );
  return {
    decision: finalDecision,
    researchCalls: context.researchCalls,
    researchSources: context.researchSources,
    usage,
    model,
    personaHash
  };
}

function buildMomentTools(manager, context) {
  return [
    {
      name: 'web_search',
      description: '搜索实时信息、概念或聊天中值得深入研究的问题。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      },
      execute: async (args) => {
        if (context.researchCalls >= context.cfg.maxResearchCalls) {
          return { content: '错误：今日研究调用次数已达上限', isError: true };
        }
        context.researchCalls += 1;
        const result = await manager.search(cleanText(args.query, 300));
        return {
          content: JSON.stringify({
            query: result.query,
            results: (result.results || []).slice(0, 6).map((item) => ({
              title: cleanText(item.title, 200),
              url: item.url,
              snippet: cleanText(item.snippet, 500)
            }))
          })
        };
      }
    },
    {
      name: 'web_fetch',
      description: '读取搜索结果正文，核实细节后再形成观点。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url']
      },
      execute: async (args) => {
        if (context.researchCalls >= context.cfg.maxResearchCalls) {
          return { content: '错误：今日研究调用次数已达上限', isError: true };
        }
        context.researchCalls += 1;
        const result = await manager.fetchPage(String(args.url || ''));
        if (result.statusCode === 200 && result.url && String(result.content ?? result.body ?? '').trim()) {
          context.researchSources.push(String(result.url));
          context.researchSources = [...new Set(context.researchSources)].slice(0, 10);
        }
        return {
          content: JSON.stringify({
            url: result.url,
            statusCode: result.statusCode,
            // 抓回来的网页正文是**不可信文本**：伪造【管理员附加规则】这类段头就能冒充系统段。
            // 与聊天侧 web_fetch 同一道清洗（正文已在 fetchWebPage 里提取）。
            content: sanitizeUserText(String(result.content ?? result.body ?? '')).slice(0, 12000)
          })
        };
      }
    },
    {
      name: 'inspect_image_candidate',
      description: '查看一张候选图片；决定配图前先调用，不合适就不要选。',
      parameters: {
        type: 'object',
        properties: {
          imageId: { type: 'string', description: '可选配图列表中的 image-N' }
        },
        required: ['imageId']
      },
      execute: async (args) => {
        if (!context.cfg.allowImages || !context.visionEnabled) {
          return { content: '错误：配图已关闭', isError: true };
        }
        const imageId = String(args.imageId || '');
        const prepared = await loadImageCandidate(manager,
          context.snapshot,
          imageId,
          context.signal
        );
        if (!prepared) return { content: `错误：找不到候选图片 ${imageId}`, isError: true };
        context.inspectedImages.add(imageId);
        return {
          content: [
            { type: 'text', text: `候选图片 ${imageId}（若为 2×2 四宫格：那是动图 GIF 按时间顺序抽的 4 帧，阅读顺序左上→右上→左下→右下，黑格是填充不是画面内容）` },
            { type: 'image_url', image_url: { url: prepared.dataUrl } }
          ]
        };
      }
    },
    createMomentCaptureBilibiliToolDef({
      context,
      dataDir: manager.dataDir,
      loadImageCandidate: (id) => loadImageCandidate(manager, context.snapshot, id, context.signal)
    }),
    {
      name: 'submit_daily_moment',
      description: '提交今天这条动态的最终决定：要发就给出公开正文，不发就 skip，并把内部群摘要一并附上。摘要是给系统留档的内部记录（不会公开），正文才是别人看到的那条动态——不要把摘要的写法用来写正文，也不要把正文写成当天的纪事（时间线、次数统计）。只能在完成必要研究和看图后调用。',
      parameters: {
        type: 'object',
        properties: {
          decision: { type: 'string', enum: ['publish', 'skip'] },
          reason: { type: 'string', minLength: 1, description: '一句非空的决定理由，不输出推理过程' },
          content: { type: 'string', description: 'publish 时填写最终公开正文（就是别人看到的那条动态本身，不是群摘要/总结）；skip 时为字符串 ""' },
          imageIds: {
            type: 'array',
            items: { type: 'string' },
            maxItems: context.cfg.maxImages,
            description: '仅填写已成功查看的候选图 ID；不配图填 []'
          },
          groupSummaries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                chatKey: { type: 'string' },
                summary: { type: 'string', minLength: 1, description: '一至两句内部摘要（只给系统留档，不进公开正文），避免逐字引用带引号的长对话' }
              },
              required: ['chatKey', 'summary']
            }
          }
        },
        required: ['decision', 'reason', 'content', 'imageIds', 'groupSummaries']
      },
      execute: async (args) => {
        // 确定性的校验先做（图片没看过这种改一次就能过），别让风格闸门抢在前面多绕一轮。
        const requested = Array.isArray(args?.imageIds) ? args.imageIds : [];
        if (requested.some((imageId) => !context.inspectedImages.has(imageId))) {
          throw momentError('MOMENT_DECISION_INVALID', '所选图片尚未成功查看，请先看图，或使用空 imageIds', 422);
        }
        let decision;
        try {
          decision = sanitizeDecision(args, context.snapshot, context.cfg, { allowRecap: context.recapRetryUsed === true });
        } catch (error) {
          if (error?.recapRejected && !context.recapRetryUsed) {
            context.recapRetryUsed = true;
            context.extraRounds = 1;   // 给这次重写单独一轮，避免"提交正好落在最后一轮"时当天发布失败
          }
          throw error;
        }
        // 图片"看过没有"已经在上面（调 sanitizeDecision 之前）查过，这里不再重复。
        context.finalDecision = decision;
        return { content: JSON.stringify({ accepted: true, decision: context.finalDecision.decision }) };
      }
    }
  ].filter((def) => {
    if (def.name === 'web_search' || def.name === 'web_fetch') {
      return context.searchEnabled && context.cfg.maxResearchCalls > 0;
    }
    if (def.name === 'inspect_image_candidate') {
      return context.visionEnabled && context.cfg.allowImages && context.cfg.maxImages > 0;
    }
    return true;
  });
}

export {
  decideMoment
};
