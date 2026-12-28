import { getConfig } from '../core/config.js';
import { addUsage, cachedTokensOfUsage, emptyUsage } from '../llm/llm.js';
import { assertTimeAllowed } from '../core/time-gate.js';
import {
  buildQzoneInteractionPrompt,
  qzoneInteractionPersonaHash,
  QZONE_INTERACTION_PROMPT_VERSION
} from '../llm/qzone-interaction-prompt.js';
import { buildQzoneMultimodalUserContent, sanitizeQzoneMessagesForSession } from '../llm/qzone-vision.js';
import { visionEnabled } from '../llm/vision-scan.js';
import { resolveToolCalls } from '../tools/inline-tools.js';
import { interactionError } from './qzone-interactions-policy.js';
import { openAiTools, actionCounts, sanitizePlan } from './qzone-interactions-plan.js';
import { submitToolDef } from './qzone-interactions-batch.js';

export async function decide(manager, batch, cfg, session, signal) {
  const root = getConfig();
  const systemPrompt = buildQzoneInteractionPrompt(root.persona, { accountNickname: manager.onebot?.selfNickname || '' });
  const defs = [submitToolDef(batch.feeds, batch.replies, cfg)];
  const tools = openAiTools(defs);
  const authorUins = [
    ...batch.feeds.map((item) => item?.state?.post?.uin),
    ...batch.replies.map((item) => item?.state?.comment?.uin)
  ].filter(Boolean);
  const acquaintanceBrief = manager.socialTopology?.buildQzoneAcquaintanceBrief({
    uins: authorUins,
    memory: manager.memory
  }) || '';
  const userPrompt = [
    '以下条目是本轮能够放入上下文的全部未阅览项目，已按优先级和时间从新到旧排列。',
    `本轮最多点赞 ${cfg.maxLikesPerRun} 条、评论 ${cfg.maxCommentsPerRun} 条、回复 ${cfg.maxRepliesPerRun} 条。`,
    ...(acquaintanceBrief ? [acquaintanceBrief] : []),
    '【好友动态】',
    JSON.stringify(batch.feeds.map((item) => ({ id: item.id, ...item.data }))),
    '【待回复评论】',
    JSON.stringify(batch.replies.map((item) => ({ id: item.id, ...item.data })))
  ].join('\n\n');
  const multimodalUser = await buildQzoneMultimodalUserContent({
    userPrompt,
    feeds: batch.feeds,
    visionEnabled: visionEnabled(root),
    signal
  });
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: multimodalUser.content }
  ];
  const usage = emptyUsage();
  let finalPlan = null;
  if (session) {
    session.systemPrompt = systemPrompt;
    session.userPrompt = userPrompt;
    session.promptLayout = QZONE_INTERACTION_PROMPT_VERSION;
    session.promptChars = systemPrompt.length + userPrompt.length;
    session.inputTools = structuredClone(tools);
    session.inputRequestOptions = { toolChoice: 'auto', temperature: 1 };
    manager.sessions.update(session.id);
  }
  for (let round = 0; round < cfg.maxDecisionRounds && !finalPlan; round++) {
    signal.throwIfAborted();
    assertTimeAllowed('');
    if (session) {
      session.inputRound = round + 1;
      session.inputMessages = sanitizeQzoneMessagesForSession(messages);
      session.inputPayloadChars = JSON.stringify({ messages, tools }).length;
      session.activity = '正在阅览空间动态…';
      manager.sessions.update(session.id);
    }
    const response = await manager.complete({
      messages,
      tools,
      // DeepSeek thinking mode rejects named/required tool choices.
      // The prompt and finalPlan validation still require this sole submit tool.
      toolChoice: 'auto',
      temperature: 1,
      purpose: 'qzone',   // 空间互动决策 = 独立社交分流（Carbon 均衡池）
      signal,
      cacheKey: `qq-agent:qzone-interactions:${qzoneInteractionPersonaHash(root.persona).slice(0, 24)}`
    });
    addUsage(usage, response.usage);
    usage.calls += 1;
    const message = response.message || {};
    const assistant = {
      role: 'assistant',
      content: typeof message.content === 'string' ? message.content : null,
      ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
      ...(resolveToolCalls(message).length ? { tool_calls: resolveToolCalls(message) } : {})
    };
    messages.push(assistant);
    if (session) {
      session.messages.push({ ...structuredClone(assistant), raw: response.raw ?? null });
      session.model = response.model || session.model;
      session.rounds = round + 1;
      session.usage = { ...usage };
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
    const calls = resolveToolCalls(message);
    if (!calls.length) {
      messages.push({
        role: 'user',
        content: '必须调用 submit_qzone_interactions，不能只输出文本。'
      });
      continue;
    }
    for (const call of calls) {
      const name = String(call?.function?.name || '');
      let args = null;
      let result = '';
      let isError = false;
      if (name !== 'submit_qzone_interactions') {
        result = `错误：未知工具 ${name || '(空名称)'}`;
        isError = true;
      } else if (finalPlan) {
        result = '错误：本轮已经提交过有效决定';
        isError = true;
      } else {
        try {
          args = JSON.parse(String(call?.function?.arguments || '{}'));
          finalPlan = sanitizePlan(args, batch, cfg);
          result = JSON.stringify({ accepted: true, counts: actionCounts(finalPlan) });
        } catch (error) {
          result = `错误：${error instanceof SyntaxError
            ? '工具参数不是合法 JSON，请修正后重新提交'
            : error.message}`;
          isError = true;
        }
      }
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name,
        content: result
      });
      if (session) {
        session.messages.push({
          toolCall: {
            name,
            args,
            result,
            isError
          }
        });
      }
    }
    if (session) {
      session.activity = '';
      manager.sessions.update(session.id);
      manager.emit('session-update', { sessionId: session.id });
    }
  }
  if (!finalPlan) throw interactionError(
    'QZONE_INTERACTION_DECISION_INVALID',
    '模型未在轮次预算内提交有效互动决定',
    422
  );
  return { plan: finalPlan, usage, model: session?.model || root.api?.model || '' };
}
