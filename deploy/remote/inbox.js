'use strict';

// Conversation content stays in memory. History only records the page and navigation depth.
window.StardustInbox = function inbox(root,{api,icon,text,toast,when,fmt,openPage,confirm,room:initialRoom,person:initialPerson,
  around:initialSeq,explainTrace=()=>[],voicePanel,linkTitle=()=> '等待 QQ 确认连接'}){
  const $=s=>root.querySelector(s);
  const $$=s=>Array.from(root.querySelectorAll(s));
  const envelope=new AbortController();
  const {signal}=envelope;
  const mobile=matchMedia('(max-width: 800px)');
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const animate=()=>!reduced.matches&&!document.documentElement.classList.contains('still');
  const live=()=>!signal.aborted&&root.isConnected;
  const clean=value=>String(value??'').replace(/[\u202a-\u202e\u2066-\u2069]/g,'');
  const escape=value=>text(clean(value));
  const compact=s=>clean(s).replace(/\s+/gu,' ').trim();
  const label=s=>'<bdi>'+escape(compact(s))+'</bdi>';
  const badge={auto:'自动回复',mention:'仅点名',paused:'已暂停'};
  const kinds={all:'全部消息',text:'文字',image:'图片',audio:'语音',mine:'机器人发出'};
  const mediaNames={image:'图片',audio:'语音',face:'表情',emoji:'表情',sticker:'表情包',file:'文件',video:'视频'};
  const decisions={
    sent:'已回复',failed:'未送达',ignored:'未回复',held:'待核对',joined:'已合并',stopped:'已停止',
    received:'已收到',planning:'拟稿中',dispatching:'发送中'
  };
  const reasons={
    private:'收到私聊',addressed:'被点名或收到直接回复',sample:'符合群聊唤醒条件','follow-up':'同一位成员接着说话',
    listen:'本次群聊只旁听',quiet:'当前不参与回复',silence:'本次没有发出回复',paused:'回复暂停或连接尚待确认',
    'poke-off':'戳一戳回复已关闭','empty-draft':'模型返回了空稿','text-filtered':'文字没有通过发送前检查',
    'invalid-draft':'模型返回的内容格式不符合要求','repeated-reply':'避免重复上一条回复','repeated-detail':'避免重复提及同一细节',
    'sticker-unavailable':'候选表情当前不可用','missing-translation':'语音缺少可用的中文释义',
    'unseen-photo':'当前无法确认图片内容','unverified-photo':'原图核验未通过',
    context:'上下文不完整或已变化',withdrawn:'回复条件已变化',stale:'已超过回复时限',
    manual:'操作员确认后发送','mention-only':'仅在被点名或被直接回复时参与',invalid:'服务未能处理此消息',internal:'处理过程遇到异常',
    recalled:'原消息已撤回',access:'不在允许的会话范围内',excluded:'消息在排除范围内',interrupted:'处理中断',uncertain:'未收到明确的发送回执',
    denied:'服务拒绝了请求',limited:'受到频率限制',verification:'服务要求验证',ambiguous:'无法核实消息是否送达',
    disconnected:'连接已中断',timeout:'服务响应超时',unavailable:'服务暂时不可用',backlog:'等待处理的消息过多',
    history:'仅存为历史记录',mention:'当前会话只回复点名',saved:'来信已入库',reviewed:'已由操作员核对回执'
  };
  const get=(o,key,fallback)=>Object.hasOwn(o,key)?o[key]:fallback;
  const digits=n=>String(n).padStart(2,'0');
  const date=at=>new Date(Number(at)+8*3600_000);
  const day=at=>date(at).toISOString().slice(0,10);
  const time=at=>digits(date(at).getUTCHours())+':'+digits(date(at).getUTCMinutes());
  const stamp=at=>{
    if(!at)return '';
    const d=day(at),today=day(Date.now());
    return d===today?time(at):d===day(Date.now()-86400_000)?'昨天':
      d.slice(0,4)===today.slice(0,4)?d.slice(5).replace('-','/'):d.slice(2).replaceAll('-','/');
  };
  const dayLabel=at=>{
    const d=day(at);
    if(d===day(Date.now()))return '今天';
    if(d===day(Date.now()-86400_000))return '昨天';
    return (d.slice(0,4)===day(Date.now()).slice(0,4)?'':d.slice(0,4)+' 年 ')+
      Number(d.slice(5,7))+' 月 '+Number(d.slice(-2))+' 日';
  };
  const roomType=r=>r.type==='group'?'群聊':'私聊';
  const displayName=r=>compact(r.name)||String(r.number);
  const glyphs={
    send:'M3 4 22 12 3 20l2-8-2-8Zm2 8h17',
    down:'m6 9 6 6 6-6',bottom:'M12 4v15m-6-6 6 6 6-6',back:'M20 12H4m7-7-7 7 7 7',
    read:'m2 13 4 4 9-10m-4 8 2 2 9-10',
    tune:'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm7 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
    quote:'M9 5 3 11l6 6m-6-6h10q7 0 7 8',
    pause:'M9 6v12M15 6v12M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0',
    mode:'M4 6h16v11H10l-5 3v-3H4z M8 10h8m-8 3h4'
  };
  const svg=(k,n=18)=>Object.hasOwn(glyphs,k)?
    '<svg class="i" width="'+n+'" height="'+n+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+glyphs[k]+'"/></svg>':icon(k,n);
  const btn=(action,k,desc,cls='')=>'<button type="button" class="ib-tool '+cls+'" data-ib="'+action+'" aria-label="'+desc+'" title="'+desc+'">'+svg(k)+'</button>';
  const initials=typeof Intl.Segmenter==='function'?new Intl.Segmenter('zh-CN',{granularity:'grapheme'}):null;
  function avatar(name,seed,kind){
    const value=compact(name);
    const letter=initials?initials.segment(value)[Symbol.iterator]().next().value?.segment:Array.from(value)[0];
    const tone=Array.from(String(seed)).reduce((a,x)=>(a*7+x.charCodeAt(0))%6,0);
    const picture=!letter||value===String(seed)||letter.length>18?svg(kind==='group'?'people':'person',20):escape(letter);
    return '<span class="ib-avatar ib-tone'+tone+'" aria-hidden="true">'+picture+
      (kind?'<span>'+svg(kind==='group'?'people':'person',12)+'</span>':'')+'</span>';
  }
  const focus=node=>node?.focus({preventScroll:true});
  const errorText=e=>e?.message||'暂时无法连接主机';
  const fail=(desc,action)=>'<div class="ib-empty" role="status">'+svg('info',26)+'<p>'+escape(desc)+'</p>'+
    (action?'<button type="button" data-ib="'+action+'">'+svg('refresh',16)+'重新读取</button>':'')+'</div>';
  const loading=s=>'<div class="ib-empty" role="status"><i class="ib-wheel" aria-hidden="true"></i>'+s+'</div>';
  const searchField=(type,hint,max=100)=>'<label class="ib-search">'+svg('search',16)+
    '<input aria-label="'+hint+'" placeholder="'+hint+'" class="ib-'+type+'" type="search" autocomplete="off" spellcheck="false" maxlength="'+max+'"></label>';

  let state=null,current='',previous='',tab='all';
  const drafts=new Map(),pending=new Map();
  let filter={},around=null,messages=[],before=null,more=false,headSeq=0,headCount=0,unseenTail=false;
  let detailRun=0,sheetRun=0,roomsTask,reading=false,writing=false,init=true,unavailable=false;
  let lastList='',selectedMember='',timer,pinned=true,refreshed=0,disposeRoster,watchMembers;
  const activeRoom=()=>state?.rooms.find(r=>r.room===current);
  const selected=room=>live()&&current===room;
  const filtered=()=>Object.keys(filter).length>0;
  const atLatest=()=>!filtered()&&around===null;
  const gateOpen=r=>r&&state.send&&state.ready&&!state.paused&&!unavailable&&r.mode!=='paused'&&!r.held&&!pending.has(r.room);
  const nearEnd=()=>feed.scrollHeight-feed.clientHeight-feed.scrollTop<64;
  const scrollEnd=()=>{feed.scrollTop=feed.scrollHeight;pinned=true;positionJump();};
  const tabs=[['all','全部'],['group','群聊'],['private','私聊'],['unread','未读']];
  root.classList.add('desk-inbox');
  root.innerHTML='<section class="ib-list panel" aria-label="会话列表">'+
    '<div class="ib-list-top"><div class="ib-heading"><h2>最近会话</h2><span class="ib-total"></span>'+
    btn('refresh','refresh','刷新会话')+'</div>'+searchField('quick','搜索名称、号码或最近消息')+
    '<div class="ib-tabs" role="group" aria-label="会话范围">'+tabs.map(([key,title])=>
      '<button type="button" data-ib="tab" data-ib-key="'+key+'" aria-pressed="'+(key===tab)+'">'+title+'</button>').join('')+
    '</div></div><div class="ib-rows">'+loading('正在读取会话')+'</div>'+
    '<div class="ib-sync" role="status"></div></section>'+
    '<section class="ib-reader panel" aria-label="聊天记录"><div class="ib-blank">'+loading('正在读取消息')+'</div>'+
    '<div class="ib-thread" hidden><div class="ib-header"></div><div class="ib-strip"></div>'+
    '<div class="ib-query" hidden></div><div class="ib-stage">'+
    '<div class="ib-feed" tabindex="0" role="region" aria-label="会话消息，按时间从早到晚"></div>'+
    '<button type="button" data-ib="jump" class="ib-jump" hidden></button></div>'+
    '<div class="ib-bottom"><div class="ib-post" hidden></div>'+
    '<div class="ib-composer"><div class="ib-write"><textarea aria-label="手动发送文字" placeholder="输入要发送的文字…" rows="1" maxlength="500" spellcheck="false" autocomplete="off"></textarea>'+
    '<button type="button" class="ib-action" data-ib="preview" disabled>'+svg('send',17)+'<span>预览发送</span></button></div>'+
    '<div class="ib-hint"><span>以机器人身份发送 · 需确认</span><span class="ib-size">0 / 500</span></div>'+
    '</div></div></div></section><dialog class="ib-sheet" aria-labelledby="ib-sheet-label"></dialog>';
  const rows=$('.ib-rows'),quick=$('.ib-quick'),feed=$('.ib-feed'),composer=$('.ib-composer');
  const sheet=$('.ib-sheet'),editor=$('.ib-write textarea'),jump=$('.ib-jump'),thread=$('.ib-thread');
  const announce=$('.ib-sync');
  const available=()=>live()&&!document.hidden&&!document.querySelector('dialog[open]')&&!root.closest('[inert]');

  function row(r){
    const mode=r.mode==='paused'?'<span class="ib-muted">'+svg('pause',13)+'暂停</span>':
      r.mode==='mention'?'<span class="ib-muted">仅点名</span>':'';
    const draft=drafts.has(r.room)&&current!==r.room;
    return '<button type="button" class="ib-row" data-ib="enter" data-ib-id="'+escape(r.room)+'" aria-current="'+(r.room===current)+'">'+
      avatar(displayName(r),r.number,r.type)+'<span class="ib-row-body"><span class="ib-row-title"><strong>'+label(displayName(r))+
      '</strong><time>'+stamp(r.at)+'</time></span>'+
      '<span class="ib-row-meta">'+roomType(r)+' · '+escape(r.number)+mode+'</span>'+
      '<span class="ib-row-sub"><span>'+(draft?'<b>草稿</b> ': '')+label(draft?drafts.get(r.room):r.last||'暂无消息')+'</span>'+
      (r.unread?'<span class="ib-unread" aria-label="'+fmt(r.unread)+' 条未读">'+(r.unread>99?'99+':fmt(r.unread))+'</span>':'')+
      '</span></span></button>';
  }
  function list(reset=false){
    if(!state)return;
    const needle=quick.value.trim().toLocaleLowerCase();
    const filteredRooms=state.rooms.filter(r=>(tab==='all'||r.type===tab||tab==='unread'&&r.unread>0)&&
      [r.name,r.number,r.last].some(value=>String(value??'').toLocaleLowerCase().includes(needle)));
    $('.ib-total').textContent=fmt(filteredRooms.length);
    const html=filteredRooms.map(row).join('')||fail(needle?'没有找到匹配会话':tab==='unread'?'没有未读消息':'暂无可见会话');
    if(lastList!==html){
      const focused=rows.contains(document.activeElement)?document.activeElement.dataset.ibId:null;
      const top=rows.scrollTop;
      const first=$$('.ib-row').find(node=>node.offsetTop+node.offsetHeight>top);
      const offset=first?first.offsetTop-top:0;
      rows.innerHTML=lastList=html;
      const changed=$$('.ib-row');
      const anchor=changed.find(n=>n.dataset.ibId===first?.dataset.ibId);
      if(top>0&&anchor)rows.scrollTop=anchor.offsetTop-offset;
      if(focused)focus(changed.find(n=>n.dataset.ibId===focused));
    }
    if(reset)rows.scrollTop=0;
  }
  function syncLabel(){
    announce.classList.toggle('ib-off',unavailable);
    const ok=state?.ready&&!state?.paused&&!unavailable;
    announce.innerHTML='<i class="'+(ok?'ib-on':'')+'"></i>'+
      escape(unavailable?'主机连接中断':state?.paused?'全局已暂停回复':state?.ready?'接收正常':linkTitle(state?.link))+
      (state?'<span>更新于 '+time(state.at)+'</span>':'');
  }
  function renderHeader(){
    const r=activeRoom();
    if(!r)return;
    const header=$('.ib-header');
    if(header.dataset.ibId!==r.room){
      header.dataset.ibId=r.room;
      header.innerHTML=btn('back','back','返回会话列表','ib-back')+
        '<button type="button" data-ib="details" class="ib-identity" aria-label="会话详情与设置"></button>'+
        '<div class="ib-tools">'+btn('refresh','refresh','刷新聊天记录')+
        btn('find','search','查找聊天记录')+btn('members','people',r.type==='group'?'群成员与发言人':'私聊联系人')+
        btn('details','more','会话详情')+'</div>';
      $('.ib-strip').innerHTML='<button type="button" data-ib="mode"></button>'+
        '<button type="button" data-ib="notes">'+svg('memory',15)+'会话记忆</button>'+
        '<button type="button" data-ib="seen"></button>';
    }
    const title=$('.ib-identity');
    const html=avatar(displayName(r),r.number,r.type)+'<span><strong>'+label(displayName(r))+'</strong>'+
      '<small>'+roomType(r)+' · '+escape(r.number)+'</small></span>';
    if(title.innerHTML!==html)title.innerHTML=html;
    const mode=$('.ib-strip [data-ib=mode]');
    mode.innerHTML='<span class="ib-signal '+(r.mode==='paused'?'ib-muted':'')+'"></span>'+get(badge,r.mode,'回复模式')+svg('down',14);
    mode.disabled=writing;
    const seen=$('.ib-strip [data-ib=seen]');
    seen.innerHTML=svg('read',16)+(r.unread?'标为已读 <b>'+fmt(r.unread)+'</b>':'已读');
    seen.disabled=writing||!r.unread;
    const boundary=$('.ib-post');
    const paused=r.held||pending.has(r.room);
    const msg=paused?'发送结果待核对，请先查看 QQ 记录，避免重复发送。':
      unavailable?'未连上主机，暂不能发送':state.paused?'全局回复已暂停':r.mode==='paused'?'本会话已暂停回复':
      !state.send?'未开放手动发送':!state.ready?linkTitle(state.link)+'，暂不能发送':'';
    boundary.hidden=!msg;
    if(msg){
      const next=r.held?'receipts':paused?'confirm-check':unavailable||!state.ready?'refresh':state.paused?'control':'mode';
      const action=r.held?'查看回执':paused?'已核对':unavailable||!state.ready?'刷新':state.paused?'运行控制':'会话设置';
      boundary.innerHTML=svg('info',16)+'<span>'+escape(msg)+'</span>'+
        (paused||unavailable||!state.ready||state.paused||r.mode==='paused'?'<button type="button" data-ib="'+next+'">'+action+'</button>':'');
    }
    composer.hidden=!gateOpen(r);
    updateEditor();
  }
  function updateEditor(){
    const r=activeRoom();
    editor.disabled=writing;
    const submit=$('[data-ib=preview]');
    submit.disabled=writing||!gateOpen(r)||!editor.value.trim()||editor.value.length>500;
    $('.ib-size').textContent=editor.value.length+' / 500';
    if(!composer.hidden){
      editor.style.height='auto';
      editor.style.height=Math.min(editor.scrollHeight,112)+'px';
    }
  }
  function renderQuery(){
    const box=$('.ib-query');
    box.hidden=atLatest();
    const tags=[filter.q?'“'+filter.q+'”':'',selectedMember,filter.kind?kinds[filter.kind]:'',filter.day].filter(Boolean);
    box.innerHTML=box.hidden?'':'<button type="button" data-ib="find">'+svg(around?'quote':'search',14)+
      '<span>'+label(around?'正在查看消息上下文':tags.join(' · '))+'</span></button>'+
      '<button type="button" data-ib="latest">'+svg('close',14)+'返回最新</button>';
  }

  function highlighted(s){
    if(!filter.q)return escape(s);
    const needle=filter.q.replace(/[.*+?^$()|[\]\\]/g,'\\$&');
    return clean(s).split(new RegExp('('+needle+')','giu')).map((v,i)=>i%2?'<mark>'+escape(v)+'</mark>':escape(v)).join('');
  }
  function decision(m){
    const info=m.decision;
    if(!info)return '';
    if(info.chosen==='manual'&&m.mine)return '<small class="ib-manual">手动发送</small>';
    if(m.mine)return '';
    const passive=info.reason==='listen'&&info.state==='ignored';
    const status=passive?'旁听':get(decisions,info.state,'处理详情');
    return '<button type="button" class="ib-result" data-ib="explain" data-ib-seq="'+escape(m.seq)+'"'+
      (info.state==='held'?' data-ib-alert':passive?' data-ib-passive':'')+'>'+status+svg('info',12)+'</button>';
  }
  function mediaPart(part){
    const title=get(mediaNames,part.kind,'附件');
    const summary=compact(part.summary);
    const key=part.kind==='image'?'photo':part.kind==='audio'?'voice':'sticker';
    return '<span class="ib-media">'+svg(key,17)+title+
      (summary&&summary!==title&&summary!=='['+title+']'?' · '+escape(summary):'')+'</span>'+
      (part.japanese?'<span class="ib-jp" lang="ja">'+escape(part.japanese)+'</span>':'');
  }
  function message(m){
    const sender=m.mine?'机器人':m.name||m.sender||'未知成员';
    const profile=m.mine?'':'<button class="ib-sender" type="button" data-ib="author" data-ib-seq="'+escape(m.seq)+
      '" aria-label="查看这位发言人的消息">'+avatar(sender,m.sender)+'</button>';
    const author=m.mine?label(sender):'<button type="button" class="ib-author" data-ib="author" data-ib-seq="'+escape(m.seq)+'">'+label(sender)+'</button>';
    const quote=m.reply?'<button type="button" class="ib-quote" data-ib="quote" data-ib-seq="'+escape(m.reply.seq)+'">'+
      svg('quote',14)+label((m.reply.name||'引用消息')+' · '+(compact(m.reply.text)||'查看上下文'))+'</button>':'';
    const media=m.media.map(mediaPart).join('');
    const content=m.text?'<span class="ib-text" dir="auto">'+highlighted(m.text)+'</span>':
      !media?'<span class="ib-media">'+(m.kind==='poke'?'戳一戳':m.kind==='emoji-like'?'表情回应':'暂无文字')+'</span>':'';
    return '<article class="ib-message'+(m.mine?' ib-mine':'')+'" data-ib-message="'+escape(m.seq)+'">'+profile+
      '<div class="ib-content"><div class="ib-by">'+author+'<button type="button" data-ib="info" data-ib-seq="'+escape(m.seq)+'" aria-label="查看消息详情"><time>'+time(m.at)+'</time></button>'+decision(m)+'</div>'+
      '<div class="ib-bubble">'+quote+media+content+'</div></div></article>';
  }
  function markup(list,previousDay=''){
    let html='';
    for(const m of list){
      const d=day(m.at);
      if(previousDay!==d)html+='<div class="ib-date"><span>'+dayLabel(m.at)+'</span></div>';
      html+=message(m);
      previousDay=d;
    }
    return html;
  }
  function positionJump(){
    jump.hidden=thread.hidden||!messages.length||(!unseenTail&&nearEnd());
    if(!jump.hidden){
      const title=unseenTail?'有新消息':atLatest()?'回到最新':'结果底部';
      if(jump.dataset.ibLabel!==title){
        jump.dataset.ibLabel=title;
        jump.innerHTML=svg('bottom',16)+title;
      }
    }
  }
  const findMessage=seq=>$$('[data-ib-message]').find(node=>Number(node.dataset.ibMessage)===seq);
  function locate(seq,scroll=true){
    const found=findMessage(seq);
    if(!found)return;
    const top=found.offsetTop-(feed.clientHeight-found.offsetHeight)/2;
    feed.scrollTo({top,behavior:animate()&&scroll?'smooth':'instant'});
    if(animate()&&found.animate)found.animate([{opacity:.4,transform:'translateY(6px)'},{opacity:1,transform:'none'}],{duration:420});
    found.classList.add('ib-highlight');
    setTimeout(()=>found.classList.remove('ib-highlight'),2400);
  }
  function timeline(list,{prepend=false,preserve=false}={}){
    const oldTop=feed.scrollTop;
    const first=preserve||prepend?$$('[data-ib-message]').find(el=>el.offsetTop+el.offsetHeight>oldTop):null;
    const shift=first?first.offsetTop-oldTop:0;
    const active=feed.contains(document.activeElement)?document.activeElement:null;
    const focusId=active?.closest('[data-ib-message]')?.dataset.ibMessage;
    const pager=more?'<button type="button" class="ib-earlier" data-ib="older">'+svg('up',15)+'加载更早消息</button>':
      '<p class="ib-start">'+(filtered()?'已到最早匹配记录':'已到最早可见消息')+'</p>';
    const seen=new Set();
    messages=(prepend?[...list,...messages]:list).filter(m=>!seen.has(m.seq)&&seen.add(m.seq));
    feed.innerHTML=messages.length?pager+markup(messages):fail(around?'原消息已不可见':filtered()?'没有符合条件的聊天记录':'暂无可见消息');
    if(first){
      const anchor=findMessage(Number(first.dataset.ibMessage));
      feed.scrollTop=anchor?anchor.offsetTop-shift:oldTop;
    }else if(around)locate(around,false);
    else scrollEnd();
    if(focusId){
      const target=findMessage(Number(focusId));
      focus(Array.from(target?.querySelectorAll('[data-ib]')||[]).find(b=>b.dataset.ib===active.dataset.ib)||feed);
    }else if(active?.dataset.ib==='older')focus(feed);
    positionJump();
  }
  async function readThread(action='replace'){
    const r=activeRoom();
    if(!r||reading&&action!=='replace')return;
    const id=++detailRun;
    const params={room:r.room,...filter};
    const prepend=action==='older',refresh=action==='refresh',preserve=action==='preserve';
    if(prepend){
      if(!more||!before)return;
      params.before=before;
      const b=$('[data-ib=older]');
      if(b){b.disabled=true;b.textContent='加载中…';}
    }else if(around)params.around=around;
    reading=true;
    if(!prepend&&!refresh&&!preserve){
      messages=[];more=false;before=null;unseenTail=false;
      feed.innerHTML=loading('正在读取消息');positionJump();
    }
    feed.setAttribute('aria-busy','true');
    try{
      const dto=await api('thread',params);
      if(!selected(r.room)||id!==detailRun)return;
      if(dto.room!==r.room||!Array.isArray(dto.messages))throw new Error('会话已变化，请刷新重试。');
      if(!prepend){
        if(refresh&&!nearEnd()&&!filtered()&&!around){
          unseenTail=true;positionJump();return;
        }
        headSeq=r.seq;headCount=r.count;unseenTail=false;
      }
      more=dto.more&&Number.isSafeInteger(dto.before);
      before=dto.before;
      timeline(dto.messages,{prepend,preserve});
      if(!prepend&&!refresh&&!preserve&&animate()&&feed.animate)feed.animate(
        [{opacity:.2,transform:'translateY(5px)'},{opacity:1,transform:'none'}],{duration:255,easing:'cubic-bezier(.2,.8,.2,1)'});
    }catch(e){
      if(!selected(r.room)||id!==detailRun)return;
      if(!prepend&&[400,404].includes(e.status)){
        messages=[];more=false;before=null;unseenTail=false;
        feed.innerHTML=around?fail('原消息已不可见，请返回最新消息。'):fail('当前消息已不可见，请重新读取。','retry');
        positionJump();
      }else if(prepend||refresh||preserve){
        toast(errorText(e)+(prepend?' 若消息已撤回，请重新查找。':''));
        const b=$('[data-ib=older]');
        if(b){b.disabled=false;b.innerHTML=svg('up',15)+'加载更早消息';}
      }else feed.innerHTML=fail(errorText(e),'retry');
    }finally{
      if(live()&&id===detailRun){reading=false;feed.setAttribute('aria-busy','false');}
    }
  }
  function resetSearch(next={},person='',target=null){
    closeSheet();filter=next;selectedMember=person;around=target;
    renderQuery();void readThread();
  }
  function closeSheet(){
    ++sheetRun;
    watchMembers=null;
    disposeRoster?.();disposeRoster=null;
    if(sheet.open)sheet.close();
    sheet.replaceChildren();
  }
  function swap(mode){
    if(mobile.matches&&animate()&&thread.animate){
      const section=mode?$('.ib-reader'):$('.ib-list');
      section.animate([{opacity:.34,transform:'translateX('+(mode?9:-9)+'px)'},{opacity:1,transform:'none'}],
        {duration:310,easing:'cubic-bezier(.15,.8,.2,1)'});
    }
  }
  function enter(room,{push=false,person='',around:target=null}={}){
    if(!live()||!state?.rooms.some(r=>r.room===room))return;
    if(room===current){focus(feed);return;}
    closeSheet();
    if(push&&mobile.matches&&!history.state?.thread){
      try{history.pushState({stardust:'rooms',thread:true,top:0},'');}catch{}
    }
    const entering=!current;
    current=previous=room;
    headSeq=headCount=0;
    root.classList.add('ib-detail');
    thread.hidden=false;
    $('.ib-blank').hidden=true;
    editor.value=drafts.get(room)||'';
    list();renderHeader();
    resetSearch(person?{person}:{},person,Number.isSafeInteger(target)&&target>0?target:null);
    if(entering)swap(true);
    if(push&&mobile.matches)focus($('.ib-back'));
  }
  function leaveThread(){
    if(!current)return;
    const id=current;
    closeSheet();
    ++detailRun;current='';messages=[];reading=false;editor.value='';
    root.classList.remove('ib-detail');
    feed.replaceChildren();thread.hidden=true;
    for(const selector of ['.ib-header','.ib-strip','.ib-query','.ib-post'])$(selector).replaceChildren();
    delete $('.ib-header').dataset.ibId;
    selectedMember='';filter={};around=null;
    const blank=$('.ib-blank');
    blank.hidden=false;
    blank.innerHTML=fail('选择左边的会话即可查看聊天记录。');
    list();swap(false);
    if(mobile.matches)focus($$('.ib-row').find(node=>node.dataset.ibId===id)||quick);
  }
  function back(){
    if(history.state?.thread){history.back();return;}
    leaveThread();
  }
  function onPop(e){
    if(!live()||e.state?.stardust!=='rooms')return;
    if(e.state.thread&&previous)enter(previous);
    else if(mobile.matches)leaveThread();
  }
  function checkWidth(){
    if(!current&&!mobile.matches&&state?.rooms.length)enter(state.rooms[0].room);
    positionJump();
  }

  function updateRooms(next,force){
    if(!live())return;
    state=next;
    unavailable=false;
    syncLabel();
    for(const room of drafts.keys())if(!state.rooms.some(r=>r.room===room))drafts.delete(room);
    if(current&&!activeRoom())leaveThread();
    list();
    if(!state.rooms.length){
      $('.ib-blank').innerHTML=fail('暂无可以管理的会话。');
      return;
    }
    if(!current){
      const direct=init&&initialRoom&&state.rooms.some(r=>r.room===initialRoom);
      if(init&&initialRoom&&!direct)toast('这个会话已不可见。');
      if(direct)enter(initialRoom,{push:true,person:initialPerson||'',around:initialSeq});
      else if(!mobile.matches)enter(state.rooms[0].room);
      init=false;
      return;
    }
    const r=activeRoom();
    const end=nearEnd();
    renderHeader();
    if(end&&!reading&&atLatest())scrollEnd();
    if(reading)return;
    const changed=headSeq!==r.seq||headCount!==r.count;
    const active=messages.some(m=>['received','planning','dispatching'].includes(m.decision?.state));
    if(force||changed||active){
      if(around&&(force||changed||active))void readThread('preserve');
      else if(changed&&(r.count<headCount||r.seq<headSeq||r.count===headCount))void readThread('preserve');
      else if(force&&!messages.length)void readThread();
      else if(atLatest()&&end)void readThread('refresh');
      else if(changed){unseenTail=true;positionJump();}
      else if(force)void readThread('preserve');
    }
  }
  async function readRooms(force=false){
    if(!live())return;
    if(roomsTask)return roomsTask;
    refreshed=Date.now();
    root.classList.toggle('ib-loading',force);
    roomsTask=(async()=>{
      try{
        const dto=await api('rooms');
        if(live()){
          if(!dto||!Array.isArray(dto.rooms))throw new Error('没有读到会话，请刷新。');
          updateRooms(dto,force);
        }
      }catch(e){
        if(!live())return;
        unavailable=true;syncLabel();
        if(!state){
          rows.innerHTML=fail(errorText(e),'refresh');
          $('.ib-blank').innerHTML=fail('暂时无法读取消息。');
        }else{
          renderHeader();
          if(force)toast(errorText(e));
        }
      }finally{
        roomsTask=null;
        if(live())root.classList.remove('ib-loading');
      }
    })();
    return roomsTask;
  }
  function schedule(){
    clearTimeout(timer);
    if(!live()||document.hidden)return;
    timer=setTimeout(async()=>{
      if(available()&&!writing&&!reading)await readRooms();
      else if(!document.hidden&&sheet.open&&watchMembers&&!root.closest('[inert]'))await watchMembers();
      schedule();
    },20000);
  }
  function visible(){
    clearTimeout(timer);
    if(available()&&!writing&&!reading&&Date.now()-refreshed>=12000)void readRooms();
    else if(!document.hidden&&sheet.open&&watchMembers&&!root.closest('[inert]'))void watchMembers();
    schedule();
  }

  function showSheet(title,body){
    closeSheet();
    sheet.innerHTML='<div class="ib-sheet-head"><h2 id="ib-sheet-label">'+title+'</h2>'+
      btn('dismiss','close','关闭面板')+'</div><div class="ib-scroller">'+body+'</div>';
    sheet.showModal();
    return sheetRun;
  }
  const field=(key,value)=>'<div class="ib-field"><dt>'+key+'</dt><dd>'+escape(value)+'</dd></div>';
  function details(){
    const r=activeRoom();
    if(!r)return;
    showSheet('会话详情','<div class="ib-profile">'+avatar(displayName(r),r.number,r.type)+'<div><strong>'+label(displayName(r))+
      '</strong><small>'+roomType(r)+' · '+escape(r.number)+'</small></div></div>'+
      '<dl>'+field('最近消息',r.at?when(r.at):'暂无')+field('可见消息',fmt(r.count)+' 条')+
      field('机器人发出',fmt(r.mine)+' 条')+field('未读来信',fmt(r.unread)+' 条')+'</dl>'+
      '<div class="ib-menu">'+
      [['mode','tune','回复模式 · '+get(badge,r.mode,'自动回复')],['members','people',r.type==='group'?'查看群成员与发言人':'查看联系人'],
       ['find','search','查找消息'],['notes','memory','会话记忆'],['events','info','回复与操作记录'],['control','shield','运行控制']].map(([action,k,name])=>
        '<button type="button" data-ib="'+action+'">'+svg(k)+name+svg('chevron',15)+'</button>').join('')+'</div>');
  }
  function messageInfo(seq){
    const m=messages.find(m=>m.seq===seq);
    if(!m)return;
    showSheet('消息详情','<dl>'+field('发言人',m.name||m.sender)+(m.sender?field('QQ 号',m.sender):'')+
      field('发送时间',when(m.at,'Asia/Shanghai',true))+field('来源',m.legacy?'历史消息':m.mine&&m.decision?.chosen==='manual'?'手动发送':m.mine?'机器人回复':'来信')+
      '</dl><div class="ib-menu">'+
      (!m.mine&&m.sender?'<button type="button" data-ib="author" data-ib-seq="'+seq+'">'+svg('person')+'只看这位成员的消息'+svg('chevron',15)+'</button>':'')+
      (m.decision?'<button type="button" data-ib="explain" data-ib-seq="'+seq+'">'+svg('info')+'查看回复详情'+svg('chevron',15)+'</button>':'')+
      '<button type="button" data-ib="anchor" data-ib-seq="'+seq+'">'+svg('quote')+'查看消息前后文'+svg('chevron',15)+'</button></div>');
  }
  function explain(seq){
    const m=messages.find(m=>m.seq===seq);
    if(!m?.decision)return;
    const d=m.decision;
    const selected=get({audio:'日语语音',text:'文字',sticker:'表情包',manual:'手动文字'},d.chosen,'');
    const reason=d.state==='joined'?'已与相邻发言合并处理':d.reason==='empty-draft'?'没有可发送的内容，未提交给 QQ。模型没有说明留空的原因。':
      d.trace?.stopped?'本次处理已停止，不会自动补发。':get(reasons,d.reason,'未记录详细原因');
    showSheet('回复详情','<div class="ib-reason"><strong>'+get(decisions,d.state,'处理记录')+'</strong><p>'+reason+'</p></div>'+
      '<dl>'+field('发言人',m.name||m.sender)+field('发送时间',when(m.at,'Asia/Shanghai',true))+
      explainTrace(d).map(([k,v])=>field(k,v)).join('')+
      (!d.trace&&d.reason==='empty-draft'?field('触发方式','没有对应记录'):'')+
      (selected?field('回复形式',selected):'')+'</dl>'+
      (d.state==='held'?'<p class="ib-note">请先核对 QQ 内的实际送达情况。系统不会自动重试。</p>'+
        '<div class="ib-menu"><button type="button" data-ib="receipts">'+svg('info')+'核对本会话投递记录'+svg('chevron',15)+'</button></div>':''));
  }
  function modeSheet(){
    const r=activeRoom();
    if(!r)return;
    const descriptions={
      auto:r.type==='group'?'按群聊唤醒、点名和连续对话设置响应。':'继续响应这位联系人的新消息。',
      mention:'只回应直接点名或回复机器人的新消息。',
      paused:'保留新消息，暂停自动回复和手动发送。'
    };
    showSheet('会话回复模式','<p class="ib-note">'+roomType(r)+' · '+label(displayName(r))+' · '+escape(r.number)+'</p>'+
      '<div class="ib-options">'+Object.keys(badge).filter(k=>k!=='mention'||r.type==='group').map(k=>
        '<button type="button" data-ib="set-mode" data-ib-key="'+k+'" aria-pressed="'+(r.mode===k)+'" '+(r.mode===k?'disabled':'')+'>'+
        svg(k==='paused'?'pause':k==='mention'?'person':'mode',21)+'<span><strong>'+badge[k]+'</strong><small>'+descriptions[k]+'</small></span>'+
        (r.mode===k?svg('check',17):'')+'</button>').join('')+'</div>'+
      '<p class="ib-note">只影响本会话。恢复后从新消息开始，不补发。全局暂停时仍受全局设置限制。</p>'+
      '<div class="ib-options"><button type="button" data-ib="preferences">'+svg('mode',21)+'<span><strong>'+
      (r.type==='group'?'群聊参与率与语音':'本会话语音')+'</strong><small>'+escape(roomSummary(r))+'</small></span>'+svg('chevron',15)+'</button>'+
      '<button type="button" data-ib="voice-status">'+svg('mic',21)+'<span><strong>语音使用情况</strong>'+
        '<small>查看冷却、用量和最近判断</small></span>'+svg('chevron',15)+'</button></div>');
  }
  async function voiceStatus(){
    const r=activeRoom();
    if(!r)return;
    const {room}=r;
    const id=showSheet('语音使用情况','<p class="ib-note">'+roomType(r)+' · '+label(displayName(r))+'</p>'+
      '<div class="ib-voice" role="status">'+loading('正在读取本机用量')+'</div>'+
      '<div class="ib-menu"><button type="button" data-ib="voice-log">'+svg('time')+'查看本会话语音记录'+svg('chevron',15)+'</button>'+
      '<button type="button" data-ib="voice-status">'+svg('refresh')+'刷新使用情况</button>'+
      '<button type="button" data-ib="mode">'+svg('back')+'返回回复模式</button></div>');
    try{
      const d=await api('voice.status',{room});
      if(!selected(room)||id!==sheetRun||!sheet.open)return;
      $('.ib-voice').innerHTML=voicePanel(d,room)+'<p class="ib-note">本会话冷却 '+fmt(d.cooldown/1000)+
        ' 秒。可用时仍以文字为主，是否合成取决于本轮内容和个人偏好。</p>';
    }catch(e){
      if(selected(room)&&id===sheetRun&&sheet.open)$('.ib-voice').innerHTML=fail(errorText(e));
    }
  }
  function roomSummary(r){
    const wake=r.wake>=0?r.wake+'%':'跟随全局 '+state.wake+'%';
    const audio=r.textOnly?'关闭语音':'语音跟随全局'+(state.speech?'':'（已关闭）');
    return (r.type==='group'?'随机参与 '+wake+' · ':'')+audio;
  }
  function preferences(){
    const r=activeRoom();
    if(!r||writing||unavailable)return;
    const {room}=r,revision=state.revision,group=r.type==='group';
    const id=showSheet('会话表达','<p class="ib-note">'+roomType(r)+' · '+label(displayName(r))+' · '+escape(r.number)+'</p>'+
      '<form class="ib-filters ib-pref" autocomplete="off">'+(group?
        '<label>普通群消息随机参与率（%）<input name="wake" type="number" inputmode="numeric" min="0" max="100" step="1" placeholder="跟随全局 '+
        escape(state.wake)+'%" value="'+(r.wake>=0?escape(r.wake):'')+'"></label>'+
        '<p class="ib-note">留空跟随全局，填 0 关闭随机参与。仅在自动回复模式生效，点名和连续对话仍单独判断。</p>':'')+
      '<label>日语语音<select name="voice"><option value="inherit">跟随全局'+(state.speech?'':'（当前已关闭）')+'</option>'+
      '<option value="off"'+(r.textOnly?' selected':'')+'>本会话关闭语音</option></select></label>'+
      '<p class="ib-note">语音受全局开关、冷却和用量上限约束。关闭语音仍可使用表情。</p>'+
      '<div class="ib-filter-actions"><button type="button" data-ib="inherit">跟随全局</button>'+
      '<button type="submit" class="ib-action" disabled>保存设置</button></div></form>');
    const form=$('.ib-pref'),save=form.querySelector('[type=submit]');
    const values=()=>({wake:group&&form.elements.wake.value!==''?form.elements.wake.valueAsNumber:-1,
      textOnly:form.elements.voice.value==='off'});
    const update=()=>{
      const data=values();
      save.disabled=!form.checkValidity()||data.wake===(r.wake??-1)&&data.textOnly===!!r.textOnly;
    };
    form.addEventListener('input',update);
    form.addEventListener('change',update);
    form.querySelector('[data-ib=inherit]').onclick=()=>{
      if(group)form.elements.wake.value='';
      form.elements.voice.value='inherit';update();
    };
    form.addEventListener('submit',event=>{
      event.preventDefault();
      if(!selected(room)||id!==sheetRun||save.disabled||!form.reportValidity())return;
      void changeRoom('room.settings',null,{...values(),revision});
    });
  }
  const rosterTabs=active=>'<div class="ib-tabs ib-roster-tabs" role="group" aria-label="群成员范围">'+
    [['members','历史发言人'],['roster','当前成员']].map(([key,title])=>'<button type="button" data-ib="'+key+
      '" aria-pressed="'+(key===active)+'" '+(key===active?'disabled':'')+'>'+title+'</button>').join('')+'</div>';
  // The device may have returned from sleep or lost its network since the
  // conversation was opened. Only a local status read can lift this notice.
  function memberNotice(info){
    const box=$('.ib-member-state'),tab=$('.ib-roster-tabs [data-ib=roster]');
    if(!box||!tab)return;
    const ok=info?.ready&&info.roster==='available';
    tab.disabled=!ok;
    const title=!info?'未能读取主机状态':!info.ready?linkTitle(info.link):
      info.roster==='waiting'?'等待新连接':
      info.roster==='cooldown'?'暂时无法核对名册':info.roster==='reading'?'名册正在读取':
      info.roster==='unsupported'?'此连接未提供名册':'等待核对当前成员';
    const detail=info?.roster==='cooldown'&&info.retryAt>info.at?
      '北京时间 '+time(info.retryAt)+':'+digits(date(info.retryAt).getUTCSeconds())+' 后可重试。历史记录仍可查。':
      info?.roster==='unsupported'?'当前仅提供历史发言人。':
      '可继续查看历史发言人。恢复后请点「当前成员」。';
    box.hidden=!!ok;
    const html=ok?'':'<span><strong>'+escape(title)+'</strong>'+escape(detail)+'</span>'+
      '<button type="button" data-ib="member-status">'+svg('refresh',16)+'刷新状态</button>';
    const key=title+detail+ok;
    if(box.dataset.notice!==key){
      const active=box.contains(document.activeElement);
      box.dataset.notice=key;box.innerHTML=html;
      if(active)focus(ok?tab:box.querySelector('button'));
    }
  }
  function updateMemberLink(info){
    if(!state||!info)return;
    // The status projection doesn't grant send permission. Re-read all
    // conversation gates after recovery before showing a composer again.
    if(!info.ready){
      state={...state,ready:false,link:info.link};
      syncLabel();renderHeader();
    }else if(!state.ready||unavailable)void readRooms();
  }
  function watchRoom(room,id,apply){
    let pending;
    const active=()=>selected(room)&&sheetRun===id&&sheet.open&&!document.hidden;
    watchMembers=()=>{
      if(pending||!active())return pending;
      const button=$('[data-ib=member-status]');
      if(button)button.disabled=true;
      pending=api('room.status',{room}).then(info=>{
        if(!active())return;
        updateMemberLink(info);
        apply(info);
      },error=>{
        if(!active())return;
        if([400,401,403,404].includes(error.status)){leaveThread();void readRooms();return;}
        unavailable=true;syncLabel();renderHeader();
        apply(null);
      }).finally(()=>{pending=null;if(button)button.disabled=false;});
      return pending;
    };
  }
  const ranks={owner:'群主',admin:'管理员',member:'群成员',unknown:'未提供'};
  function memberRow(p){
    const role=get({owner:'群主',admin:'管理员'},p.role,'');
    const badge=role?'<em class="ib-rank">'+role+'</em>':'';
    return '<button type="button" data-ib="'+(p.role?'member-info':'person')+'" data-ib-id="'+escape(p.person)+'">'+
      avatar(p.name,p.person)+'<span><span class="ib-person-name"><strong>'+label(p.name||p.person)+'</strong>'+badge+'</span>'+
      (p.nickname&&p.name!==p.nickname?'<small class="ib-alias">'+label(p.nickname)+'</small>':'')+
      '<small>'+escape(p.person)+(p.friend?' · 好友':'')+'</small></span>'+
      (p.count?'<span>'+fmt(p.count)+' 条<small>'+stamp(p.at)+'</small></span>':
        '<span class="ib-silent">无记录</span>')+svg('chevron',15)+'</button>';
  }
  function currentRoster(){
    const r=activeRoom();
    if(r?.type!=='group')return;
    const {room}=r;
    const id=showSheet('群成员','<div class="ib-member-list">'+rosterTabs('roster')+'<div class="ib-roster-controls">'+
      searchField('who','搜索群名片、昵称或号码')+
      '<div class="ib-roster-filter"><select aria-label="筛选当前成员">'+
      [['all','全部成员'],['leaders','群主与管理员'],['active','有发言记录'],['quiet','无发言记录']].map(([k,title])=>
        '<option value="'+k+'">'+title+'</option>').join('')+'</select><span role="status"></span></div></div>'+
      '<div class="ib-roster-page"></div></div><div class="ib-member-card" hidden></div>');
    const input=$('.ib-who'),select=$('.ib-roster-filter select'),status=$('.ib-roster-filter span');
    const area=$('.ib-roster-page'),scroll=$('.ib-scroller');
    const current=()=>selected(room)&&id===sheetRun&&sheet.open;
    const list=$('.ib-member-list'),card=$('.ib-member-card');
    const life=new AbortController();
    let timer,expiry,run=0,page=1,composing=false,members=[],priorTop=0,origin,snapshot=0,until=0,resume;
    disposeRoster=()=>{
      ++run;clearTimeout(timer);clearTimeout(expiry);life.abort();
      members=[];resume=origin=null;
    };
    function clear(){
      ++run;clearTimeout(timer);clearTimeout(expiry);
      members=[];status.textContent='';origin=null;
      card.onclick=null;card.replaceChildren();card.hidden=true;list.hidden=false;
      input.disabled=select.disabled=true;
      scroll.scrollTop=0;
    }
    function expire(reason='名册已过期，请重新读取。'){
      if(!current())return;
      clear();watchMembers=null;resume=null;snapshot=0;until=0;input.value='';
      area.innerHTML=fail(reason,'roster');
    }
    watchRoom(room,id,info=>{
      if(!current()||resume)return;
      if(!info)return expire('未连上主机，已隐藏名册。请重新读取。');
      if(!info.ready||info.roster==='cooldown'||info.roster==='unsupported')return void people('members');
      if(snapshot&&info.snapshot!==snapshot)return expire('名册已更新或过期，请重新读取。');
    });
    function conceal(){
      if(!current()||resume)return;
      resume={person:origin?.dataset.ibId,top:origin?priorTop:scroll.scrollTop,q:input.value};
      clear();composing=false;input.value='';
      area.innerHTML=loading('等待核对群成员');
    }
    function reveal(){
      if(!current()||document.hidden||!resume)return;
      if(!snapshot||Date.now()>=until)return expire();
      const saved=resume;resume=null;input.value=saved.q;
      void load(page,saved);
    }
    document.addEventListener('visibilitychange',()=>document.hidden?conceal():reveal(),{signal:life.signal});
    window.addEventListener('pagehide',conceal,{signal:life.signal});
    window.addEventListener('pageshow',reveal,{signal:life.signal});
    window.addEventListener('offline',()=>expire('网络已断开。恢复连接后请重新读取。'),{signal:life.signal});
    function inspect(button){
      const member=members.find(m=>m.person===button.dataset.ibId);
      if(!member||!current())return;
      if(Date.now()>=until)return expire();
      priorTop=scroll.scrollTop;origin=button;
      list.hidden=true;card.hidden=false;
      card.innerHTML='<button type="button" class="ib-return" data-ib="member-back">'+svg('back',17)+'返回当前成员</button>'+
        '<div class="ib-person-card">'+avatar(member.name,member.person)+'<div><strong>'+label(member.name)+'</strong>'+
        '<small>'+get(ranks,member.role,'未提供')+' · '+escape(member.person)+'</small></div></div>'+
        '<dl>'+field('群名片',member.card||'未提供')+field('昵称',member.nickname||'未提供')+
        field('本群可见发言',fmt(member.count)+' 条')+
        (member.count?field('最近发言',when(member.at,'Asia/Shanghai',true)):'')+'</dl>'+
        (member.count?'<div class="ib-menu"><button type="button" data-ib="member-messages">'+svg('search')+
          '查看本群发言'+svg('chevron',15)+'</button><button type="button" data-ib="member-notes">'+svg('memory')+
          '查看本群记忆'+svg('chevron',15)+'</button></div>':'<p class="ib-note">这位成员在本群还没有可见发言。</p>');
      scroll.scrollTop=0;focus(card.querySelector('button'));
      card.onclick=e=>{
        if(!current()||card.hidden)return;
        if(Date.now()>=until)return expire();
        const key=e.target.closest('button')?.dataset.ib;
        if(key==='member-back'){
          card.onclick=null;card.hidden=true;card.replaceChildren();list.hidden=false;scroll.scrollTop=priorTop;focus(origin);
        }else if(member.count&&key==='member-messages')resetSearch({person:member.person},member.name);
        else if(member.count&&key==='member-notes'){closeSheet();openPage('memory',{room,person:member.person});}
      };
    }
    async function load(requested,saved){
      if(!current()||resume||document.hidden)return;
      const n=++run;
      const q=input.value.trim(),kind=select.value;
      const started=Date.now();
      clearTimeout(expiry);members=[];origin=null;
      status.textContent='';
      area.innerHTML=loading('正在读取群成员');
      scroll.scrollTop=0;
      try{
        const d=await api('roster',{room,kind,page:requested,q,...(snapshot?{snapshot}:{})});
        if(!current()||run!==n)return;
        if(snapshot&&d.at!==snapshot)return expire();
        snapshot=d.at;
        until=Math.min(until||Infinity,started+d.remaining);
        if(Date.now()>=until)return expire();
        expiry=setTimeout(expire,until-Date.now());
        input.disabled=select.disabled=false;
        members=d.members;
        page=d.page;
        status.textContent=q||kind!=='all'?fmt(d.matched)+' / '+fmt(d.total)+' 人':fmt(d.total)+' 位成员';
        const nav='<div class="ib-roster-nav"><button type="button" data-dir="-1" '+(page<=1?'disabled':'')+'>上一页</button>'+
          '<span>'+fmt(page)+' / '+fmt(d.pages)+'</span><button type="button" data-dir="1" '+(page>=d.pages?'disabled':'')+'>下一页</button></div>';
        area.innerHTML='<p class="ib-note">'+time(d.at)+' 读取 · 管理成员 '+fmt(d.managers)+' 人 · 有记录 '+fmt(d.active)+' 人</p>'+
          '<p class="ib-note">不含机器人与受限账号。点成员查看资料和本群记录。名册最多缓存 3 分钟。</p>'+
          (d.pages>1?nav:'')+'<div class="ib-roster">'+(d.members.map(memberRow).join('')||fail('没有符合条件的当前成员。'))+'</div>'+
          (d.pages>1&&d.members.length>5?nav:'');
        if(saved){
          scroll.scrollTop=saved.top;
          const button=[...area.querySelectorAll('[data-ib=member-info]')].find(b=>b.dataset.ibId===saved.person);
          if(button)inspect(button);
        }
      }catch(e){
        if(!current()||run!==n)return;
        if(e.status===410)return expire();
        if(e.status===503){
          clear();area.innerHTML=loading('正在核对名册状态');
          const retry=run;
          await watchMembers?.();
          if(!current()||run!==retry)return;
          return expire('暂时无法核对当前成员，请稍后重试。仍可查看历史发言人。');
        }
        expire(errorText(e));
      }
    }
    const search=()=>{
      ++run;clearTimeout(timer);
      if(!composing)timer=setTimeout(()=>load(1),300);
    };
    input.addEventListener('compositionstart',()=>{composing=true;clearTimeout(timer);++run;});
    input.addEventListener('compositionend',()=>{composing=false;search();});
    input.addEventListener('input',search);
    input.addEventListener('keydown',e=>{
      if(e.key==='Enter'&&!e.isComposing&&!composing){e.preventDefault();clearTimeout(timer);void load(1);}
    });
    select.addEventListener('change',()=>{clearTimeout(timer);void load(1);});
    area.addEventListener('click',e=>{
      const person=e.target.closest('[data-ib=member-info]');
      if(person){clearTimeout(timer);inspect(person);return;}
      const b=e.target.closest('button[data-dir]');
      if(!b||b.disabled)return;
      clearTimeout(timer);void load(page+Number(b.dataset.dir));
    });
    input.disabled=select.disabled=true;
    void load(1);
  }
  async function people(action){
    const room=current;
    const r=activeRoom();
    if(!r)return;
    const listView=action==='members';
    const title=listView?r.type==='group'?'群成员':'私聊联系人':'查找聊天记录';
    const id=showSheet(title,loading('正在读取发言人'));
    let entries=[],problem='',status;
    try{
      const data=await api('members',{room});
      entries=Array.isArray(data)?data:data.members;
      status=data.status;
    }catch(e){problem=errorText(e);}
    if(!selected(room)||id!==sheetRun||!sheet.open)return;
    const container=$('.ib-scroller');
    if(listView){
      const tabs=r.type==='group'?rosterTabs('members'):'';
      if(problem){container.innerHTML=fail(problem,'members');return;}
      container.innerHTML=tabs+(tabs?'<div class="ib-member-state" role="status" hidden></div>':'')+searchField('who','搜索昵称或号码')+
        '<p class="ib-note">'+(tabs?'历史发言人可能已离群。':'')+'点选后查看该联系人的可见消息。</p><div class="ib-roster"></div>';
      if(tabs){
        updateMemberLink(status);
        memberNotice(status);
        watchRoom(room,id,memberNotice);
      }
      const field=$('.ib-who');
      function show(){
        const q=field.value.trim().toLocaleLowerCase();
        $('.ib-roster').innerHTML=entries.filter(p=>[p.name,p.person].some(v=>String(v).toLocaleLowerCase().includes(q)))
          .map(memberRow).join('')||fail('暂无匹配的发言人');
      }
      show();
      field.addEventListener('input',show);
    }else{
      const choices=filter.person&&!entries.some(p=>p.person===filter.person)?
        [{person:filter.person,name:selectedMember},...entries]:entries;
      container.innerHTML='<form class="ib-filters" autocomplete="off">'+
        '<label>关键词<input type="search" name="q" maxlength="100" placeholder="搜索此会话" spellcheck="false" value="'+escape(filter.q)+'"></label>'+
        '<label>发言人<select name="person"><option value="">全部发言人</option>'+
        choices.map(p=>'<option value="'+escape(p.person)+'" '+(filter.person===p.person?'selected':'')+'>'+escape(p.name||p.person)+' · '+escape(p.person)+'</option>').join('')+'</select></label>'+
        (problem?'<p class="ib-note">未能载入成员，可使用其他条件查找。</p>':'')+
        '<label>消息类型<select name="kind">'+Object.entries(kinds).map(([k,v])=>
          '<option value="'+k+'" '+(filter.kind===k?'selected':'')+'>'+v+'</option>').join('')+'</select></label>'+
        '<label>日期（北京时间）<input type="date" name="day" max="'+day(Date.now())+'" value="'+escape(filter.day)+'"></label>'+
        '<div class="ib-filter-actions"><button type="button" data-ib="latest">清除筛选</button>'+
        '<button type="submit" class="ib-action">'+svg('search',16)+'查找</button></div></form>';
      $('.ib-filters').addEventListener('submit',event=>{
        event.preventDefault();
        if(!selected(room)||id!==sheetRun)return;
        const params={};
        for(const [k,val] of new FormData(event.currentTarget)){
          if(val.trim()&&!(k==='kind'&&val==='all'))params[k]=val.trim();
        }
        resetSearch(params,choices.find(p=>p.person===params.person)?.name||params.person||'');
      });
      if(!mobile.matches)focus($('.ib-filters input'));
    }
  }

  async function changeRoom(op,mode,data){
    const r=activeRoom();
    if(writing||!r||unavailable||op==='room.mode'&&(!Object.hasOwn(badge,mode)||mode===r.mode))return;
    const {room}=r;
    const revision=state.revision;
    const isMode=op==='room.mode';
    const prefs=op==='room.settings';
    writing=true;
    closeSheet();renderHeader();
    try{
      if(prefs&&!await confirm({title:'保存本会话的表达设置？',detail:roomType(r)+' · '+displayName(r)+' · '+r.number+'\n\n'+
        roomSummary({...r,...data})+'\n仅对之后的新消息生效，尚未提交的自动回复会停止。',action:'确认保存'}))return;
      if(isMode&&!await confirm({title:'切换为「'+badge[mode]+'」',detail:roomType(r)+' · '+displayName(r)+'\n'+
         (r.type==='group'?'群号':'QQ 号')+' '+r.number+'\n\n'+(mode==='paused'?'保留历史，暂停本会话回复。':'只处理之后的新消息，不会补发。'),
         action:'确认切换',danger:mode==='paused'}))return;
      if(!selected(room))return;
      const result=await api(op,prefs?{room,...data}:isMode?{room,mode,revision}:{room,seq:r.seq});
      if(!live())return;
      if(prefs){state.revision=result.revision;r.wake=data.wake;r.textOnly=data.textOnly;}
      else if(isMode){state.revision=result.revision;r.mode=mode;}
      else r.unread=0;
      list();renderHeader();
      toast(prefs?'会话表达设置已更新':isMode?'会话回复模式已更新':'已将当前消息标为已读');
    }catch(e){
      if(live())toast(errorText(e));
    }finally{
      if(live()){
        writing=false;
        renderHeader();
        await readRooms();
      }
    }
  }

  async function preview(){
    const r=activeRoom();
    const value=editor.value;
    if(writing||!gateOpen(r)||!value.trim()||value.length>500)return;
    const room=r.room;
    let committing=false;
    writing=true;renderHeader();
    try{
      const started=performance.now();
      const ticket=await api('text.preview',{room,text:value});
      if(!selected(room))return;
      if(!ticket?.ticket||String(ticket.number)!==String(r.number)||!Number.isFinite(ticket.expires)||!ticket.text){
        toast('预览信息有变化，请核对会话后再操作。');return;
      }
      const detail='将以机器人身份实际发送至'+roomType(r)+'\n'+compact(ticket.name)+'\n'+
        (r.type==='group'?'群号':'QQ 号')+' '+ticket.number+'\n\n发送内容\n'+ticket.text;
      const ok=await confirm({title:'确认手动发信',detail,action:'确认发送',danger:true});
      if(!ok||!selected(room))return;
      if(!gateOpen(activeRoom())||editor.value!==value||performance.now()-started>=60000){
        toast('预览已失效，请重新核对收件人和内容。');return;
      }
      committing=true;
      const result=await api('text.send',{ticket:ticket.ticket});
      if(!live())return;
      if(result.state==='sent'){
        drafts.delete(room);
        if(selected(room)){editor.value='';resetSearch();}
        toast('机器人已发出这条消息。');
      }else if(result.state==='stopped'){
        toast('发送已停止。请先核对 QQ 记录，系统不会重试。');
      }else{
        pending.set(room,true);
        toast('未收到明确回执，请先查看 QQ，切勿重复发送。');
      }
    }catch(e){
      if(!live())return;
      if(committing)pending.set(room,true);
      toast(committing?'未能核实送达，请先核对 QQ 记录。':errorText(e)+'。请核对后再操作。');
    }finally{
      if(live()){
        writing=false;renderHeader();list();
        if(committing)await readRooms();
      }
    }
  }
  async function confirmCheck(){
    const room=current;
    if(!pending.has(room))return;
    if(await confirm({title:'已核对送达情况？',detail:'仅关闭这条提示并清空原草稿。不会再次发送，也不会更改主机上的投递记录。',action:'已核对'})&&selected(room)){
      pending.delete(room);drafts.delete(room);editor.value='';renderHeader();list();
    }
  }
  function chooseTab(key){
    tab=key;
    for(const node of $$('.ib-tabs button'))node.setAttribute('aria-pressed',String(node.dataset.ibKey===tab));
    list(true);
  }
  root.addEventListener('click',event=>{
    if(event.target===sheet){
      const rect=sheet.getBoundingClientRect();
      if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)closeSheet();
      return;
    }
    const b=event.target.closest('button[data-ib]');
    if(!b||b.disabled||!root.contains(b))return;
    const {ib:action,ibId:id,ibKey:key,ibSeq:index}=b.dataset;
    const seq=Number(index);
    switch(action){
      case 'tab':chooseTab(key);break;
      case 'refresh':if(!writing)void readRooms(true);break;
      case 'enter':enter(id,{push:true});break;
      case 'back':back();break;
      case 'dismiss':closeSheet();break;
      case 'members':case 'find':void people(action);break;
      case 'member-status':void watchMembers?.();break;
      case 'roster':currentRoster();break;
      case 'details':details();break;
      case 'info':messageInfo(seq);break;
      case 'anchor':resetSearch({},'',seq);break;
      case 'explain':explain(seq);break;
      case 'mode':modeSheet();break;
      case 'preferences':preferences();break;
      case 'voice-status':void voiceStatus();break;
      case 'voice-log':closeSheet();openPage('events',{room:current,speech:true});break;
      case 'set-mode':void changeRoom('room.mode',key);break;
      case 'seen':void changeRoom('room.seen');break;
      case 'latest':resetSearch();break;
      case 'retry':void readThread();break;
      case 'older':if(!reading)void readThread('older');break;
      case 'jump':if(unseenTail)resetSearch();else feed.scrollTo({top:feed.scrollHeight,behavior:animate()?'smooth':'instant'});break;
      case 'quote':
        if(findMessage(seq))locate(seq);
        else if(seq>0)resetSearch({},'',seq);
        break;
      case 'person':
        resetSearch({person:id},b.querySelector('strong')?.textContent||id);
        break;
      case 'author':{
        const author=messages.find(m=>m.seq===seq);
        if(author?.sender&&!author.mine)resetSearch({person:author.sender},author.name||author.sender);
        break;
      }
      case 'control':closeSheet();openPage('control');break;
      case 'events':case 'receipts':closeSheet();openPage('events',{room:current,held:b.dataset.ib==='receipts'});break;
      case 'notes':closeSheet();openPage('memory',{room:current});break;
      case 'preview':void preview();break;
      case 'confirm-check':void confirmCheck();break;
    }
  },{signal});
  quick.addEventListener('input',()=>list(true),{signal});
  sheet.addEventListener('close',()=>{if(!sheet.open){++sheetRun;watchMembers=null;disposeRoster?.();disposeRoster=null;sheet.replaceChildren();}},{signal});
  editor.addEventListener('input',()=>{
    const wasAtEnd=nearEnd();
    if(current){if(editor.value)drafts.set(current,editor.value);else drafts.delete(current);}
    updateEditor();
    if(wasAtEnd)scrollEnd();
  },{signal});
  root.addEventListener('keydown',e=>{
    if(e.isComposing||e.keyCode===229||document.querySelector('dialog[open]'))return;
    if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)&&e.target===editor){
      e.preventDefault();void preview();
    }
    if(e.key==='Escape'){
      if(e.target===quick&&quick.value)return;
      if(e.target===editor){editor.blur();return;}
      if(!atLatest())resetSearch();
      else if(mobile.matches&&current)back();
    }
  },{signal});
  const resizeObserver=new ResizeObserver(()=>{
    if(!live()||!current)return;
    if(pinned&&atLatest()&&!reading)scrollEnd();
    else positionJump();
  });
  resizeObserver.observe(feed);
  feed.addEventListener('scroll',()=>{pinned=nearEnd();positionJump();},{signal,passive:true});
  window.addEventListener('popstate',onPop,{signal});
  document.addEventListener('visibilitychange',visible,{signal});
  window.addEventListener('online',visible,{signal});
  mobile.addEventListener('change',checkWidth,{signal});
  void readRooms();schedule();
  const dispose=()=>{
    envelope.abort();resizeObserver.disconnect();
    clearTimeout(timer);
    ++detailRun;closeSheet();
    drafts.clear();pending.clear();
    editor.value='';state=null;messages=[];current=previous='';filter={};
    root.replaceChildren();
    root.classList.remove('ib-detail','desk-inbox','ib-loading');
  };
  dispose.dirty=()=>drafts.size>0;
  dispose.locate=(room,seq)=>{
    if(!live()||writing||!Number.isSafeInteger(seq)||seq<1)return false;
    if(!state?.rooms.some(item=>item.room===room))return false;
    if(room===current)resetSearch({},'',seq);
    else enter(room,{push:true,around:seq});
    return true;
  };
  dispose.refresh=()=>readRooms(true);
  return dispose;
};
