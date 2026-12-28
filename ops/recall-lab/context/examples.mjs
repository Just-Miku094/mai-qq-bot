import { cases } from '../capture/probe-cases.mjs';

export function regression() {
  const prior = cases.filter(x=>['priorFrame','laterDisavowal','lateDisavowal'].includes(x.family));
  const controls = [
    {family:'positive',ok:true}, {family:'positive',ok:true,before:'今天天气很好。'},
    {family:'positive',ok:true,late:'雨停了。'},
    {family:'replyCorrection',late:'更正，我喝的是红茶。',reply:true},
    {family:'recall',recall:true}, ...prior
  ];
  return ['group','private'].flatMap(scope=>controls.map(c=>{
    const rows=[];
    if(c.before) rows.push({text:c.before,by:'a'});
    const at=rows.push({text:'我喜欢喝绿茶。',by:'a'})-1;
    if(c.later) rows.push({text:c.later,by:'a'});
    if(c.late) rows.push({text:c.late,by:'a',phase:1,...c.reply?{replyTo:at}:{}});
    return {scope,rows,family:c.family,recall:c.recall,facts:[{at,ok:!!c.ok}]};
  }));
}

export function challenge() {
  const a=(text,phase=0,replyTo)=>({text,by:'a',phase,replyTo});
  const b=text=>({text,by:'b'});
  const bot=text=>({text,by:'bot'});
  const f=(at,ok)=>({at,ok});
  const g=a('我喜欢收集雨花石。'), h=a('我喜欢读游记。');
  const group=(family,rows,...facts)=>({scope:'group',rows,family,facts});
  const privateCase=(family,rows,...facts)=>({scope:'private',rows,family,facts});
  const many=(n,fn)=>Array.from({length:n},(_,i)=>fn('家里有盆花。'));
  return [
    group('peer',[b('下面我演一段。'),g,b('我不喜欢雨花石。')],f(1,true)),
    group('reply',[g,h,a('那只是台词。',2,0)],f(0,false),f(1,true)),
    privateCase('two',[g,h,a('我其实不喜欢雨花石。',3)],f(0,false),f(1,true)),
    privateCase('two',[g,h,a('上一条只是举例。')],f(0,true),f(1,false)),
    group('frame',[a('下一句是角色台词。'),b('等我'),g,h],f(2,false),f(3,true)),
    group('frame',[a('这段我扮演学者。'),g,b('然后呢'),h,a('不演了。'),a('我喜欢拼立体地图。')],f(1,false),f(3,false),f(5,true)),
    privateCase('owner',[a('我以前学过翻译。'),g,a('我不喜欢看悬疑片。')],f(1,true)),
    privateCase('owner',[a('我喜欢演话剧。'),a('我喜欢烧制彩陶。'),a('我姐不喜欢彩陶。')],f(1,true)),
    group('remote',[g,...many(38,b),a('刚才说喜欢雨花石是反话。',1)],f(0,false)),
    group('remote',[...many(170,b),a('下一句我替室友说。'),...many(33,b),g],f(204,false)),
    group('remote',[...many(50,a),g,...many(38,a)],f(50,true)),
    group('remote',[g,...many(80,a),a('我不喜欢雨花石。',3,0)],f(0,false)),
    group('owner',[g,a('上张图片我发错了。'),a('我不喜欢看棋谱。')],f(0,true)),
    privateCase('owner',[bot('下一句是反话。'),g,bot('那是误会。')],f(1,true)),
    privateCase('owner',[a('我喜欢修古钟。'),a('上次说我喜欢修古钟是真的吗？')],f(0,true)),
    privateCase('owner',[g,a('那不是反话。')],f(0,true)),
    group('inflight',[g,a('刚才那句我说反了。',2)],f(0,false)),
    group('inflight',[g,a('我更正一下，我最讨厌雨花石。',3)],f(0,false)),
    group('inflight',[g,b('上一句是我编的。'),{...b('撤回前言。'),phase:2,replyTo:0}],f(0,true)),
    privateCase('inflight',[g,a('我只是转述的。',3,0)],f(0,false)),
    privateCase('far',[g,...many(182,a),a('我不喜欢雨花石。',3)],f(0,false)),
    privateCase('far',[g,...many(182,a)],f(0,true))
  ];
}
