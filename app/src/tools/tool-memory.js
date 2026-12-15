import { getConfig } from '../core/config.js';
import { verifyPersonImpression } from '../maibot/person-fact-verifier.js';
import { hasParticipant, memberHint } from './message-target.js';
import { modelVisible } from './message-visibility.js';
import { err, memoryQueryDescription, ok, sanitizeDeep, stripMemorySources } from './tool-common.js';

function memoryToolDefs() {
  return [
    {
      name: 'memory_append',
      description: '记一条对群友的长期印象（下次运行会自动看到）。只记"以后和这个人打交道时用得上"的稳定印象：他的身份/关系、说话风格、爱玩的梗、雷点、常聊话题、别踩的坑。太临时的事情不要记。只写可观察的事实与偏好，不写评价、不揣测动机（写"会反复问你人设"，别写"想掌控设定/扬言改人设/喜欢试探规则"）；写管理员本人的时候照事实记——他改人设、问人设、逗你玩都是本职，不是试探。userId 必须填对方的 QQ 号（不知道就先调 get_active_members / get_recent_messages 查）；target 填备注名/群名片/昵称，用于展示。',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: ['memberImpression'] },
          userId: { type: ['integer', 'string'], description: '对方 QQ 号（数字）' },
          target: { type: 'string', description: '对方名字（备注名/群名片/昵称）' },
          content: { type: 'string', description: '印象内容（≤120字，稳定、可跨多次聊天使用）' }
        },
        required: ['category', 'userId', 'content']
      },
      async execute(ctx, args) {
        const userId = String(args.userId ?? '').trim();
        if (!/^\d{1,15}$/.test(userId)) {
          return err(`userId 必须是数字 QQ 号（收到：${JSON.stringify(args.userId)}）。${memberHint(ctx)}`);
        }
        // 只给本会话确实出现过的人记印象：模型会编出或打错号码，那会永久生成一条挂在陌生人
        // 名下的印象（注入提示词、还会出现在控制台资产页），而这类错事后无法发现。
        // 私聊同样要查：私聊的"出现过"就是聊天对端本人（send_poke 私聊也只认对端）。
        // 要记对话里提到的第三方，写进 finish 的交接里，别挂在一个没有出处的号码名下。
        if (!hasParticipant(ctx, userId)) {
          const looksLikeMessageId = modelVisible(ctx.store?.findByMid?.(ctx.chatKey, userId));
          return err(`${userId} 不是当前会话中出现过的成员 QQ 号`
            + `${looksLikeMessageId ? '，它是消息 id；如需引用请改用 replyToMessageId' : ''}。${memberHint(ctx)}`);
        }
        const recentUserMessages = (typeof ctx.store?.recent === 'function'
          ? ctx.store.recent(ctx.chatKey, { limit: 40 })
          : []).filter((m) => m && String(m.senderId || '') === userId);
        const factCheck = verifyPersonImpression({
          content: String(args.content ?? ''),
          userId,
          recentUserMessages,
          enabled: getConfig()?.maibot?.factVerifier?.enabled !== false
        });
        if (!factCheck.ok) return err(`人物事实核验拦截（${factCheck.code}）：${factCheck.reason}`);
        const entry = ctx.memory.append(ctx.chatKey, 'memberImpression', String(args.content ?? ''), {
          userId,
          target: String(args.target ?? '').trim()
        });
        return ok({ saved: true, entry });
      }
    },
    {
      name: 'memory_query',
      description: memoryQueryDescription(),
      parameters: {
        type: 'object',
        properties: {
          timeline: { type: 'boolean', description: '查指定人物在当前会话的印象时间线和偏好变化，须传 userId，可用 query 按原文筛选' },
          query: { type: 'string', description: '可选：按关键词/短句找记忆，例如“上次说的那家面馆”“谁提过爬山”' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回条数，默认 8' },
          userId: { type: ['integer', 'string'], description: '可选：只看这个 QQ 号的印象' }
        }
      },
      async execute(ctx, args) {
        const query = String(args.query ?? '').trim();
        const userId = String(args.userId ?? '').trim();
        if (args.timeline === true) {
          if (!/^\d{1,20}$/.test(userId)) return err('查看时间线请指定一个人的 userId');
          if (!ctx.memory.hub?.timeline) return err('记忆时间线暂不可用');
          const limit = Math.min(20, Math.max(1, Math.trunc(Number(args.limit)) || 8));
          const page = ctx.memory.hub.timeline(ctx.chatKey, { userId, query: query.slice(0, 120), limit, forModel: true });
          return ok(sanitizeDeep({
            memberImpression: page.results.map(({ content, at, firstAt, change, target, related }) => {
              // 仅指向本次已经返回的印象，不附加未命中或超出条数限制的正文。
              const sameTopicAs = (related || []).map((event) => 1 + page.results.findIndex((r) =>
                r.at === event.at && r.content === event.content)).filter(Boolean);
              return {
                userId, target, content, lastObservedAt: at || null,
                ...(firstAt ? { firstObservedAt: firstAt } : {}), ...(change ? { change } : {}),
                ...(sameTopicAs.length ? { sameTopicAs } : {})
              };
            }),
            hasMore: page.hasMore,
            note: '仅含当前会话可见的人物印象，按最近观察倒序。explicit 表示原文明说变化，observed 仅表示记录不同。sameTopicAs 是同主题的条目序号，从 1 开始。勿推断原因或把观察时间当成发生时间。'
          }));
        }
        if (query) {
          const options = { limit: Math.max(1, Math.min(20, Number(args.limit) || 8)), userId };
          const found = ctx.memory.hub
            ? ctx.memory.hub.search(ctx.chatKey, query, { ...options, forModel: true })
            : ctx.memory.search(ctx.chatKey, query, options);
          const results = (found.results || []).map((entry) => ctx.memory.hub
            ? { userId: entry.userId, target: entry.target, content: entry.content, score: entry.score, lastObservedAt: entry.at,
                ...(entry.relation === 'different' ? { note: '与检索句中的说法不一致，请核对原文' } : {}) }
            : stripMemorySources(entry));
          return ok(sanitizeDeep({
            query,
            memberImpression: results,
            note: results.length
              ? `按相关度找到 ${results.length} 条；只返回当前会话可见的记忆。`
              : '没有找到相关记忆；可以换一个更具体的关键词/人名再试。'
          }));
        }
        const mem = ctx.memory.query(ctx.chatKey);
        // 条数上限：自动注入那条路径本来就有（每人 3 条 / 整块 6000 字符），工具口却整个丢了约束 ——
        // 200 个人的记忆一次就能吃掉大半轮 maxRunTokens，下一轮预算检查直接把本轮掐断，
        // 而且这是把跨会话私聊来源的记忆灌进群上下文的隐私面（2026-10-03 全量审查）。
        // 口径与 memory-global.js 一致：按最近观察排序截断；指定 userId 时给更高的单点上限。
        const MAX_ALL = 40;
        const MAX_ONE = 20;
        // 与 memory-global.js 的注入路径同一口径：缺 lastObservedAt 时回退 createdAt
        // （只读 lastObservedAt 会把老条目全排到末尾，与自动注入看到的顺序不一致）
        const recency = (e) => Number(e.lastObservedAt || e.createdAt || 0);
        const byRecency = (a, b) => recency(b) - recency(a);
        const list = userId
          ? mem.memberImpression.filter((e) => String(e.userId) === userId).sort(byRecency).slice(0, MAX_ONE)
          : [...mem.memberImpression].sort(byRecency).slice(0, MAX_ALL);
        // 印象是跨群共享的，但"来自哪个会话"不能交给模型：sourceChatKeys 里含 private:<QQ>，
        // 等于告诉模型"对方和机器人私聊过"。控制台的人物记忆页照旧能看来源。
        const total = userId
          ? mem.memberImpression.filter((e) => String(e.userId) === userId).length
          : mem.memberImpression.length;
        return ok(sanitizeDeep({
          memberImpression: list.map(stripMemorySources),
          note: total > list.length
            ? `共 ${total} 条，已按最近观察排序取前 ${list.length} 条；要看某人全部请传 userId`
            : `共 ${total} 条`
        }));
      }
    },
    {
      name: 'person_memory_lookup',
      feature: 'identityPilot',
      description: '按 QQ 号查询当前聊天对象/群成员的统一身份与人物记忆。适合想确认“这个人是不是以前在别处聊过”“我对他有什么印象”时主动调用。只返回当前会话可见的旧印象和跨会话聚合统计，不会泄露其他群或私聊原文。',
      parameters: {
        type: 'object',
        properties: {
          userId: {
            type: ['integer', 'string'],
            description: '要查询的数字 QQ 号；必须是当前私聊对象或当前群里出现过的成员'
          }
        },
        required: ['userId']
      },
      async execute(ctx, args) {
        const userId = String(args.userId ?? '').trim();
        if (!/^\d{1,15}$/.test(userId)) {
          return err(`userId 必须是数字 QQ 号（收到：${JSON.stringify(args.userId)}）。${memberHint(ctx)}`);
        }
        if (!ctx.identityPilot?.active) return err('统一 QQ 身份库当前不可用');
        const person = ctx.identityPilot.lookupPerson(userId, { chatKey: ctx.chatKey });
        if (!person) {
          return err('只能查询当前私聊对象或当前群中已经出现过的成员');
        }
        // 与工具描述一致：只给印象正文 + 跨会话计数，不给"来自哪个会话"。
        // 印象/称呼的原始材料是群聊内容：整树过一道段头弱化（形状不可控，走 JSON 往返）。
        const { memorySourceChatKeys, ...rest } = person;
        return ok(sanitizeDeep({
          ...rest,
          globalMemories: (person.globalMemories || []).map(stripMemorySources),
          currentContextMemories: (person.currentContextMemories || []).map(stripMemorySources)
        }));
      }
    },
    {
      name: 'friend_request_propose',
      feature: 'friendProposal',
      description: '由你自主判断是否把当前聊天对象或群成员列为“想主动添加好友”的候选，并请求管理员审批。不需要等用户或管理员要求；仅在你确实持续感兴趣、长期聊得频繁，或真心想以后继续互怼时偶尔触发。这不会直接发送好友申请，也不能替管理员批准。',
      parameters: {
        type: 'object',
        properties: {
          userId: {
            type: ['integer', 'string'],
            description: '候选人的数字 QQ 号；必须是当前私聊对象或当前群里出现过的成员'
          },
          reasonCode: {
            type: 'string',
            enum: ['interest', 'frequent', 'banter'],
            description: 'interest=对这个人感兴趣；frequent=聊得比较频繁；banter=想继续互怼'
          },
          reason: {
            type: 'string',
            description: '给管理员看的具体理由，必须基于真实互动，不能编造'
          },
          verificationMessage: {
            type: 'string',
            description: '可选：好友申请验证消息，最多 50 字'
          }
        },
        required: ['userId', 'reasonCode', 'reason']
      },
      async execute(ctx, args) {
        const userId = String(args.userId ?? '').trim();
        if (!/^\d{1,15}$/.test(userId)) {
          return err(`userId 必须是数字 QQ 号（收到：${JSON.stringify(args.userId)}）。${memberHint(ctx)}`);
        }
        if (!ctx.identityPilot?.active) return err('统一 QQ 身份库当前不可用');
        try {
          const result = await ctx.identityPilot.proposeFriend({
            userId,
            chatKey: ctx.chatKey,
            reasonCode: String(args.reasonCode || ''),
            reason: String(args.reason || ''),
            verificationMessage: String(args.verificationMessage || ''),
            signal: ctx.signal
          });
          return ok({
            proposalId: result.proposal.id,
            created: result.created,
            status: result.proposal.status,
            adminNotified: result.adminNotified,
            note: result.created
              ? result.adminNotified
                ? '候选已提交管理员审批。不要向对方声称好友申请已经发出。'
                : '候选已保存到控制台，但管理员私聊通知失败。不要重复提交，也不要向对方声称好友申请已经发出。'
              : '该用户已有待处理候选，不重复提交。'
          });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'memory_remove',
      description: '删除一条过时/不再准确的对群友印象。userId 优先按 QQ 号删；target 按名字删（重名时不删）；只给 content 就删本会话里的这条内容；三个都不给则清空这个会话记的全部印象（不动会话交接）。',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: ['memberImpression'] },
          userId: { type: ['integer', 'string'], description: '对方 QQ 号（优先）' },
          target: { type: 'string', description: '对方名字（没有 QQ 号时用）' },
          content: { type: 'string', description: '可选：只删这条内容' }
        },
        required: ['category']
      },
      async execute(ctx, args) {
        const removed = ctx.memory.remove(ctx.chatKey, 'memberImpression', {
          userId: String(args.userId ?? '').trim(),
          target: String(args.target ?? '').trim(),
          content: String(args.content ?? '').trim()
        });
        return ok({ removed });
      }
    },
    {
      name: 'report_feedback',
      description: '向管理员（控制台）反馈你遇到的问题、困惑或需要人工介入的情况。不要用于聊天。',
      parameters: {
        type: 'object',
        properties: {
          level: { type: 'string', enum: ['info', 'warning', 'error'] },
          message: { type: 'string' }
        },
        required: ['message']
      },
      async execute(ctx, args) {
        const level = ['info', 'warning', 'error'].includes(args.level) ? args.level : 'info';
        ctx.session.feedbacks.push({ level, message: String(args.message ?? '').slice(0, 500), at: Date.now() });
        ctx.emit('feedback', { sessionId: ctx.session.id, chatKey: ctx.chatKey, level, message: String(args.message ?? '') });
        return ok({ reported: true });
      }
    },
  ];
}

export {
  memoryToolDefs
};
