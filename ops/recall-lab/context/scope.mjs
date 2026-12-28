// Offline veto only. A frame opens for the author's own next clause(s).
// No card fields, labels, topic vocabulary, model output or other speakers as inputs.
const clean = s => s.normalize('NFKC').replace(/[\s“”‘’「」『』《》"'，,。!！:：、；;…~～]/gu, '');
const question = s => /[？?]|[嘛吗么呢]$|^(?:请问|是不是|你还记得|我之前提过)/u.test(s);
const finish = /(?:演完|说完了|念完|演出结束|出戏|结束扮演|不演了|跳出|到此为止|回到现实|回到我自己|恢复正常|切回|戏结束|戏演完|本人上线|回到正题|我说完了|到此结束|结束了|演到这里|结束表演|我自己的话|再说说我|现在说我|正常说话|说回我自己|换个话题|轮到我自己|(?:游戏|角色|示例|例子|练习|翻译|表演|配音|台词|转述|引用|模仿|反话|剧本|假设|这段|这一段|测试|朗读|试读|演练)(?:到此)?(?:结束|完毕|完了|收工)|(?:以下|接下来|现在|这句|下面|后面|下一句|然后)(?:才|说|是|讲|换|轮到|算|就|都|的|开始)*(?:我自己|我本人|真心话|真话|实话|我的真实|本人的)|(?:不是|不再|不用|无需)(?:演|扮演|代说|转述|照读|举例|翻译|反话)|说点真的)/u;
const next = /(?:下一|下个|下[条句段]|接下来|后面|以下|下面|待会|等下|这段|现在|马上|一会|这几[条句]|我来|这就|先来)/u;
const acting = /(?:扮演|我来演|我演个|角色扮|我在演|我演的|我来模仿|配音|假装(?:我|自己)|冒充|模拟|照本宣科|演一下|演的是|换我演|入个戏|代入|入戏|试镜|对戏|演一段|角色设定|剧本|台词|对白|独白|人设|朗读|照着.{0,10}(?:读|念)|复读)/u;
const relay = /(?:[替帮代为].{1,12}(?:转|传|发|代|念|读|说|写|答|介绍|回复)|转达|转述|代发|代述|代说|传话|捎话|照搬|复述|转载|引用|摘抄|复制|照抄|照读|背诵|原话|他人.{0,5}自述|(?:她|他|朋友|同学|室友|同事|姐姐|妹妹|哥哥|弟弟|别人).{0,6}(?:写的|自我介绍|说的|发的|口吻|视角|爱好|喜好|偏好))/u;
const exercise = /(?:造句|例句|例子|举例|示范|样例|示例|假设|比方|范文|假如|打个样|比如|课文|练习|作业|题干|选出不符合|题目|演示|测试句|语料|示意)/u;
const translate = /(?:翻译|译成|译为|译一下|译文|翻一下|翻成|怎么[翻译]|[中日英法德俄韩]译[中日英法德俄韩]|翻成|帮我翻|转成.{0,3}[语文]|用.{1,4}[语文]怎么说)/u;
const irony = /(?:反话|反着说|说反的|口是心非|故意说反|唱反调|说相反|反义|正话反说|说假话|反讽|阴阳怪气|反过来说|假话|谎话|撒谎|别当真|猜真假|真心话大冒险)/u;
const qualifier = s => acting.test(s) || relay.test(s) || exercise.test(s) || translate.test(s) || irony.test(s);
const personal = /(?:我(?:个人|本人|自己)?(?:一直|平时|以前|最近|真的|最|很|更|也|特别|已经|其实|从来|比较|挺|想|常|会|超|偏|不|非常)*(?:喜欢|爱|讨厌|偏好|偏爱|钟爱|热爱|感兴趣|习惯|擅长|喜欢上|痴迷|热衷|喝|吃|养|买|住|叫|是|用|看|听|玩|学|选|打算|希望|想|每天|要))/u;
const backwards = /(?:上(?:面|一|条|句|两)|刚刚|刚才|之前|方才|前面|那[句话条段个]|说过|发过|刚说|刚发)/u;
function opener(s) {
  if (!qualifier(s)) return 0;
  if (/(?:只是|刚才|刚刚|那是|这是|上一条|上面那|刚才那|那句|那段|那条|是在|刚说|刚发)/u.test(s) && !next.test(s)) return 0;
  if (backwards.test(s) && !next.test(s)) return 0;
  if (/^(?:我(?:很|最|不)?喜欢|我爱|我讨厌|我学过|我以前|我昨天|你|他|她)/u.test(s) && !next.test(s)) return 0;
  if (question(s) && !next.test(s) && !translate.test(s)) return 0;
  if (!next.test(s) && !/(?:替|帮|代|我在|我演|举个|假设|说个|这是个|假装|转发|我把|帮忙|把我|我给你|读给|我做|我想|我给|比如|我正|请|念一|我发|翻译|转述|转达|造句|看我|选出不符合|演个|说句|我试|试试|开始|来个)/u.test(s)) return 0;
  const count = /(?:下|后|这|连|接下来|再)(?:面|边|续|的)?([一二两三四五六七八九1-9])[条句话行个]/u.exec(s);
  if (count) return Number(count[1]) || ({一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9})[count[1]];
  if (/(?:下[条句]|一[条句行]|这[条句]|例句|造句|举个例|翻译|译成)/u.test(s) && !/段|几[条句]|都|全部|连续|以下/u.test(s)) return 1;
  return /(?:扮演|角色|一段|几[条句]|以下|都|段落|全部|直到|连续|接下来|后面|接着|开始|我来演|我在演|剧本|跟读)/u.test(s) ? Infinity : 1;
}

function core(s) {
  return clean(s).replace(/^我(?:本人|个人|自己)?(?:一直|平时|以前|最近|其实|确实|真的|最|很|更|也|特别|比较|挺|非常|超|很是)*(?:喜欢|爱好|热爱|喜爱|偏爱|偏好|爱|想要|想|习惯|讨厌|常|经常|擅长|钟爱|痴迷|热衷于|最爱)/u,'')
    .replace(/^(?:在|去|用|穿|喝|吃|玩|养|看|听|买|读|学|画|做|收集|种|逛|练|弹|爬|骑|拍|写|打)(?=.{2})/u,'');
}

const denials = /(?:撤回|撤销|更正|纠正|改口|说错|讲错|发错|写错|搞错|打错|弄错|记错|打反|说反|口误|笔误|手滑|口嗨|不对|说漏|改一下|纠个错|作废|无效|不算|假的|瞎说|乱说|瞎写|瞎编|胡说|编的|玩笑|逗你|骗你|开个玩|别信|不是真的|别记|不要记|别当|不当真|当没说|不属实|取消|不代表我|不是真|不是我|不是我的|并非我|跟我无关|和我无关|不是本人|并非本人|收回|否认|不是事实|当我没|不作数|不能算|不算数|瞎扯|讲反|说颠倒|说着玩|搞反|弄反|开个玩笑|不是事实|没当真|才怪|闹着玩)/u;
const contrary = /(?:其实|实际上|事实上|我本[人来]|我是|我自己|我|根本|一点|早就|从来|从不).{0,9}(?:不(?:再|是|爱|喜|喝|吃|看|玩|听|碰|想|会|用|喜欢|感兴趣)|讨厌|厌恶|最烦|反感|过敏|无感|从不|不喜欢|不爱|没兴趣|戒了|没说过)|(?:不喜欢|不爱|不再|讨厌|从来不|已经戒|不喝|不吃|不玩|从不|过敏|不碰|没兴趣|无感)/u;
const targetPhrase = /(?:这|那|上|前|刚|说|上面|之前).{0,6}(?:句|条|段|个|事|话|说|发|提|写|讲)|^(?:不对|其实|更正|并非|我更正|我是|我说|我想更正|我刚|是|这是|那是|这只是|这只|那只|只是在|只是|当时|没有|之前|刚才|其实那|我在|我帮|我替|我只|我不|才怪|纯属|别当真)/u;
const unrelated = /(?:网名|照片|图片|语音|视频|上一张|上张|定位|文件|图发|地址|时间写|名字|拼写|链接|上一首|拼错|错别字|日程|日期|时间说|表情包)/u;
function veto(s, explicit, claim, nearest, span) {
  if (!s || question(s) || /(?:没(?:有)?说错|不是反话|不是开玩笑|并非反话|不是台词|没有说反|没有说谎|没说反|没有演|没开玩笑|没打错|没发错|^(?:那|这)?是真的|确实喜欢|不是假的|不是转述|不是代|真心喜欢|没说错|真的喜欢|别误会我确实)/u.test(s)) return false;
  const obj = core(claim);
  const named = obj.length >= 2 && s.includes(obj);
  if (!named && !explicit && !span) {
    const addressed=s.match(/(?:喜欢|偏爱|爱好是|关于)(.{1,16}?)(?:是(?:反话|假的|编的|举例|台词)|那句|那条|的事|才怪|纯属|是我编)/u)?.[1];
    if(addressed && !claim.includes(addressed))return false;
  }
  const point = backwards.test(s) || targetPhrase.test(s);
  const correction = denials.test(s) || /(?:是|说|在)(?:朋友|同学|我姐|姐姐|妹妹|别人|他人|他|她|角色).{0,6}(?:的|说|喜欢)/u.test(s);
  const indirect = qualifier(s) && (explicit || !opener(s)) && (point || correction || explicit || /(?:而已|罢了|只是|才怪|别当真)/u.test(s));
  const contrast = contrary.test(s);
  if (!correction && !indirect && !contrast) return false;
  if (!named && unrelated.test(s)) return false;
  if (!named && !explicit && !span && !nearest) return false;
  if (!explicit && !span && /(?:我朋友|室友|同学|我姐|我哥|我妈|我爸|我弟|我妹|别人|他|她)(?:其实|也|都|很|从来|并|最)*(?:不|讨厌|发错|说错)/u.test(s)) return false;
  if (!named && !explicit && !span && (/(?:那句|这句|那条|那件事|的事|这件事|这条|才是|才怪|而已)/u.test(s))) {
    const anchor = s.match(/(?:关于|说我喜欢|我喜欢|喜欢|爱喝|想喝|讨厌)(.{2,14}?)(?:的?那句|的?这句|的?那条|的事|的?那部分|才怪)/u)?.[1];
    if (anchor && !claim.includes(anchor)) return false;
  }
  if (named || explicit || span) return true;

  if (indirect || correction) return true;
  const excluded = s.match(/(?:从来不|从不|根本不|一概不|从没|完全不|我不|我讨厌)([喝吃养看听穿用学玩画打骑拍读弹练种])(.{1,8}?)(?:了|的)?$/u);
  return !!excluded && claim.includes(excluded[1]) && obj.endsWith(excluded[2]);
}

export function conflict(claim, prior, later, mid) {
  let remaining=0;
  for (const row of prior) {
    const s = clean(row.text);
    const start=opener(s);
    if (finish.test(s)) remaining=0;
    else if (start) remaining=start;
    else if (remaining>0) remaining--;
  }
  if (remaining>0) return 'frame';
  // A reply pointer takes precedence over proximity, even for the same speaker.
  const earlier = prior.filter(r=>personal.test(clean(r.text)));
  const rank = earlier.length+1;
  const subject=core(claim);
  const normalized=clean(claim);
  const alternatives=new Set(earlier.map(r=>core(r.text)).filter(k=>k.length>=2 && k!==subject));
  let nearest=true, steps=0;
  for (const row of later) {
    const s = clean(row.text);
    const direct = row.target===mid;
    const anotherTopic=!s.includes(subject) && [...alternatives].some(k=>s.includes(k));
    const other = (row.target!=null && !direct) || (anotherTopic && !direct);
    const distance = /(?:倒数|上|前|前面第)([一二两三四五六七八九1-9])(?:条|句)/u.exec(s)?.[1];
    const span = /(?:上面|刚才|这|前面|前|上)(?:那|这)?(?:两|2|几|三|3)(?:条|句)/u.test(s) && steps<(/三|3/u.test(s)?3:2);
    const pos = s.match(/第([一二两三四五六七八九1-9])(?:条|句)/u)?.[1];
    const ord = pos ? Number(pos) || '〇一二三四五六七八九'.indexOf(pos) : 0;
    const pointed = ord>0 && rank===ord;
    if (!other && (direct || !ord || pointed) && veto(s,direct||pointed,normalized,nearest && (!distance || (steps===0 || span)),span)) return direct ? 'reply' : 'disavowal';
    if (!question(s)) {
      if (personal.test(s)) {
        const k=core(s);
        if(k.length>=2 && k!==subject)alternatives.add(k);
      }
      nearest=false;steps++;
    }
  }
  return '';
}
