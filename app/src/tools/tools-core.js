// 原生工具集（OpenAI function calling 格式）。
// 与原版 MCP 工具的关键区别：每个工具自动绑定本次运行对应的会话（chatKey），
// 不再需要 key/token 参数 —— 模型物理上无法把消息发到别的群/私聊，安全性反而更强。
//
// 工具命名去掉了 qq_ 前缀（更短，省 token）。

import { adminToolDefs } from '../admin/tools.js';
import { getConfig } from '../core/config.js';
import { platformToolAllowed } from '../core/platform-gates.js';
import { safeSlice } from '../core/util.js';
import { getSkillRegistry } from '../skills/registry.js';
import { buildSocialToolDefs } from '../social/social-tools.js';
import { lookupMemeWiki } from './meme-wiki.js';
import { moderationToolAllowed } from './moderation-auth.js';
import { muteToolDefs } from './mute.js';
import { accountToolDefs } from './tool-account.js';
import { err, ok, parseToolArguments, trackDirectWrite } from './tool-common.js';
import { feedToolDefs } from './tool-feed.js';
import { fileToolDefs } from './tool-files.js';
import { historyToolDefs } from './tool-history.js';
import { guardMediaTool } from './guard-media-tool.js';
import { mediaToolDefs } from './tool-media.js';
import { memoryToolDefs } from './tool-memory.js';
import { messagingToolDefs } from './tool-messaging.js';
import { moderationToolDefs } from './tool-moderation.js';
import { reminderToolDefs } from './tool-reminders.js';
import { searchToolDefs } from './tool-search.js';

export {
  PLATFORM_DEFAULT_OFF, PLATFORM_GATE_KEYS, PLATFORM_GATE_LABELS, PLATFORM_QUOTA_DEFAULTS,
  PLATFORM_QUOTA_KEYS, PLATFORM_TOOL_GATES, platformGateAllowed, platformGroupIdOf,
  platformQuotaLimit, platformToolAllowed
} from '../core/platform-gates.js';
export { resetImageQuotaForTest, resetPlatformQuotasForTest, platformQuotaUsage } from './tool-quotas.js';
export { sanitizeDeep } from './tool-common.js';
export { normalizeMid } from './message-target.js';
export { toVisionDataUrl, downloadImageAsDataUrl, downloadVideoAsFrameStrip } from '../llm/gemini-media-inline.js';

export function buildToolDefs({ kind = '', chatId = '', cfg = getConfig(), lookupWiki = lookupMemeWiki } = {}) {
  const defs = [
    ...adminToolDefs({ kind, chatId, cfg }),
    ...muteToolDefs({ cfg, kind, trackDirectWrite }),
    ...buildSocialToolDefs(),
    ...messagingToolDefs(),
    ...accountToolDefs(),
    ...fileToolDefs(),
    ...feedToolDefs(),
    ...moderationToolDefs(),
    ...historyToolDefs(),
    ...reminderToolDefs(),
    ...mediaToolDefs(),
    ...memoryToolDefs(),
    ...searchToolDefs({ lookupWiki }),
    {
      name: 'finish',
      description: '明确结束本次处理，并把下一次新会话需要的工作状态交接下去。可以和本轮其它已经成功的工具放在同一批；但同批前置工具有失败时 finish 会被拒绝（先看错误再决定），finish 成功后同批后续工具不会执行。summary 写本轮结论；话题还会继续时补充 topic/hypotheses/evidence/facts/decisions/rejectedDirections/openQuestions/nextStep。只写简洁、可检查的状态，不写逐步隐藏思维。话题已经完成且旧交接不再有用时设 clearHandoff=true。不调用也可以，直接结束文本输出同样代表结束。',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: '本轮结论或不回复的原因（不会发送到 QQ）' },
          topic: { type: 'string', description: '仍在继续的当前话题；没有持续话题可省略' },
          hypotheses: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 6,
            description: '尚未确认、下一轮仍需验证的工作假设'
          },
          evidence: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 8,
            description: '支持或反驳假设的关键观察、消息或工具结果'
          },
          facts: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 8,
            description: '后续处理必须知道的已确认事实，不要写猜测'
          },
          decisions: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 6,
            description: '已经作出的决定'
          },
          rejectedDirections: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 6,
            description: '已经验证无效、不应在下一轮重复尝试的方向'
          },
          openQuestions: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 6,
            description: '仍未解决、需要后续消息确认的问题'
          },
          nextStep: { type: 'string', description: '下次继续时准备做什么或等待什么' },
          threadDisposition: {
            type: 'string',
            enum: ['active', 'listening', 'close'],
            description: '生命周期建议：active=仍在积极推进，listening=暂时沉默等待，close=话题已结束'
          },
          ttlMinutes: {
            type: 'integer',
            minimum: 5,
            maximum: 10080,
            description: '交接状态有效分钟数，默认使用管理端配置'
          },
          clearHandoff: {
            type: 'boolean',
            description: '当前话题已完成时设为 true，清除旧交接状态'
          }
        },
        required: []
      },
      async execute(ctx, args) {
        const rawSummary = safeSlice(String(args.summary ?? '').replace(/\s+/g, ' ').trim(), 300);
        const summary = rawSummary || (ctx.session?.visibleReply ? '已完成本轮回复' : '安静旁观');
        const draft = { summary };
        for (const key of [
          'topic', 'hypotheses', 'evidence', 'facts', 'decisions',
          'rejectedDirections', 'openQuestions', 'nextStep',
          'threadDisposition', 'ttlMinutes', 'clearHandoff'
        ]) {
          if (Object.hasOwn(args, key)) draft[key] = args[key];
        }
        ctx.session.finishReason = summary;
        // 交接总开关关闭时不再生成工作状态（否则 lifecycle 检查点仍会把它带上，
        // 控制台的开关就变成半生效）。
        const handoffEnabled = getConfig().memory?.handoffEnabled !== false;
        if (handoffEnabled) ctx.session.handoffDraft = draft;
        else delete ctx.session.handoffDraft;
        ctx.session.threadDisposition = ['active', 'listening', 'close'].includes(args.threadDisposition)
          ? args.threadDisposition
          : null;
        return ok({ finished: true, handoffPending: handoffEnabled });
      }
    }
  ];

  // Skill Pack：只读流程 + 工具白名单。全局开关关闭时连工具定义都不注册。
  if (getConfig().skills?.enabled === true) {
    const registry = getSkillRegistry();
    if (registry.list().length) {
      defs.push(
        {
          name: 'skill_list',
          description: '列出当前会话可用的技能。用户要求“按流程/按方法”分析、总结或处理时，先调用它看有哪些技能。技能只收窄工具，不改变安全规则。',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          async execute(ctx) {
            const skills = registry.enabledForChat(ctx.chatKey).map((skill) => ({
              id: skill.id,
              name: skill.name,
              description: skill.description,
              allowedTools: skill.allowedTools
            }));
            if (skills.length) ctx.pendingSkillUse = true;
            return ok({
              skills,
              note: skills.length
                ? '选一个技能后先调用 skill_use，再调用技能里的其他工具；本轮就只能使用该技能声明的工具。'
                : '当前会话没有启用任何技能。'
            });
          }
        },
        {
          name: 'skill_use',
          description: '启用一个技能，返回该技能的工作流程。调用技能里的其他工具之前必须先调用它；启用后本轮只能使用技能声明的工具（finish、skill_list、skill_use 始终允许）。不要用它绕过安全规则或调用未声明的工具。',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'skill_list 返回的技能 id' }
            },
            required: ['id'],
            additionalProperties: false
          },
          async execute(ctx, args) {
            const id = String(args?.id ?? '').trim();
            const skill = registry.get(id);
            if (!skill) return err('找不到这个技能，先用 skill_list 查看可用 id', { reportIncident: false });
            if (!registry.isEnabled(ctx.chatKey, id)) {
              return err(`技能「${id}」没有在这个会话启用，不能使用`, { reportIncident: false });
            }
            ctx.pendingSkillUse = false;
            ctx.activeSkill = {
              id: skill.id,
              name: skill.name,
              allowedTools: new Set([...skill.allowedTools, 'finish', 'skill_list', 'skill_use'])
            };
            return ok({
              skill: { id: skill.id, name: skill.name, description: skill.description },
              instructions: registry.render(id, ctx.chatKey),
              note: '按技能流程执行；本轮只能调用技能允许的工具，finish 始终允许。'
            });
          }
        }
      );
    }
  }
  return defs.map(guardMediaTool);
}

/** 转成 OpenAI tools 参数格式。 */
export function toOpenAiTools(defs) {
  return defs.map((d) => ({
    type: 'function',
    function: {
      name: d.name,
      description: d.description,
      parameters: d.parameters
    }
  }));
}

/** 找到并执行一个工具调用。返回 { content, isError }，content 为 string 或 parts 数组。 */
export async function executeTool(defs, ctx, name, argsJson) {
  const def = defs.find((d) => d.name === name);
  if (!def) return { content: `错误：未知工具 ${name}`, isError: true };
  // 工具表是这一轮开始时按配置筛出来的；执行前必须再判一次。否则管理员在运行中
  // 关闭群管理/平台写入，已经注入给模型的工具仍会落盘（最长可拖到整轮超时）。
  if (def.feature === 'moderation') {
    const gate = moderationToolAllowed(name, ctx);
    if (gate) return { content: `错误：${gate}`, isError: true, reportIncident: false };
  }
  // send_private_file 自己会返回带 errorCode 的安全回执，交给它处理，别在这里改成泛化错误。
  const gateName = name === 'read_file' && String(ctx?.chatKey || '').startsWith('group:') ? 'group_file_url' : name;
  if (name !== 'send_private_file' && !platformToolAllowed(gateName, getConfig().platform, ctx.chatKey)) {
    return { content: '错误：这个平台能力已被管理员关闭', isError: true, reportIncident: false };
  }
  const raw = argsJson ?? '{}';
  const parsed = parseToolArguments(name, raw);
  if (parsed.error) {
    return {
      content: `错误：工具 ${name} 的参数不是合法 JSON：${safeSlice(String(raw), 200)}`
        + '。请重新调用：字符串值必须放在双引号内，字符串里的双引号必须转义；不要重复已经成功的外部操作。',
      isError: true,
      errorCode: 'INVALID_TOOL_ARGUMENTS',
      reportIncident: false
    };
  }
  const args = parsed.args ?? {};
  try {
    ctx.signal?.throwIfAborted();
    ctx.assertProjection?.();
    const task = def.execute(ctx, args ?? {});
    const result = !ctx.signal
      ? await task
      : await new Promise((resolve, reject) => {
          const abort = () => reject(ctx.signal.reason || new Error('Run cancelled'));
          ctx.signal.addEventListener('abort', abort, { once: true });
          if (ctx.signal.aborted) abort();
          Promise.resolve(task).then(resolve, reject)
            .finally(() => ctx.signal.removeEventListener('abort', abort));
        });
    return {
      ...(result || {}),
      parsedArgs: args,
      ...(parsed.repaired ? { argumentsRepaired: true } : {})
    };
  } catch (error) {
    return { content: `错误：${error?.message ?? error}`, isError: true };
  }
}
