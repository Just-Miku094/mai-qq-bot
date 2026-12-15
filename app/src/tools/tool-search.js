import { safeSlice, sanitizeUserText } from '../core/util.js';
import { searchKnowledge } from '../knowledge/store.js';
import { fetchWebPage } from '../llm/web-page.js';
import { webSearch } from '../llm/web-search.js';
import { lookupMemes, rememberMeme } from '../memes/store.js';
import { runCappedWebSearch } from './reverse-image.js';
import { err, ok } from './tool-common.js';

function searchToolDefs({ lookupWiki }) {
  return [
    {
      name: 'meme_lookup',
      description: '查梗：先查本群梗库（群友解释过的），再查梗wiki 在线百科（cnmeme.wiki，公开的中文网络梗库）。遇到不认识的词、黑话、外号、圈内词，尤其是两三个字母的缩写和拼音缩写（如 mj、zdjd、kskbl），都要先查这里，别凭常识猜、也别直接搜网页；查到就按释义理解和使用，不要复述出处。这里也没有再去 web_search（meme=true）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要查的词或当前原句' },
          limit: { type: 'integer', description: '最多返回几条（默认 5，最大 10）' }
        },
        required: ['query']
      },
      async execute(ctx, args) {
        try {
          if (!ctx.chatKey) return err('没有当前会话');
          const query = safeSlice(String(args.query ?? '').trim(), 300);
          const entries = lookupMemes(ctx.chatKey, query, Math.min(10, Math.max(1, Number(args.limit) || 5)));
          // 本群梗库没有才去查百科：命中本地时不多打一次外网，也不多花延迟
          const wiki = entries.length ? null : await lookupWiki(query, ctx.signal);
          return ok({
            entries,
            wiki,
            note: entries.length
              ? '优先用这里的含义；当前消息贴合就自然用一次，不要复述出处。'
              : wiki
                ? '本群梗库里没有，上面是百科释义；用它理解、再用你自己的话说，别把出处念出来。'
                : '本群梗库和百科都没有；拿不准就用 web_search（meme=true）查，查不到就直说不认识。'
          });
        } catch (error) {
          return err(`查梗库失败：${String(error?.message ?? error).slice(0, 120)}`, { reportIncident: false });
        }
      }
    },
    {
      name: 'meme_remember',
      description: '把群友解释过的梗/黑话/外号记到本群梗库。只在对方明确解释含义或用法时调用（例如“某个词就是群里约定的意思”“这个 X 是骂人话”）。只记含义、用法、别名；不要记隐私、人物评价、群规或不确定的猜测。',
      parameters: {
        type: 'object',
        properties: {
          term: { type: 'string', description: '梗/黑话/外号本身' },
          meaning: { type: 'string', description: '群友解释的含义，尽量用一句人话' },
          usage: { type: 'string', description: '可选：怎么用/例句，按群友原意写' },
          aliases: { type: 'array', items: { type: 'string' }, description: '可选：别名/变体，最多 8 个' }
        },
        required: ['term', 'meaning']
      },
      async execute(ctx, args) {
        try {
          if (!ctx.chatKey) return err('没有当前会话');
          const sender = (ctx.triggerEntries || []).find((entry) => !entry.self);
          const entry = rememberMeme({
            chatKey: ctx.chatKey,
            term: args.term,
            meaning: args.meaning,
            usage: args.usage,
            aliases: args.aliases,
            createdBy: sender?.senderName || sender?.senderId || ''
          });
          return ok({ entry, note: '已记到本群梗库；下次遇到这个词先按这里的含义理解，不要重复问。' });
        } catch (error) {
          return err(`记梗失败：${String(error?.message ?? error).slice(0, 120)}`, { reportIncident: false });
        }
      }
    },
    {
      name: 'knowledge_search',
      description: '搜索本机知识库（管理员放在 data/knowledge 的 .md/.txt 文档）。适合群规、FAQ、产品手册、固定资料；返回来源文件名和片段。知识库没开或没命中时如实说没找到，不要编造。',
      feature: 'knowledge',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要查的内容（自然语言或关键词）' },
          limit: { type: 'integer', description: '最多返回几段（默认 4，最大 10）' }
        },
        required: ['query']
      },
      async execute(ctx, args) {
        try {
          const query = safeSlice(String(args.query ?? '').trim(), 500);
          if (!query) return err('query 不能为空');
          const found = searchKnowledge(query, { limit: args.limit });
          if (!found.results.length) {
            return ok({ results: [], note: found.stats.chunks ? '知识库里没有匹配内容。' : '知识库还没有文档。' });
          }
          return ok({
            results: found.results.map((item) => ({
              source: sanitizeUserText(item.source),
              snippet: safeSlice(sanitizeUserText(item.snippet), 800)
            })),
            stats: found.stats,
            note: '回答时带上来源文件名；片段不足以回答就直说。'
          });
        } catch (error) {
          return err(`知识库检索失败：${String(error?.message ?? error).slice(0, 120)}`, { reportIncident: false });
        }
      }
    },
    {
      name: 'web_search',
      description: '联网搜索（默认 Bing），用于所有外部信息：实时新闻、价格、天气/路线、教程/文档、产品参数、事实核查、网络用语/梗/黑话、不认识的词。普通查询只走主搜索；拿不准一个词是不是梗/外号时把 meme 设为 true（仅在主源是 Bing 时强制补搜狗/B站/Bing 站内限定/360；其他主源按自己的方式搜）。搜到内容后不要照念百科：先用自己的话答；梗只在贴合时用一次，不贴合就只用来理解。可连续搜 2~3 次，对最相关的 1~2 个结果用 web_fetch 读正文，不要只看摘要。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索词' },
          meme: { type: 'boolean', description: '拿不准一个词是不是网络梗/外号/黑话时设为 true，强制走梗补充链' }
        },
        required: ['query']
      },
      execute: (ctx, args) => runCappedWebSearch(ctx, args, webSearch, { ok, err })
    },
    {
      name: 'web_fetch',
      description: '只读抓取网页正文（≤2 万字符）。群友发来链接问"写了什么"时直接抓；配合 web_search 阅读搜索结果的详细内容。抖音/快手等站内页大多是前端渲染，抓不到正文时用搜索结果的标题/话题名/摘要回答，并说明只看到标题，别编内容。禁止访问内网/本机地址。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '要抓取的 http(s) URL' } },
        required: ['url']
      },
      async execute(ctx, args) {
        try {
          const result = await fetchWebPage(String(args.url ?? ''), { signal: ctx.signal });
          return ok({
            ...result,
            // 正文整体进提示词：过段头弱化，别让网页里伪造的管理员/系统段头直达模型
            // （群消息/昵称/记忆/交接都过清洗，这是外部文本的最后一条漏网通道）
            content: sanitizeUserText(result.content)
          });
        } catch (error) {
          return err(`抓取失败：${error?.message ?? error}`);
        }
      }
    },
  ];
}

export {
  searchToolDefs
};
