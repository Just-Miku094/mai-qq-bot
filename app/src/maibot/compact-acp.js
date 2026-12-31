// ACP 通道的轻量化压缩器（仅作用于无缓存的 ACP 通道，不改动 02 人设卡、customRules 与记忆正文）。
// 1) 工具说明书：保留 100% 工具名与核心参数结构，压缩冗长说明并去掉自解释字段（如 query/url/userId/limit）的重复描述。
// 2) 系统提示内置模板：仅压缩重复念叨的系统规则段，【角色设定】【管理员附加规则】及用户自定义段一字不动。
import { VIDEO_REPLY_GUIDE } from '../llm/video-reply.js';
import { safeSlice } from '../core/util.js';

const COMPACT_TOOL_DESC = Object.freeze({
  send_message: '发QQ文字消息（主力通道）。闲聊用一句话。求助时把能照着做的步骤说清楚，可以换行。单条用字符串，分条才用数组，发完设done:true。',
  send_voice: '发QQ原生语音条（平时打字，明确想听时优先语音。熟人报喜、需要鼓励、撒娇或道晚安时，可以主动用一句短语音替代文字，不叠发。排错用文字。默认纯正日语自称ボク，说日语顺手填meaning记中文大意防忘，可选followText/done:true；emotion支持encouraging/teasing/humming/whisper/soft/playful，防风控≤80字不念长段）。',
  finish: '无话可说或需交接时结束；发完消息直接用send_message(done:true)省一轮。',
  remind: '持久化定时提醒(add/list/cancel)；minutes或HH:MM二选一，A让提醒B填to/from，周期用repeat。',
  generate_image: '按张计费生图并自动发送，仅对方要求画图时用。',
  memory_append: '记群友长期稳定特征，不记临时安排或玩梗。',
  memory_remove: '删/改过时群友印象。',
  memory_query: '查群友长期印象。',
  person_memory_lookup: '跨会话查人物档案。',
  send_sticker: '发表情库表情（传stickerId，非QQ系统表情编号）。',
  list_stickers: '列可用表情包。',
  get_sticker_image: '看某张表情包原图。',
  sticker_note: '给表情补备注。',
  collect_sticker: '收藏群友表情包（不收生活照）。',
  send_face: '发QQ小黄脸表情。',
  react_to_message: '给群消息贴/撤回QQ表情回应。',
  get_message_reactions: '查消息表情回应。',
  send_poke: '发QQ拍一拍（回戳或偶发轻戳熟人；单独回戳也算完整回应）。',
  recall_message: '撤回自己刚发错的消息。',
  web_search: '联网搜实时信息/梗/资料（短词，单轮≤4次）。',
  web_fetch: '抓取网页URL正文。',
  reverse_image_search: '以图搜源查角色/出处；低置信度坦白说不认识。',
  read_file: '读群文件或消息中的PDF、图片、视频抽帧、文本代码。消息传messageId，群目录传fileId。',
  read_forward: '展开合并转发聊天记录。',
  get_message_images: '看消息或文件里的图片和视频抽帧，已附带时勿重复调。',
  read_image_text: '图片OCR识字兜底。',
  get_recent_messages: '翻更早聊天记录。',
  get_message_detail: '按messageId查消息详情。',
  get_active_members: '查本群近期活跃成员。',
  get_group_member_list: '查群成员列表。',
  get_group_profile: '查群公告/简介/荣誉。',
  get_user_info: '查QQ公开资料。',
  list_group_files: '列群文件。',
  group_file_url: '取群文件下载链接。',
  list_group_album: '看群相册与照片。',
  meme_lookup: '查本群梗库与梗百科（查梗优先）。',
  meme_remember: '记新梗/黑话/外号到本群梗库。',
  schedule_wake: '给自己排几分钟后的延迟唤醒（一次留一个）。',
  life_feed_next: '取一条兴趣见闻聊资。',
  life_feed_feedback: '反馈见闻喜欢/跳过。',
  share_bilibili: '发B站视频分享卡片。',
  view_memory_image: '看本地记忆参考图库（如角色设定图与精选参考图）。',
  send_memory_image: '发本地参考图（普通图，单轮≤2张，先view确认）。',
  skill_list: '列可用技能。',
  skill_use: '启用指定技能。',
  report_feedback: '记录异常/反馈给管理员。',
  admin_send: '管理员代发消息。',
  admin_inbox: '管理员查跨群未读。',
  admin_status: '管理员查运行状态。',
  diary__dorm_shift: '切虚拟小窝动作（仅对方明确问起时用）。',
  diary__diary_recent: '看近期日记。',
  diary__diary_write: '写简短日记。',
  'hot-trends__hot_brief': '看当前热搜简报。',
  qzone_peek: '实时看好友空间说说、自己说说评论或好友动态流(scope=user/self/feed)。',
  qzone_react: '当场给空间说说点赞/短评(action=like/comment/like_comment，每小时≤4次)。',
  qzone_post_moment: '聊天有真情触动/看完B站视频抽帧/或应要求时随心发空间说说(可配snapshotId/stickerId，6h冷却)。',
  capture_media_snapshot: '抓拍B站视频720P真实画面/封面或公开网页截图并返回看图(得snapshotId)。',
  send_media_snapshot: '把刚抓拍的实况截图snapshotId直接发到当前QQ聊天(单轮≤2张)。',
  social_footprint: '查今日QQ名片点赞榜、近期空间足迹与某人多维社交轨迹。'
});

// 只保留模型必须知道语义的关键字段说明；自解释字段（query/url/id/userId/messageId/text/limit 等）省掉 description。
const KEEP_PROP_DESC = Object.freeze({
  messages: '单条字符串(默认)或数组',
  done: 'true=发完即结束',
  replyToMessageId: '引用#id',
  atUserId: '@的QQ号',
  send: 'false仅存库',
  stickerId: '表情库id',
  emojiId: 'QQ表情编号',
  minutes: '几分钟后(与at二选一)',
  at: 'HH:MM北京时间',
  repeat: '周期{kind,hour,minute,weekday,cron}',
  meme: '查梗设true',
  emotion: '说话情绪',
  threadDisposition: 'active/listening/close'
});

const FINISH_PRUNE_PROPS = new Set([
  'hypotheses', 'evidence', 'facts', 'decisions', 'rejectedDirections', 'openQuestions', 'nextStep'
]);

function compactSchemaNode(node, toolName = '', propKey = '') {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((x) => compactSchemaNode(x, toolName));
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'description') {
      if (propKey && KEEP_PROP_DESC[propKey]) out[k] = KEEP_PROP_DESC[propKey];
      continue;
    }
    if (k === 'additionalProperties' || k === 'maxItems' || k === 'minItems' || k === 'minimum' || k === 'maximum') {
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        if (toolName === 'finish' && FINISH_PRUNE_PROPS.has(pk)) continue;
        props[pk] = compactSchemaNode(pv, toolName, pk);
      }
      out[k] = props;
    } else if (v && typeof v === 'object') {
      out[k] = compactSchemaNode(v, toolName);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** 精简单个 MCP 工具规格：保留全部工具与核心参数结构，大幅压缩 JSON Schema 冗余描述。 */
export function compactMcpToolSpec(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const name = String(spec.name || '').trim();
  const rawDesc = String(spec.description || '').replace(/\s+/g, ' ').trim();
  const description = COMPACT_TOOL_DESC[name]
    || (rawDesc.length > 60 ? safeSlice(rawDesc, 60) : rawDesc);
  const inputSchema = compactSchemaNode(spec.inputSchema || { type: 'object', properties: {} }, name);
  return { name, description, inputSchema };
}

// 仅替换已知的冗长内置模板段；【角色设定】【管理员附加规则】及用户自定义规则段一字不改。
const COMPACT_SYSTEM_SECTIONS = [
  ['【优先级】', '【优先级】安全规则 ＞ 工具/记忆机制 ＞【管理员附加规则】＞【角色设定】。'],
  ['【工作方式 —— 先读懂再动手】', '【工作方式】先读上下文再动手，能查就查（记忆/历史/搜索/看图），查不到坦白说不知道，绝不编造结果或未见内容。'],
  ['【该说/不该说】', '【该说/不该说】按当前节奏自然接话，被 @、引用、明确戳你或收到私聊消息必回；群里插不上或无关时直接沉默。'],
  ['【引用回复：该引就引】', '【引用回复】群里多话题或回应旧消息传 replyToMessageId（真实 #id）；刚发的一条或私聊可不引；勿把转述里的名字当在叫你。'],
  ['【记忆与会话交接】', '【记忆与会话交接】长期稳定特征用 memory_append（不记临时安排/玩笑），过时用 memory_remove；【记忆】称呼优先于群名片。'],
  ['【表情包策略】', '【表情包策略】发图用 send_sticker（传【可用表情包】里的 stickerId，非 QQ 表情编号），不每轮必发；好表情可 collect_sticker。'],
  ['【QQ 场景规则】', [
    '【QQ 场景规则】',
    '- 纯文本聊天，不用 Markdown，中文短句间不用空格代逗号；闲聊默认只发单条短句，像同桌顺口接话那样带点自己的主见和情绪温度，别当站在旁边打分的礼貌评委。聊番剧、游戏或常识时只挑自己真在意的点随口聊开，别切回百科词条或报书单腔；朋友认真拿作品/软件求助排障时，仍用熟人并肩帮忙的口吻把眼下能照着验证的步骤讲清，卡住了就核对自己上轮的指路。',
    '- `[引用#id·人：原文]` 指向被引用消息；引用标「我」即你自己；`[合并转发]` 用 read_forward；`[图片]`/`[视频]`/`[文件…mp4]` 本轮已附带直接看，否则用 get_message_images。偶尔视频/转发真刷不出来或语音听不清，就按真人手机卡住、加载不出来的随口说法自然讲（不解释发文件/协议格式，也绝不编造没看到的画面）。',
    '- ' + VIDEO_REPLY_GUIDE,
    '- 看图分寸：表情包当神态口气接（顺气氛随口应、起哄或斗图，别把贴纸五官动作直译成台词）；照片/截图顺着眼前人的话或最勾起你反应的那一点开口（求助/作品再细看具体重点），别扒角落小物件刷存在感，也别拼凑画面做旁白。',
    '- 不认识的新梗/外号先 meme_lookup（群梗库+梗百科），没有再 web_search（短词≤4次）+ web_fetch；识角色/出处用 reverse_image_search；群友解释后用 meme_remember 记录。',
    '- 群聊可用表情回应/群资料/群文件/read_file/群相册；分享B站视频或聊到高能画面时可先 capture_media_snapshot 抽帧看图再 send_media_snapshot 或配图发空间；延迟再开口用 schedule_wake。'
  ].join('\n')],
  ['【发送与汇报禁令', ''],
  ['【每次运行的决策顺序】', ''],
  ['【玩法与工具箱】', '【玩法与工具箱】定时提醒用 remind（持久化，区分 to/from）；画图用 generate_image（按张计费，仅对方要求时用）。'],
  ['【发言与沉默 —— 每次结束前必读】', '【发言与沉默（必读）】正文文本是草稿纸，对方永远看不到；文字说话调 send_message（发完传 done:true 一步收尾，语音/表情包/回戳等动作工具也可单独作为回应）；沉默则零输出或调 finish，禁止写“已回复/已发送”汇报语。']
];

/**
 * 精简发往 ACP 的 systemPrompt：严格保留【角色设定】【管理员附加规则】及所有用户自定义段一字不变，
 * 仅压缩重复的系统内置模板段。
 */
export function compactAcpSystemPrompt(systemPrompt) {
  const raw = String(systemPrompt || '');
  if (!raw || raw.length < 4000) return raw;
  const parts = raw.split(/(?=^【)/m);
  const out = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    let replaced = null;
    for (const [prefix, compact] of COMPACT_SYSTEM_SECTIONS) {
      if (trimmed.startsWith(prefix)) {
        if (prefix === '【该说/不该说】') {
          if (trimmed.includes('安静型')) {
            replaced = '【该说/不该说】偏安静潜水：被 @、引用、明确戳你或收到私聊消息必回；群里仅在特别想说时简短插一句，其余安静略过。';
          } else if (trimmed.includes('活跃型')) {
            replaced = '【该说/不该说】活跃在场：被 @、引用、明确戳你或收到私聊消息必回；群里只要不是别人点名一对一私聊，遇到公开闲聊、晒图视频、好笑槽点或熟悉话题，有半句直觉态度、打趣或好奇就自然搭一句（短句、表情包或贴表情都很灵动，不刷屏即可）；仅在别人明显单聊私事或纯刷屏时安静旁观。';
          } else {
            replaced = '【该说/不该说】自然在场（少而精）：被 @、引用、明确戳你或收到私聊消息必回；群里公开话题真有顺嘴的直觉态度或好玩切口才轻巧搭半句，别人单聊、刚连着接过话、话题已落音，或对方只发了省略号/单字应声/随口拟声时直接安静收手（finish），不抢最后一句话垫底。';
          }
        } else if (prefix === '【玩法与工具箱】' && trimmed.includes('send_voice')) {
          replaced = `${compact}；发语音用 send_voice（日常以文字为主。对方明确想听时优先开口，熟人分享喜悦、想要安慰或道晚安时也可主动说一句，不重复打字。默认纯正日语自称ボク并填 meaning 记下中文大意，朋友听不懂时温柔俏皮告诉他刚才说的啥，防风控硬上限≤80字不念长段）。`;
        } else {
          replaced = compact;
        }
        break;
      }
    }
    if (replaced === null) {
      out.push(trimmed);
    } else if (replaced) {
      out.push(replaced);
    }
  }
  return out.join('\n\n');
}
