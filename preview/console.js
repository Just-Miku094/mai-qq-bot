'use strict';

(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const text = v => String(v ?? '').replace(/[&<>"']/g, s => ({ '&': '&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[s]);
  const num = n => Number.isFinite(n) ? Math.max(0, n) : 0;
  const fmt = n => Number.isFinite(n) ? n.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) : '—';
  const pct = (v,t) => t ? fmt(100 * num(v) / t) + '%' : '—';
  const ratio = (v,t) => t > 0 ? Math.max(0, Math.min(100, num(v)*100/t)) : 0;
  const total = (list,key) => list.reduce((a,r) => a + num(r[key]),0);
  const when = (n,zone='Asia/Shanghai',seconds=false) => {
    if (!n || !Number.isFinite(Number(new Date(n)))) return '时间未知';
    return new Intl.DateTimeFormat('zh-CN',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',
      hour:'2-digit',minute:'2-digit',second:seconds?'2-digit':undefined,hourCycle:'h23'}).format(n).replaceAll('/','.');
  };
  const captured = () => when(data.at,'Asia/Shanghai',true);
  const md = str => /^(\d{4}-)?\d\d-\d\d$/.test(str) ? str.slice(-5).replace('-', '/') : '—';
  const cnDate = s => /^\d{4}-\d\d-\d\d$/.test(s)?Number(s.slice(5,7))+' 月 '+Number(s.slice(-2))+' 日':'—';

  const icons = {
    logout:'M10 4H5q-2 0-2 2v12q0 2 2 2h5M10 12h11M16 7l5 5-5 5',
    home:'M3 10 12 3l9 7v9a2 2 0 0 1-2 2h-5v-7h-4v7H5a2 2 0 0 1-2-2Z',
    message:'M20.5 11.6a8.7 8.7 0 0 1-9 8.1c-1.5 0-2.5-.2-3.6-.6L3 21l1.4-5A8.2 8.2 0 0 1 3 11.5 8.6 8.6 0 0 1 11.8 3a8.6 8.6 0 0 1 8.7 8.6Z M8 10h8 M8 14h5',
    rooms:'M5 15H3V4h14v10H9l-4 3Z M18 8h3v10h-2v3l-4-3h-5',
    memory:'M12 6Q7 3 2 5v14q4-2 10 1 6-3 10-1V5q-5-2-10 1Zm0 0v14 M16 8v5l2-1 1.5 1V8',
    people:'M10 12a4 4 0 1 0-.01 0M2 21c0-4.3 3-6 8-6 4.1 0 7 1.8 7 6M17 4a4 4 0 0 1 0 7.6M18 15c3.5.9 4 3.4 4 5',
    person:'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21c0-4.2 3-6 8-6s8 1.8 8 6',
    voice:'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4',
    cabin:'M2 11 12 3l10 8M5 10v9m14-9v9M9 19v-6h5v6M3 20q2-2 5 0t5 0 5 0 4 0M17 6V3h2v4',
    migration:'M7 5H4a2 2 0 0 0-1 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M9 3h6a1 1 0 0 1 1 1v3H8V4a1 1 0 0 1 1-1ZM8 14l3 3 5-6',
    shield:'M12 2 3.5 5.5V11c0 5 4.6 9.4 8.5 11 4.5-2 8.5-6 8.5-11V5.5Z M8.5 12l2.4 2.5 5-5.5',
    lock:'M5 10h14v11H5ZM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
    search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
    motion:'M3 9h8a3 3 0 1 0-3-3M2 13h16a3 3 0 1 0-3-3M4 17h8a2.5 2.5 0 1 1-2.5 2.5',
    close:'M6 6l12 12M6 18 18 6',
    menu:'M3 6h18M3 12h18M3 18h13',
    refresh:'M4 12a8 8 0 0 1 14-5l2 2M20 4v5h-5M20 12a8 8 0 0 1-14 5l-2-2M4 20v-5h5',
    calendar:'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2Zm3-3v6m8-6v6M3 11h18M8 15h2m4 0h2',
    arrow:'M4 12h16M14 6l6 6-6 6',
    chevron:'M9 6l6 6-6 6',
    more:'M5 11h.1v.1H5ZM12 11h.1v.1H12ZM19 11h.1v.1H19Z',
    check:'M4 12l5 5L20 6',
    info:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5M12 7.5h.01',
    pin:'M12 22C9 18 4.5 14.5 4.5 10a7.5 7.5 0 1 1 15 0C19.5 15 15 18 12 22ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    photo:'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 16l6-6 5 5 3-3 4 4M17 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
    sticker:'M20 13V7q0-4-4-4H7Q3 3 3 7v10q0 4 4 4h6ZM20 13h-4q-3 0-3 3v5M8 8v1m6-1v1M8 13q1.5 1.5 3 1',
    saved:'M5 5q0-2 2-2h10q2 0 2 2v16l-7-4-7 4Z M9 10l2 2 4-5',
    cloud:'M8 19a5.5 5.5 0 0 1-1-11 6 6 0 0 1 11 2 4.6 4.6 0 1 1-.4 9Z',
    mic:'M9 6a3 3 0 0 1 6 0v6a3 3 0 1 1-6 0ZM5 11a7 7 0 1 0 14 0M12 18v4m-4 0h8',
    sun:'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2',
    waves:'M2 7q2-3 5 0t5 0 5 0 5 0M2 12q2-3 5 0t5 0 5 0 5 0M2 17q2-3 5 0t5 0 5 0 5 0',
    time:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v6l4 2',
    data:'M21 6a9 3.5 0 1 1-18 0 9 3.5 0 1 1 18 0ZM3 6v12a9 3.5 0 0 0 18 0V6M3 12a9 3.5 0 0 0 18 0',
    heart:'M12 21C0 13 0 8 4 5q4-3 8 1 4-4 8-1c4 3 4 8-8 16Z',
    up:'M6 18 18 6M6 6h12v12'
  };
  const icon = (key,px=20) => '<svg aria-hidden="true" class="i" width="'+px+'" height="'+px+'" viewBox="0 0 24 24" stroke="currentColor" stroke-width="'+(key==='more'?3.5:1.8)+'" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="'+icons[key]+'"/></svg>';
  const star = '<svg aria-hidden="true" class="twinkle" viewBox="0 0 42 40"><path fill="#ff8867" d="M17 2Q18 17 33 18Q18 19 17 36Q16 19 1 18Q16 17 17 2"/><path fill="#f6b675" d="M34 0Q34 8 42 8Q34 8 34 16Q34 8 26 8Q34 8 34 0"/></svg>';
  const pages = {
    home:    ['总览','home','首页 总览 消息趋势 分布 快照 总览 dashboard'],
    rooms:   ['会话统计','rooms','群聊 私聊 会话 记录 消息 发出 收到 图片 排行'],
    memory:  ['记忆与关系','memory','记忆 人物 印象 好友 关系 社交 档案 别名 复核'],
    voice:   ['表达与语音','voice','发言 表达 语音 TTS Fish Audio 贴纸 收藏 表情包 限流 唤醒 频率'],
    cabin:   ['生活模拟','cabin','江之岛 日本 小屋 生活 海景 精力 心情 活动 风景'],
    migration:['迁移核对','migration','核对 迁移 来源 快照 数据 校验 摘要 归档 排除 撤回 待审核'],
    access:  ['只读说明','shield','权限 只读 预览 连接 外发 Google Gemini 模型 QQ OneBot 密钥 保护 隐私 登录 退出 设备 到期']
  };
  const desk=document.documentElement.dataset.desk==='true'&&document.documentElement.dataset.remote==='true'&&
    location.protocol==='https:'&&!Object.hasOwn(window,'STARDUST_SNAPSHOT')&&window.StardustControl;
  let manager=false,disposeDesk,continuation,deskTimer;
  if(desk){
    pages.rooms=['会话管理','rooms','群聊 私聊 查找 成员 记录 消息 联系人 已读 发送 暂停'];
    pages.voice=['表达与语音','voice','回复概率 唤醒 语音 冷却 设置 戳一戳 Fish Audio'];
    pages.access=['登录与权限','shield','设备 口令 安全 退出 登录 访问卡 管理'];
    pages.control=['运行控制','motion','远程控制 暂停 恢复 消息 运行 调整 连接 服务 用量'];
    pages.events=['回复与操作记录','time','处理 原因 发送 回执 历史 故障 审计 日志'];
    pages.profile=['角色设定','person','角色卡 人设 说话习惯 编辑 恢复'];
    pages.stickers=['表情管理','sticker','表情包 已收藏 图片 暂停 恢复'];
    pages.analysis=['统计分析','data','分布 趋势 快照 汇总 历史 统计'];
  }
  const pageNames=desk?['home','rooms','memory','voice','cabin','control','events','profile','stickers','analysis','migration','access']:Object.keys(pages);
  const body = $('#page');
  const modal = $('#dialog');
  const tablet = matchMedia('(max-width: 800px)');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const shell = $('#work');
  const tabbar = $('#bottom');
  const shown = { day:7, period:'all', rooms:'all', order:'messages', offset:0, verify:'all', time:'morning', hidden:[], chart:'rooms' };
  const colors = ['blue','coral','teal','violet','gold'];
  const staticMode = Object.hasOwn(window,'STARDUST_SNAPSHOT');
  const remote=!staticMode&&document.documentElement.dataset.remote==='true'&&location.protocol==='https:';
  const canPublish=remote&&document.documentElement.dataset.publish==='true';
  const pulse=window.StardustPulse;
  const cooldown=pulse.cooldown(Date.now);
  let clockTimer,outcome,changes,linkState,rememberedUntil,pendingRead=false;
  if(remote)shown.period='week';
  let site = 'home', data = null, busy=false, motion=true, locked=false, toastTimer;
  const sum = (rows,k) => total(rows,k);
  const prefs = key => data.preferences[key];
  const regular = () => motion && !reduce.matches;
  const screen = () => desk?(manager?'远程管理':'管理待解锁'):remote?'远程只读':(staticMode?'离线':'只读')+'预览';
  const n = val => '<strong>'+fmt(val)+'</strong>';
  const btn = (text,page,clazz='jump') => '<button type="button" class="'+clazz+'" data-page="'+page+'">'+text+icon('arrow',16)+'</button>';
  const dot = color => '<span class="dot '+color+'"></span>';
  const tag = (label,color='teal') => '<span class="tag '+color+'">'+label+'</span>';
  const notice = (label,color='blue') => '<div class="notice '+color+'">'+icon('info',17)+'<span>'+label+'</span></div>';
  const pill = (label,active,attrs) => '<button type="button" class="choice" aria-pressed="'+!!active+'" '+attrs+'>'+label+'</button>';
  const tabs = (label,items) => '<div class="choices" role="group" aria-label="'+label+'">'+items.join('')+'</div>';
  const head = (title,tool='',description='') =>
    '<div class="heading"><div><h2>'+title+'</h2>'+(description?'<p>'+description+'</p>':'')+'</div>'+tool+'</div>';
  const stats = cards => '<div class="stat-grid">'+cards.map(([label,value,detail,key,color='blue',page,chart])=>{
    const start=page?'<button type="button" data-page="'+page+'"':'<div';
    const display=typeof value==='string'?value:fmt(value);
    return start+' class="stat panel '+color+'"><span class="stat-top"><span class="flair">'+icon(key,18)+'</span>'+label+
      (page?icon('up',16):'')+'</span><strong style="--digits:'+display.length+'">'+text(display)+'</strong><span class="stat-caption">'+detail+'</span>'+
      (chart||'')+(page?'</button>':'</div>');
  }).join('')+'</div>';
  const split = (a,b,style='') => '<div class="split '+style+'">'+a+b+'</div>';
  const panel = (html,cls='') => '<section class="panel section '+cls+'">'+html+'</section>';
  const detail = rows => '<dl class="detail">'+rows.map(([name,value,key])=>
    '<div><dt>'+(key?icon(key,17):'')+name+'</dt><dd>'+value+'</dd></div>').join('')+'</dl>';
  const bars = (rows,base) => '<div class="bars">'+rows.map(([label,value,c],i)=>{
    const pct=ratio(value,base ?? Math.max(...rows.map(r=>num(r[1]))));
    return '<div class="bar-group '+(c||colors[i%colors.length])+'"><div class="line-label"><span>'+label+'</span><b>'+fmt(value)+'</b></div><span class="bar"><span style="width:'+pct+'%"></span></span></div>';
  }).join('')+'</div>';

  function buildNav(){
    const link = key=>'<button type="button" data-page="'+key+'">'+icon(pages[key][1])+'<span>'+pages[key][0]+'</span></button>';
    $('#links').innerHTML='<div class="group-label">工作台</div>'+pageNames.slice(0,5).map(link).join('')+
      '<div class="group-label">管理</div>'+pageNames.slice(5).map(link).join('');
    tabbar.innerHTML=pageNames.slice(0,4).map((k,i)=>'<button type="button" data-page="'+k+'">'+icon(pages[k][1])+'<span>'+['总览','会话','记忆','表达'][i]+'</span></button>').join('')+
      '<button type="button" aria-label="更多页面" aria-controls="rail" aria-expanded="false" id="more">'+icon('more')+'<span>更多</span></button>';
    for(const [id,name] of Object.entries({dismissNav:'close',menu:'menu',refresh:'refresh',finder:'search'})) $('#'+id).innerHTML=icon(name);
    $('#mode').innerHTML=icon('lock',14)+(desk?'远程控制台':'只读预览');
    if(desk)$('.id-card small').textContent='远程控制台';
    if(remote){
      $('#refresh').title='更新快照';
      $('#refresh').setAttribute('aria-label','更新快照');
      $('#motion').insertAdjacentHTML('afterend','<button class="rail-switch" id="logout" type="button" title="退出登录" aria-label="退出登录">'+icon('logout',18)+'退出登录</button>');
    }
    if(staticMode){
      $('#refresh').disabled=true;
      $('#refresh').title='离线快照无需刷新';
      $('#refresh').setAttribute('aria-label','离线快照无需刷新');
    }
    try { motion=localStorage.getItem('stardust-motion')!=='off'; } catch {}
    updateMotion();
    drawer(false);
  }

  function updateMotion(){
    const on=regular();
    if(!on)stopRouteMotion();
    document.documentElement.classList.toggle('still',!on);
    const toggle=$('#motion');
    toggle.innerHTML=icon('motion',18)+(reduce.matches?'动效已减弱':'界面动效')+'<span class="switch" aria-hidden="true"></span>';
    toggle.title=reduce.matches?'跟随系统的减弱动态效果设置':'切换界面动效';
    toggle.setAttribute('role','switch');
    toggle.setAttribute('aria-checked',on);
    toggle.disabled=reduce.matches;
  }
  let drawerOpener;
  function drawer(show,focus=false){
    const active=tablet.matches&&show;
    const rail=$('#rail');
    const open=$('#menu'), extra=$('#more');
    if(active)drawerOpener=document.activeElement===extra?extra:open;
    $('.skip').inert=active;
    open.setAttribute('aria-expanded',active);
    extra.setAttribute('aria-expanded',active);
    rail.inert=tablet.matches&&!active;
    $('#veil').hidden=!active;
    document.body.classList.toggle('drawer',active);
    shell.inert=active;
    tabbar.inert=active;
    if(active)$('#dismissNav').focus({preventScroll:true});
    else if(focus && tablet.matches)(drawerOpener||open).focus({preventScroll:true});
    if(!active&&pendingRead)queueMicrotask(flushRead);
  }
  function toast(s){
    clearTimeout(toastTimer);
    $('#toast').textContent=s;
    toastTimer=setTimeout(()=>$('#toast').textContent='',3600);
  }
  function updateClock(){
    clearTimeout(clockTimer);
    if(!data||document.hidden||leaving)return;
    const {age,old,current,next}=pulse.freshness(data.at,Date.now());
    for(const el of $$('[data-age]')){
      if(el.textContent!==age)el.textContent=age;
      el.classList.toggle('older',old);
    }
    const issue=outcome?.problem;
    if(remote){
      paintLink();
      const live=desk&&desk.live(site);
      $('#refresh').classList.toggle('attention',!live&&(!!issue||old));
      const title=live?'刷新当前页面':(issue?outcome.title+' · ':'')+'更新快照 · '+age;
      $('#refresh').title=title;
      $('#refresh').setAttribute('aria-label',title);
    }
    if(site==='home'&&$('[data-period=latest]')){
      const latest=$('[data-period=latest]');
      if(latest.textContent!==(current?'今天':'快照日')){
        latest.textContent=current?'今天':'快照日';
        $('[data-period=previous]').textContent=current?'昨天':'前一天';
        updateSummary();
      }
    }
    const publish=$('[data-sync]',modal);
    const left=cooldown.left();
    if(modal.open&&publish){
      publish.disabled=left>0||busy;
      const hint=$('small',publish);
      const label=left?'约 '+left+' 秒后可再更新':'重新汇总并核对，每分钟可更新一次';
      if(hint.textContent!==label)hint.textContent=label;
    }
    const delay=modal.open&&publish&&left?1000:next;
    clockTimer=setTimeout(updateClock,Math.max(100,delay+20));
  }
  function setTop(){
    if(desk){
      const finder=$('#finder'),label=manager&&desk.messageFinder?'搜索页面和消息':'搜索页面';
      finder.setAttribute('aria-label',label);
      finder.title=label+'（Ctrl / ⌘ + K）';
      const hint=$('span',finder);
      if(hint)hint.textContent=label;
    }
    const at=captured();
    $('#stamp').innerHTML=icon('calendar',16)+'<span><span class="stamp-label">快照</span> '+text(at.replace(/^\d{4}\./,''))+'</span>'+
      (remote?'<span data-age></span>':'');
    $('#stamp').dateTime=new Date(data.at).toISOString();
    $('#stamp').title='数据截至 '+at+'（北京时间）';
    $('#stamp').setAttribute('aria-label',$('#stamp').title);
    $('#mode').innerHTML=icon('lock',14)+(data.demo?'示例 · ':'')+screen();
    $('#mode').title=screen()+(desk?'，查看登录与权限':'，查看只读说明');
    $('#mode').setAttribute('aria-label',$('#mode').title);
    $('#foot').innerHTML='<span>'+icon('lock',14)+'<span>'+(data.demo?'示例数据 · ':'')+(desk?'统计':'只读')+'快照 · '+text(at)+'（北京）</span></span>'+btn('迁移核对','migration','foot-link');
  }
  function activePage(){
    const title=$('#pageTitle');
    title.textContent=pages[site][0];
    if(site==='events'){
      const label=title.textContent;
      title.replaceChildren(...[label.slice(0,3),label.slice(3)].map(part=>{
        const phrase=document.createElement('span');
        phrase.className='title-phrase';
        phrase.textContent=part;
        return phrase;
      }));
    }
    document.title=pages[site][0]+' · 星尘 QQ Bot';
    if(desk){
      const live=desk.live(site);
      $('#stamp').hidden=live;
      $('#foot').hidden=live;
      if(live){
        $('#refresh').title='刷新当前页面';
        $('#refresh').setAttribute('aria-label','刷新当前页面');
        $('#refresh').classList.remove('attention');
      }
    }
    for(const el of $$('#links [data-page],#bottom [data-page]')){
      if(el.dataset.page===site) el.setAttribute('aria-current','page');
      else el.removeAttribute('aria-current');
    }
    $('#more').classList.toggle('active',pageNames.indexOf(site)>=4);
  }
  const routeAnimations=new Set();
  function stopRouteMotion(){
    for(const animation of routeAnimations)animation.cancel();
    routeAnimations.clear();
  }
  function historyPage(){
    const candidate=history.state?.stardust;
    return pageNames.includes(candidate)?candidate:'home';
  }
  function rememberPage(next){
    try{
      history.replaceState({stardust:site,top:scrollY},'');
      history.pushState({stardust:next,top:0},'');
    }catch{}
  }
  function navigate(next,restored){
    if(!data || !pageNames.includes(next))return;
    if(next!==site&&disposeDesk?.dirty?.()&&!window.confirm('还有未保存的修改或未发送的草稿。确定要离开并丢弃吗？')){
      continuation=null;
      if(restored!==undefined)try{history.pushState({stardust:site,top:scrollY},'');}catch{}
      return;
    }
    window.StardustPour?.cancel();
    if(modal.open)modal.close();
    drawer(false);
    stopRouteMotion();
    const direction=Math.sign(pageNames.indexOf(next)-pageNames.indexOf(site));
    if(direction&&restored===undefined)rememberPage(next);
    if(direction){
      site=next;
      shown.hidden=[];
      render();
    }
    window.scrollTo({top:Number.isFinite(restored)?Math.max(0,restored):0,behavior:'instant'});
    $('#pageTitle').focus({preventScroll:true});
    // Animate the visible content in place. Capturing a full page for every
    // route would flatten its backdrop and include the previous chat.
    if(!regular()||!direction||!body.animate)return;
    const topLevel=[...body.children].filter(el=>{
      const box=el.getBoundingClientRect();
      return box.height>0&&box.bottom>0&&box.top<innerHeight;
    });
    // Scale inward from the edge we came from. Translating a full-width
    // view horizontally can extend its scrollable bounds during entry.
    topLevel.forEach((item,i)=>{
      const transformOrigin=direction>0?'100% 0':'0 0';
      const animation=item.animate([
        {opacity:.58,transformOrigin,transform:'translateY(5px) scale(.992)'},
        {opacity:1,transformOrigin,transform:'none'}],
        {id:'console-route',duration:255,delay:Math.min(i,3)*18,fill:'backwards',easing:'cubic-bezier(.19,.8,.2,1)'});
      routeAnimations.add(animation);
      animation.oncancel=animation.onfinish=()=>routeAnimations.delete(animation);
    });
  }
  function block(label,button=false,title='暂时无法打开快照'){
    disposeDesk?.();disposeDesk=null;
    locked=true;data=null;site='home';
    clearTimeout(clockTimer);
    changes=outcome=null;
    linkState=null;
    clearTimeout(toastTimer);
    $('#toast').textContent='';
    drawer(false);
    if(modal.open)modal.close();
    for(const e of $$('[data-page],#finder,#more'))e.disabled=true;
    tabbar.hidden=true;
    $('#pageTitle').textContent='星尘';
    $('#stamp').replaceChildren();
    for(const key of ['datetime','aria-label','title'])$('#stamp').removeAttribute(key);
    $('#foot').innerHTML='';
    body.innerHTML=panel('<h2>'+title+'</h2><p>'+label+'</p>'+
      (button?'<button type="button" class="primary" data-retry>重新读取</button>':''),'blocked');
  }
  function validate(d){
    if(!d || ![1,2,3].includes(d.format) || (d.format===3&&!d.operation) || !Number.isFinite(d.at) || !Number.isFinite(new Date(d.at).getTime()) ||
      !['totals','preferences','state','notes','sessions','peers','integrations','byCategory','verification'].every(k=>d[k]&&typeof d[k]==='object') ||
      !Array.isArray(d.rooms) || !Array.isArray(d.activity?.days) || !d.activity.kinds ||
      !Array.isArray(d.verification.results)) throw new Error('invalid');
    if(['qq','model','fish','send'].some(key=>d.integrations[key]!==false)||
      Object.values(d.integrations).some(x=>x!==false))throw new Error('unsafe');
    return d;
  }
  let access='',cancelRead;
  function waiting(){
    for(const e of $$('[data-page],#finder,#more'))e.disabled=true;
    tabbar.hidden=true;
    body.innerHTML=panel('<div class="waiting-mark" aria-hidden="true">'+$('.brand .mark').outerHTML+'</div>'+
      '<h2>正在读取快照</h2><p role="status">正在核对主机上的匿名汇总。</p>'+
      '<button type="button" class="secondary" data-cancel-read hidden>取消等待</button>','waiting pending');
  }
  function obtainKey(){
    if(remote){
      if(location.hash)history.replaceState(history.state,'',location.pathname);
      return;
    }
    const fragment=new URLSearchParams(location.hash.slice(1));
    const key=fragment.get('key');
    if(key!==null){
      try{ history.replaceState(null,'',location.href.split('#')[0]); }catch{location.hash='';}
      try{ sessionStorage.removeItem('stardust-preview'); }catch{}
      if(!staticMode){
        access=key;
        try{ sessionStorage.setItem('stardust-preview',key); }catch{}
      }
    }
    if(!staticMode&&!access)try{ access=sessionStorage.getItem('stardust-preview')||''; }catch{}
  }
  async function load(update=false,quiet=false){
    if(busy||leaving)return;
    update=canPublish&&update===true;
    if(update&&cooldown.left())return refreshOptions();
    busy=true;
    pendingRead=false;
    const oldAt=data?.at;
    const started=Date.now();
    const before=data?.totals;
    const retry=!!$('[data-retry]');
    let cancelled=false,timedOut=false,delayed;
    $('#refresh').disabled=true;
    $('#refresh').classList.add('spin');
    if(update)$('#work').insertAdjacentHTML('beforeend','<div class="syncing" role="status">'+icon('refresh',18)+'正在从主机生成并核对快照…</div>');
    body.setAttribute('aria-busy','true');
    try {
      let payload;
      if(staticMode) payload=window.STARDUST_SNAPSHOT;
      else{
        const controller=new AbortController();
        if(!data)waiting();
        cancelRead=()=>{cancelled=true;controller.abort();};
        delayed=setTimeout(()=>{
          if(update||quiet)return;
          if(data)toast('仍在等待读取，当前数据截至 '+captured());
          else{
            const hint=$('.pending [role=status]');
            if(!hint)return;
            hint.textContent=remote?'连接较慢，仍在等候主机响应。':'主机响应较慢，请保持启动窗口开启。';
            $('[data-cancel-read]').hidden=false;
          }
        },1400);
        const timer=setTimeout(()=>{timedOut=true;controller.abort();},update?140000:11000);
        try{
          const response=await fetch(update?'/api/snapshot':'/api/overview',{method:update?'POST':'GET',referrerPolicy:update?'origin':'no-referrer',
            headers:update?{'X-Stardust-Intent':'console'}:access?{'x-stardust-preview':access}:{},cache:'no-store',
            credentials:remote?'same-origin':'omit',mode:'same-origin',redirect:'error',signal:controller.signal});
          if(response.status===401||response.status===403)throw new Error('denied');
          if(response.status===429){
            if(update)cooldown.start(response.headers.get('Retry-After'));
            throw new Error('busy');
          }
          if(response.status===503)throw new Error('unavailable');
          if(!response.ok)throw new Error('offline');
          if(remote){
            if(desk)verifyDesk(response);
            const expiry=response.headers.get('X-Stardust-Remembered-Until');
            const until=expiry!==null&&/^\d{1,15}$/.test(expiry)?Number(expiry):undefined;
            if(until!==rememberedUntil){
              rememberedUntil=until;
              for(const label of $$('[data-session-summary]'))label.textContent=sessionSummary();
            }
            const link=response.headers.get('X-Stardust-Link');
            const at=Date.parse(response.headers.get('Date'));
            const replies=response.headers.get('X-Stardust-Replies');
            linkState=link?{link,replies,at:Number.isFinite(at)?at:Date.now()}:null;
          }
          const wait=response.headers.get('X-Stardust-Wait');
          if(canPublish&&wait!=null){
            if(Number(wait)>0)cooldown.start(wait);
          }else if(update){
            const seconds=60-Math.floor((Date.now()-started)/1000);
            if(seconds>0)cooldown.start(seconds);
          }
          payload=await response.json();
        }finally{clearTimeout(timer);}
      }
      if(leaving)return;
      const next=validate(payload);
      if(data&&(next.at<oldAt||next.format<data.format||next.demo!==data.demo))throw new Error('stale');
      if(data&&oldAt===next.at){
        if(JSON.stringify(data)!==JSON.stringify(next))throw new Error('stale');
        if(remote&&(!quiet||outcome?.problem)){
          outcome={title:'已是最近发布的快照',body:'主机上还没有更新的统计。'};
        }
        if(!quiet)toast('暂无新快照，数据截至 '+captured());
        return;
      }
      // A room number belongs to one ranking only. Never replace the page
      // under a detail sheet with a different ranking.
      if(remote&&oldAt!=null&&detailOpen()){
        pendingRead=true;
        if(update)channel?.postMessage('published');
        return;
      }
      if(!data)site=remote?historyPage():'home';
      data=next;
      locked=false;
      for(const e of $$('[data-page],#finder,#more'))e.disabled=false;
      tabbar.hidden=false;
      if(oldAt==null)shown.offset=0;
      const y=window.scrollY;
      setTop();
      if(!desk||!disposeDesk||!desk.live(site)||oldAt==null){
        const checking=site==='home'&&document.activeElement?.dataset.dDo==='check';
        render();
        if(checking)$('#deskHome')?.focus({preventScroll:true});
      }
      if(oldAt!=null)window.scrollTo({top:y,behavior:'instant'});
      if(retry)$('#pageTitle').focus({preventScroll:true});
      if(oldAt!=null){
        const diff=data.totals.events-before.events;
        if(remote){
          changes={from:oldAt,to:data.at,rows:pulse.difference(before,data.totals)};
          outcome={title:update?'主机已发布新快照':'已载入新快照',body:''};
          if(update)channel?.postMessage('published');
        }
        toast('已更新至 '+captured()+(diff>0?'，新增 '+fmt(diff)+' 条消息记录':diff<0?'，消息记录减少 '+fmt(-diff)+' 条':'，消息记录数未变'));
      }
    } catch(err){
      if(leaving)return;
      if(linkState&&err.message!=='busy')linkState={link:'unknown',at:Date.now()};
      if(err.message==='denied'){
        if(remote)return leave();
        access='';
        try{sessionStorage.removeItem('stardust-preview');}catch{}
        block('预览凭据已失效或缺失。请从安全入口重新打开星尘。');
      }else if(err.message==='unsafe')block('连接状态不符合只读预览条件，请检查预览文件。');
      else if(staticMode)block('这份离线快照无法读取，请重新导出。');
      else if(data){
        const limited=err.message==='busy';
        const title=limited?'主机正在更新或刚完成更新':err.message==='stale'?'快照版本不符':
          timedOut?'主机响应超时':err.message==='invalid'?'快照字段不完整，暂时无法刷新':'暂时无法刷新';
        if(remote)outcome={title,problem:true,body:limited?'可以先读取已有快照，稍后再更新。':
          update?'未确认更新结果。请先读取已有快照，避免重复更新。':'已保留原来的数据，请检查网络后重新读取。'};
        if(!quiet)toast(limited?'主机正在更新或刚完成更新，请稍后读取已有快照。每分钟可更新一次。':title+'，仍显示 '+captured()+' 的数据');
      }
      else{
        const reason=cancelled?'可以随时重新读取，主机数据保持不变。':
          timedOut?'等候主机响应超时。请确认连接正常后重试。':
          err.message==='unavailable'?'主机暂时没有返回可用的快照。请稍后重试。':
          err.message==='invalid'?'快照字段不完整，请检查数据版本。':
          remote?'暂时无法连接主机，请检查网络后重试。':
          '无法连接到预览服务。请保持启动窗口开启，或从原入口重新打开。';
        block(reason,true,cancelled?'已取消等待':undefined);
        if(cancelled||retry)$('[data-retry]').focus({preventScroll:true});
      }
    }finally{
      clearTimeout(delayed);
      cancelRead=undefined;
      busy=false;
      $('#refresh').disabled=staticMode||(locked&&!$('[data-retry]'));
      $('#refresh').classList.remove('spin');
      $('.syncing')?.remove();
      body.setAttribute('aria-busy','false');
      updateClock();
      flushRead();
    }
  }

  function curve(points) {
    // 端点两侧使用水平切线，日间不会越过相邻采样极值。
    return points.map(([x,y],i)=>{
      if(!i)return 'M'+x+' '+y;
      const [a,b]=points[i-1],m=(a+x)/2;
      return 'C'+m+' '+b+' '+m+' '+y+' '+x+' '+y;
    }).join('');
  }
  const weekly = () => data.activity.days;
  function graph(view){
    const period=shown.day;
    const series=view==='speech'?[['outbound','发出总数','blue'],['voice','其中语音','coral']]:
      view==='media'?[['images','收发图片','teal'],['voice','发出语音','coral']]:
      [['inbound','收到','blue'],['outbound','发出','coral']];
    const heading=view==='speech'?'语音记录':view==='media'?'图片与语音':'消息趋势';
    const dates=weekly().slice(-period);
    const controls=tabs('统计天数',[7,3].map(v=>pill('近 '+v+' 天',period===v,'data-days="'+v+'"')));
    if (!dates.length) return panel(head(heading)+'<p class="empty">这份快照没有近期消息。</p>');
    const active=series.filter(([field])=>!shown.hidden.includes(field));
    const highest=Math.max(1,...dates.flatMap(d=>active.map(([key])=>num(d[key]))));
    const base=Math.pow(10,Math.floor(Math.log10(highest/4)));
    const step=Math.max(1, Math.ceil(base*([1,1.25,1.5,2,2.5,3,4,5,6,8,10].find(v=>v*base>=highest/4)??10)));
    const cap=4*step;
    const x=i=>dates.length===1?50:i/(dates.length-1)*100;
    const y=v=>100-100*num(v)/cap;
    const overlap=active.length===2&&dates.every(d=>d[active[0][0]]===d[active[1][0]]);
    const lines=active.map(([key,,color],i)=>{
      const path=curve(dates.map((v,i)=>[+(x(i)*10).toFixed(3),+(y(v[key])*2).toFixed(3)]));
      return '<g class="'+color+'"><defs><linearGradient id="shade-'+key+'" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--color)" stop-opacity=".2"/><stop offset="1" stop-color="var(--color)" stop-opacity=".01"/></linearGradient></defs>'+
        (dates.length>1?'<path d="'+path+' V200 H0Z" fill="url(#shade-'+key+')"/>':'')+
        '<path d="'+path+'" vector-effect="non-scaling-stroke" fill="none" stroke-linecap="round" stroke="var(--color)" stroke-width="2.5"'+(overlap&&i?' stroke-dasharray="5 8"':'')+'/></g>';
    }).join('');
    const keys=series.map(([key,label,color])=>'<button type="button" class="legend-key '+color+'" data-series="'+key+'" aria-pressed="'+(!shown.hidden.includes(key))+'">'+
      dot(color)+label+' <b>'+fmt(sum(dates,key))+'</b></button>').join('');
    const tiles=dates.map((d,i)=>{
      const tip=cnDate(d.date)+'，'+active.map(([key,label])=>label+' '+fmt(d[key])).join('，');
      const html=active.map(([key,label,color])=>'<span>'+dot(color)+label+' <b>'+fmt(d[key])+'</b></span>').join('');
      return '<button type="button" class="sample" aria-label="'+tip+'" aria-pressed="false" data-sample="'+i+
        '" style="left:'+x(i)+'%;--hit:'+Math.min(100,100/Math.max(1,dates.length-1))+'%">'+
        active.map(([key,,color])=>'<span class="plot-point '+color+'" style="top:'+y(d[key])+'%"></span>').join('')+
        '<span class="tick">'+md(d.date)+'</span><span aria-hidden="true" class="tooltip"><b>'+cnDate(d.date)+'</b>'+html+'</span></button>';
    }).join('');
    const axis=v=>v>=100000000?fmt(v/100000000)+'亿':v>=100000?fmt(v/10000)+'万':fmt(v);
    const ticks=Array.from({length:5},(_,i)=>axis(cap-step*i));
    const tick=ticks.map((v,i)=>'<div class="guide" style="top:'+i*25+'%"><span>'+v+'</span></div>').join('');
    return panel(head(heading,controls)+'<div class="series">'+keys+'</div><div class="chart-pad"><div class="plot" role="group" aria-label="'+heading+'" style="--gutter:'+Math.max(28,...ticks.map(v=>v.length*8+10))+'px">'+
      tick+'<svg class="line-chart" aria-hidden="true" viewBox="0 0 1000 200" preserveAspectRatio="none">'+lines+'</svg>'+tiles+'</div></div>'+
      '<button type="button" class="day-open" data-daily="'+(weekly().length-1)+'"><span>'+dayPreview(weekly().at(-1))+
      '</span><b>逐日明细'+icon('chevron',14)+'</b></button>','trend');
  }

  function dayPreview(d){
    const metric=site==='voice'?'发出语音 '+fmt(d.voice):site==='rooms'?'收发图片 '+fmt(d.images):
      '收发合计 '+fmt(d.inbound+d.outbound);
    return '<time>'+md(d.date)+'</time> '+metric;
  }
  function pointDay(sample){
    const button=$('[data-daily]');
    if(!button)return;
    const days=weekly();
    const index=sample?days.length-Math.min(shown.day,days.length)+Number(sample.dataset.sample):days.length-1;
    if(!days[index]||button.dataset.daily===String(index))return;
    button.dataset.daily=index;
    $('span',button).innerHTML=dayPreview(days[index]);
  }
  function dayDetails(index){
    const days=weekly(),d=days[index];
    const visible=d.inbound+d.outbound;
    const net=pulse.comparison(days,index);
    const note=index===days.length-1?'当天统计截至 '+captured().slice(-8)+'。':
      net===null?'这是近七天中最早的一天。':net===0?'收发总量与前一天持平。':
      '比 '+md(days[index-1].date)+(net>0?' 多 ':' 少 ')+fmt(Math.abs(net))+' 条。';
    const entries=[['收到消息',d.inbound,'message','blue'],['发出消息',d.outbound,'arrow','teal'],
      ['收发图片',d.images,'photo','violet'],['发出语音',d.voice,'mic','coral']];
    return '<h3>'+text(cnDate(d.date))+' · 周'+pulse.dayOfWeek(d.date)+'</h3>'+
      '<div class="day-total"><strong>'+fmt(visible)+'</strong> 条可见消息</div><p>'+note+'</p>'+
      '<dl class="daily-grid">'+entries.map(([key,v,glyph,color])=>'<div class="'+color+'"><dt>'+icon(glyph,16)+key+'</dt><dd>'+fmt(v)+'</dd></div>').join('')+'</dl>'+
      '<p class="voice-share">'+icon('voice',16)+(d.outbound?'语音占发出消息的 '+pct(d.voice,d.outbound):'当天没有发出消息')+'</p>';
  }
  function openDay(index){
    const days=weekly();
    if(!days[index])return;
    const strip=days.map((item,i)=>'<button type="button" data-date="'+i+'" aria-label="'+text(cnDate(item.date))+' 周'+pulse.dayOfWeek(item.date)+
      '" aria-pressed="'+(i===index)+'"><small>'+pulse.dayOfWeek(item.date)+'</small><b>'+text(item.date.slice(-2))+'</b></button>').join('');
    buildDialog('<section class="daily-sheet"><h2>逐日明细</h2>'+
      '<p class="caption">北京时间 · '+md(days[0].date)+' – '+md(days.at(-1).date)+'</p>'+
      '<div class="day-strip" role="group" aria-label="选择统计日期">'+strip+'</div>'+
      '<div class="daily-values" aria-live="polite" aria-atomic="true">'+dayDetails(index)+'</div></section>','逐日明细');
  }
  function selectDate(button){
    const index=Number(button.dataset.date);
    const values=$('.daily-values',modal);
    if(!values||!weekly()[index]||button.getAttribute('aria-pressed')==='true')return;
    for(const day of $$('[data-date]',modal))day.setAttribute('aria-pressed',day===button);
    values.innerHTML=dayDetails(index);
    const samples=$$('.sample',body);
    const sample=samples[index-(weekly().length-samples.length)];
    if(sample){
      clearSample(sample);
      sample.setAttribute('aria-pressed',true);
    }
    if(regular())values.animate?.([{opacity:.5,transform:'translateY(4px)'},{opacity:1,transform:'none'}],
      {duration:230,easing:'cubic-bezier(.18,.74,.23,1)'});
  }

  function ring(entries,title) {
    const max=entries.reduce((a,b)=>a+num(b[1]),0);
    let start=0;
    const paths=entries.map(([,v,color],i)=>{
      const p=ratio(v,max),gap=p<100?Math.min(1.1,p*.28):0;
      const path=p?'<circle class="'+color+'" r="43" cx="50" cy="50" fill="none" stroke="var(--color)" stroke-width="12" pathLength="100" stroke-dasharray="'+(p-gap)+' '+(100-p+gap)+'" stroke-dashoffset="'+(-start-gap/2)+'" data-slice="'+i+'"/>':'';
      start+=p;
      return path;
    }).join('');
    const buttons=entries.map(([label,val,color],i)=>'<button type="button" data-ring-item="'+i+'" class="ring-key '+color+'" aria-pressed="false" aria-label="'+label+' '+fmt(val)+'，占比 '+pct(val,max)+'">'+dot(color)+'<span>'+label+'</span><strong>'+fmt(val)+'</strong><small>'+pct(val,max)+'</small></button>').join('');
    return '<div class="composition" data-summary="'+fmt(max)+'" data-title="'+title+'"><div class="ring" style="--digits:'+Math.max(fmt(max).length,5)+'"><svg aria-hidden="true" viewBox="0 0 100 100"><circle cx="50" cy="50" r="43" stroke="var(--stroke)" stroke-width="12" fill="none"/>'+paths+
     '</svg><div class="ring-center"><strong>'+fmt(max)+'</strong><small>'+title+'</small></div></div><div class="ring-keys" role="group" aria-label="'+title+'分类">'+buttons+'</div></div>';
  }
  function distribution(){
    const k=data.activity.kinds;
    return panel(head('消息构成','<span class="ghost-label">收发合计 · 近 7 天</span>')+
      ring([['文字',k.text,'blue'],['图片',k.image,'teal'],['语音',k.voice,'coral'],['其他',k.other,'violet']],'消息总数'),'breakdown');
  }
  const labels = {
    desk:'书桌前',sleep:'睡觉',rest:'休息',walk:'散步',cook:'做饭',dinner:'吃饭',study:'学习',balcony:'阳台上',
    read:'阅读',bath:'洗澡',game:'玩游戏',music:'听音乐',window:'窗边',sofa:'沙发上',outside:'外出',other:'日常活动'
  };
  function summary(){
    const days=weekly();
    if(!days.length)return '快照中还没有近期消息。';
    if(shown.period==='all')return '累计归档 '+n(data.totals.events)+' 条消息，涵盖 '+n(data.totals.rooms)+' 个会话。';
    const rows=pulse.range(days,shown.period);
    const {current}=pulse.freshness(data.at,Date.now());
    const label=shown.period==='week'?'近 '+rows.length+' 天':shown.period==='previous'?
      (current?'昨天':'前一天'):(current?'今天':'快照日');
    return label+'收到 '+n(sum(rows,'inbound'))+' 条消息，发出 '+n(sum(rows,'outbound'))+' 条。';
  }
  function updateSummary(){
    const copy=$('.portal-hero .hero-summary');
    if(copy)copy.innerHTML=summary();
  }
  function paintLink(){
    const el=$('[data-link-check]');
    if(!el)return;
    el.disabled=busy;
    if(!linkState){el.hidden=true;return;}
    el.hidden=false;
    const {link,at,replies}=linkState;
    const stale=Date.now()-at>=300_000||at-Date.now()>60_000;
    const qq=link==='connected'?'QQ 已连接':link==='disconnected'?'QQ 未连接':'QQ 状态未知';
    const states={'legacy-paused':qq+' · 回复已暂停','legacy-open':qq+' · 旧版已启用',
      paused:'新版已暂停',checking:'新版正在连接',active:'QQ 已连接 · 新版运行中',
      degraded:'QQ 状态不稳 · 暂停回复',unstable:'QQ 在线 · 健康待确认',offline:'QQ 已离线',limited:'服务受限 · 暂停回复',blocked:'新版连接受阻',stale:'新版状态待核实'};
    const label=stale?'连接待检查':Object.hasOwn(states,replies)?states[replies]:qq;
    const stamp=when(at).slice(pulse.freshness(at,Date.now()).current?-5:5);
    const caption=label+' · '+stamp;
    if(el.dataset.label===caption)return;
    el.dataset.label=caption;
    el.classList.toggle('uncertain',stale||link!=='connected'||['legacy-paused','limited','paused'].includes(replies));
    el.innerHTML='<i aria-hidden="true"></i>'+text(caption)+icon('refresh',13);
    el.title='北京时间 '+when(at)+' 检查 OneBot 连接。点此重新检查并读取已有快照';
    el.setAttribute('aria-label',label+'，'+el.title);
  }
  function hostLine(){
    const held=data.totals.ackRequired+(data.operation?.held||0);
    const standalone=remote&&!(desk&&manager);
    if(!standalone&&!held)return '';
    return '<div class="host-line">'+(standalone?'<button type="button" data-link-check hidden></button>':'')+
      (held?'<button class="held-count" type="button" data-page="migration">'+icon('info',14)+fmt(held)+' 条发送待核对'+icon('chevron',13)+'</button>':'')+'</div>';
  }
  function scenic(cabin=false){
    const mood=shown.time;
    const illustrated=document.documentElement.dataset.illustrations==='true';
    const html='<div class="panorama" aria-hidden="true">'+(illustrated?window.drawStardustCoast(cabin ? mood : 'daylight'):'')+'</div>';
    const c=data.cabin;
    const sub=cabin
      ? c? (c.paused?'小屋已暂停':'活动记录 · '+(Object.hasOwn(labels,c.activity)?labels[c.activity]:'日常活动'))+'<br>'+text(when(c.at,'Asia/Tokyo'))+'（日本时间）':'快照中没有小屋活动数据'
      : summary();
    const toggle=tabs('海景配色',[['morning','晴空'],['evening','暮色'],['night','星夜']].map(([k,t])=>pill(t,k===mood,'data-light="'+k+'"')));
    const sync=desk?'<button class="primary" type="button" data-page="control">'+icon('motion',17)+'运行控制</button>':
      remote?'<button class="primary" type="button" data-refresh-options>'+icon('refresh',17)+'更新快照</button>':'';
    return '<section class="hero'+(cabin?' cabin-view '+mood:' portal-hero')+'">'+html+'<div class="hero-copy">'+
      '<span class="eyebrow"><span></span>'+(cabin?'ENOSHIMA · JAPAN':
        '<b class="hero-brand">STARDUST / QQ BOT</b><time class="hero-stamp" datetime="'+new Date(data.at).toISOString()+
        '" title="北京时间">'+(desk?'统计快照':staticMode?'离线快照':'只读快照')+' · '+text(captured().replace(/^\d{4}\./,''))+
        (remote?' <span data-age></span>':'')+'</time>')+'</span>'+
      '<h2>'+(cabin?'江之岛，神奈川':'QQ Bot 控制台')+star+'</h2><p class="hero-summary">'+sub+'</p>'+(cabin?'':hostLine())+
      (cabin?toggle:'<div class="hero-actions">'+sync+'<button class="'+(remote?'secondary':'primary')+'" type="button" data-page="rooms">'+icon('rooms',17)+'查看会话</button>'+
        '<button class="secondary" type="button" data-page="memory">'+icon('memory',17)+'记忆与关系</button>'+
        '<button class="secondary optional-hero" type="button" data-page="voice">'+icon('mic',17)+'表达与语音</button></div>')+'</div>'+
      (cabin?'<span class="place">海景插画 · 非实时天气</span>':'<div class="cover-art" aria-hidden="true"></div>')+'</section>';
  }
  function countChecks(){
    const v=data.verification;
    const done=v.results.filter(r=>r.source===r.target&&Number.isFinite(r.source)).length;
    return {expected:v.checks,done,matched:done===v.checks&&(v.indexMatches||v.rebuilt)&&v.results.length===v.checks&&v.checks>0};
  }
  function statusRow(){
    const {done,expected,matched}=countChecks();
    const ready=matched&&!data.totals.ackRequired&&!data.operation?.held;
    const label=!matched?'迁移结果待核对':ready?(data.operation?'接管时迁移已核验':'迁移核对通过'):'数量一致 · 发送结果待核对';
    return '<section class="panel status-row '+(ready?'teal':'coral')+'"><span class="flair">'+icon(ready?'shield':'info',20)+'</span><div><h2>'+label+'</h2><p>'+
      fmt(data.verification.sources)+' 个来源库 · '+fmt(done)+' / '+fmt(expected)+' 项数量一致 · '+(data.verification.rebuilt?'记忆索引已重建':data.verification.indexMatches?'印象索引一致':'印象索引待复核')+'</p></div>'+btn('查看明细','migration')+'</section>';
  }
  function spark(key,active){
    const days=weekly(),peak=Math.max(1,...days.map(d=>d[key]));
    const x=i=>4+i*12,y=d=>+(28-23*d[key]/peak).toFixed(2);
    const path=curve(days.map((d,i)=>[x(i),y(d)]));
    return '<svg class="spark" viewBox="0 0 80 34" aria-hidden="true">'+
      '<path fill="currentColor" opacity=".1" d="'+path+' V33 H4Z"/>'+
      '<path d="'+path+'" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'+
      '<circle cx="'+x(active)+'" cy="'+y(days[active])+'" r="3" fill="var(--paper)" stroke="currentColor" stroke-width="2"/></svg>';
  }
  function highlights(){
    const t=data.totals;
    const session=data.sessions;
    if(shown.period==='all'||!weekly().length)return stats([
      ['消息记录',t.events,'已隐藏 '+fmt(t.excluded)+' 条','message','blue','rooms'],
      ['会话',t.rooms,'群聊 '+fmt(session.group)+' · 私聊 '+fmt(session.private),'rooms','teal','rooms'],
      ['人物档案',t.people,'关系记录 '+fmt(data.byCategory.relationship_states)+' 条','people','violet','memory'],
      ['记忆条目',t.notes,'含 '+fmt(data.notes.impression)+' 条人物印象','memory','coral','memory']
    ]);
    const days=weekly(),i=days.length-(shown.period==='previous'?2:1);
    const rows=pulse.range(days,shown.period);
    const received=sum(rows,'inbound'),sent=sum(rows,'outbound'),images=sum(rows,'images'),voice=sum(rows,'voice');
    const share=(v,base,label)=>base?'占'+label+' '+pct(v,base):'暂无'+label;
    return stats([
      ['收到消息',received,'仅含可见消息','message','blue','rooms',spark('inbound',i)],
      ['发出消息',sent,share(sent,received+sent,'收发总数'),'arrow','teal','rooms',spark('outbound',i)],
      ['收发图片',images,'含收到和发出','photo','violet','rooms',spark('images',i)],
      ['发出语音',voice,share(voice,sent,'发出消息'),'mic','coral','voice',spark('voice',i)]
    ]);
  }
  function periodCaption(){
    const days=weekly(),end=days.at(-1)?.date;
    if(!days.length||shown.period==='all')return icon('data',17)+'累计数据';
    const label=shown.period==='week'?md(days[0].date)+' – '+md(end):
      shown.period==='previous'?md(days.at(-2).date)+' 全天':md(end)+' 截至 '+captured().slice(-8,-3);
    return icon('calendar',17)+text(label);
  }
  function overview(){
    const current=pulse.freshness(data.at,Date.now()).current;
    const periods=[['all','累计'],['week','近 7 天'],['previous',current?'昨天':'前一天'],['latest',current?'今天':'快照日']];
    const buttons=periods.map(([mode,label])=>pill(label,shown.period===mode,'data-period="'+mode+'"')).join('');
    return '<section class="overview" aria-label="数据速览"><div class="period-head"><h2>'+periodCaption()+'</h2>'+
      '<div class="periods choices" role="group" aria-label="速览范围" style="--slot:'+periods.findIndex(([mode])=>mode===shown.period)+'">'+buttons+
      '</div></div><div class="highlights" aria-live="polite" aria-atomic="true">'+highlights()+'</div></section>';
  }
  function selectPeriod(button){
    if(!button||shown.period===button.dataset.period)return;
    shown.period=button.dataset.period;
    const options=$$('[data-period]');
    $('.periods').style.setProperty('--slot',options.indexOf(button));
    for(const item of options)item.setAttribute('aria-pressed',item===button);
    $('.period-head h2').innerHTML=periodCaption();
    $('.highlights').innerHTML=highlights();
    updateSummary();
    if(regular())$$('.highlights .stat').forEach((card,i)=>card.animate?.([
      {opacity:.62,transform:'translateY(7px) scale(.984)'},{opacity:1,transform:'none'}
    ],{duration:300,delay:i*28,easing:'cubic-bezier(.16,.82,.19,1)',fill:'backwards'}));
  }
  function home(){
    const header=scenic()+(desk?'<div id="deskHome" tabindex="-1"></div>':'');
    const top=desk&&manager?'<div class="dc-overview">'+header+'</div>':header;
    return top+overview()+split(graph('messages'),distribution(),'focus-grid')+statusRow();
  }

  function roomTable(){
    const toolbar=tabs('会话范围',[['all','全部'],['group','群聊'],['private','私聊']].map(([key,v])=>pill(v,shown.rooms===key,'data-scope="'+key+'"')));
    const rooms=data.rooms.filter(r=>shown.rooms==='all'||shown.rooms===r.type).sort((x,y)=>{
      const order=shown.order==='lastDay' ? String(y.lastDay).localeCompare(String(x.lastDay)) : num(y[shown.order])-num(x[shown.order]);
      return order || num(x.number)-num(y.number);
    });
    const size=8, pages=Math.max(1,Math.ceil(rooms.length/size));
    shown.offset=Math.min(shown.offset,pages-1);
    const fields=[['messages','消息数'],['outbound','发出'],['lastDay','最近记录']];
    const controls='<label class="order">排序<select id="order" aria-label="会话排序">'+fields.map(([key,v])=>'<option value="'+key+'"'+(shown.order===key?' selected':'')+'>'+v+'</option>').join('')+'</select></label>';
    const high=Math.max(1,...rooms.map(r=>num(r.messages)));
    const list=rooms.slice(shown.offset*size,(shown.offset+1)*size).map(r=>'<button type="button" class="room" data-room="'+num(r.number)+'">'+
      '<span class="name"><span class="flair '+(r.type==='group'?'teal':'blue')+'">'+icon(r.type==='group'?'people':'person',16)+'</span>'+roomLabel(r)+'</span>'+
      '<span class="room-value"><span class="bar blue" aria-hidden="true"><span style="width:'+ratio(r.messages,high)+'%"></span></span><b>'+fmt(r.messages)+'</b></span>'+
      '<span>'+fmt(r.outbound)+'</span><span class="last-day">'+md(r.lastDay)+'</span>'+icon('chevron',14)+'</button>').join('');
    const pager=pages>1?'<div class="pager"><button class="secondary" type="button" data-move="-1"'+(shown.offset===0?' disabled':'')+'>上一页</button><span>'+(shown.offset+1)+' / '+pages+'</span>'+
      '<button class="secondary" type="button" data-move="1"'+(shown.offset>=pages-1?' disabled':'')+'>下一页</button></div>':'';
    return panel(head('会话明细',toolbar)+
      '<div class="table-intro"><span>仅统计可见记录 · '+fmt(rooms.length)+' 个会话</span>'+controls+'</div>'+
      (list?'<div class="room header"><span>匿名会话</span><span>消息数</span><span>发出</span><span class="last-day">最近记录</span></div>'+list+pager:'<p class="empty">这个范围内没有可见会话。</p>'),'section-rooms');
  }
  function roomLabel(r){return (r.type==='group'?'群聊':'私聊')+' '+String(num(r.number)).padStart(2,'0');}
  function roomInfo(r){
    const received=Math.max(0,r.messages-r.outbound);
    return '<span class="large-icon blue">'+icon(r.type==='group'?'people':'person',26)+'</span><h2>'+roomLabel(r)+'</h2>'+
      '<p class="caption">匿名编号按本次快照的可见消息量排列。</p>'+
      detail([['最近一次活动',text(r.lastDay)],['可见消息',fmt(r.messages)],['收到',fmt(received)],['发出',fmt(r.outbound)],['发出占比',pct(r.outbound,r.messages)]])+
      notice(desk?'这里仅展示统计分布。进入「会话管理」可以查看已授权的聊天记录。':'会话名称、账号和聊天正文不会出现在预览中。');
  }
  function rooms(){
    const t=data.totals;
    return stats([
      ['会话总数',t.rooms,'含 '+fmt(data.sessions.group)+' 个群聊','rooms','blue'],
      ['可见消息',sum(data.rooms,'messages'),'已剔除隐藏记录','message','teal'],
      ['收到的消息',sum(data.rooms,'messages')-sum(data.rooms,'outbound'),'仅可见记录','people','violet'],
      ['发出的消息',sum(data.rooms,'outbound'),'仅可见记录','arrow','coral']
    ])+split(graph('media'),panel(head('历史范围')+detail([
      ['归档消息数',fmt(t.events),'data'],['隐藏记录',fmt(t.excluded),'lock'],['其中已撤回',fmt(t.recalled),'message'],['历史排除区间',fmt(t.exclusions),'calendar']
    ])+'<p class="caption">隐藏记录只保留必要的元数据，不参与七日趋势。</p>'),'focus-grid')+roomTable();
  }

  function memory(){
    const t=data.totals;
    const a=data.readiness?.trends;
    const labels={fact:'事实',episode:'片段',preference:'偏好',profile:'资料',rule:'约定',project:'项目',commitment:'承诺',impression:'人物印象'};
    if(data.notes.other)labels.other='其他';
    const categories=Object.entries(labels).map(([k,v])=>[v,data.notes[k]]).sort((a,b)=>b[1]-a[1]);
    return stats([
      ['记忆条目',t.notes,'含 '+fmt(data.notes.impression)+' 条人物印象','memory','blue'],
      ['记忆版本',t.versions,'历史修订记录','time','teal'],
      ['人物档案',t.people,'含 '+fmt(t.aliases)+' 条别名','people','violet'],
      ['待复核',data.state.review,'不参与记忆检索','shield','coral']
    ])+split(panel(head('记忆分类',tag('共 '+fmt(t.notes)+' 条','blue'))+'<div class="columns">'+bars(categories,t.notes)+'</div>'),
      panel(head('记忆状态')+ring([['可用',data.state.active,'teal'],['待复核',data.state.review,'coral'],['归档',data.state.archive,'violet'],
        ...(data.state.withdrawn?[['已撤回',data.state.withdrawn,'blue']]:[])],'全部条目'),'breakdown'),'even')+
      split(panel(head('人物互动分布','','按人物档案中记录的接触次数分组')+bars([['0 – 1 次',data.peers.single],['2 – 9 次',data.peers.repeat],['10 – 49 次',data.peers.steady],['50 次及以上',data.peers.close]],t.people)),
        panel(head('关系记录')+detail([['人物与会话的关联',fmt(t.edges),'people'],['关系状态',fmt(data.byCategory.relationship_states),'heart'],['历史对话轮次',fmt(data.byCategory.turns),'message'],[data.verification.rebuilt?'已重建的记忆索引':'印象搜索索引',fmt(data.operation?.indexed??data.verification.indexed??data.verification.indexCount),'search']])+
        notice(desk?'统计按会话区分。解锁后可在「记忆与关系」查看并管理具体条目。':'已按会话区分记忆。预览只展示汇总数据，无法查看原文或个人资料。')),'even')+
      (a?split(panel(head('近期互动变化','','近七天与此前七天相比')+bars([
        ['发言增多',a.up,'teal'],['发言减少',a.down,'blue'],['次数相同',a.steady,'violet'],['样本较少',a.unknown,'gold']
      ],a.up+a.down+a.steady+a.unknown||1)),panel(head('统计口径')+
        '<ul class="bounds"><li><h3>按会话分别统计</h3><p>同一个人在不同会话中分开计数。每条记录只反映发言次数的变化。</p></li>'+
        '<li><h3>过滤不可见的消息</h3><p>只统计允许范围内的普通发言，跳过机器人、撤回和排除时段。两周合计不足三条的记录归入样本较少。</p></li></ul>'),'even'):'');
  }

  function voice(){
    const t=data.totals;
    const q=data.readiness;
    const voices=sum(weekly(),'voice'),sent=sum(weekly(),'outbound');
    return stats([
      ['近七日发出语音',voices,sent?'占发出消息的 '+pct(voices,sent):'暂无发出记录','mic','blue'],
      ['表情目录',t.stickers,'隐藏 '+fmt(t.hiddenStickers)+' 项','sticker','teal'],
      ['唤醒概率',fmt(prefs('wake'))+'%','普通群聊的基础设置','voice','violet'],
      ['回应决策',t.selected,'共 '+fmt(t.decisions)+' 条决策记录','message','coral']
    ])+split(graph('speech'),panel(head('语音设置',tag(prefs('speech')?'已启用':'未启用',prefs('speech')?'teal':'violet'))+
      detail([['冷却时间',fmt(prefs('cooldown')/1000)+' 秒','time'],['每小时总上限',fmt(prefs('speechHour'))+' 次','shield'],
        ['单会话每小时',fmt(prefs('speechRoom'))+' 次','rooms'],
        ...(q?[['快照前一小时调用',fmt(q.voiceHour)+' 次','mic'],['限流暂停',q.fishHold?'暂停中':'未记录','shield']]:[])])+
        notice('仅统计本地请求记录，查看这里不会调用 Fish Audio 或查询供应商余额。')),'focus-grid')+
      split(panel(head('表情收藏规则',tag(prefs('collect')?'自动收藏':'手动收藏','blue'))+detail([
        ['最少出现次数',fmt(prefs('minSightings'))+' 次'],['单会话每小时上限',fmt(prefs('collectRoom'))+' 个'],['每小时总上限',fmt(prefs('collectHour'))+' 个'],['每日总上限',fmt(prefs('collectDay'))+' 个']
      ])),panel(head('表情记录')+detail([['可见目录项',fmt(Math.max(0,t.stickers-t.hiddenStickers)),'sticker'],
        ['隐藏目录项',fmt(t.hiddenStickers),'lock'],['观察记录',fmt(data.byCategory.sticker_observations),'data'],
        ['随快照迁入原图',q?fmt(q.stickerFiles)+' 张':'未统计','photo']])+
        '<p class="caption">'+(desk?'进入「表情管理」可查看并停用已核验的原图。':'收藏目录只保留描述与标签。')+'缺少可信原图时，新版不能发送这些表情，也不会打开旧链接。</p>'),'even');
  }

  function cabin(){
    const c=data.cabin;
    const archive=data.byCategory;
    const stamp=c?.at??data.at;
    const clock=(zone,place)=>{
      const date=when(stamp,zone);
      return '<div class="local-clock"><span>'+place+'</span><strong>'+text(date.slice(-5))+'</strong><time datetime="'+new Date(stamp).toISOString()+'">'+text(date.slice(0,10))+'</time></div>';
    };
    const location=panel('<div class="location-title"><span class="large-icon blue">'+icon('pin',24)+'</span>'+
      '<div><p>日本 · 神奈川县</p><h2>江之岛</h2></div></div>'+
      '<div class="local-clocks">'+clock('Asia/Tokyo','日本时间')+clock('Asia/Shanghai','北京时间')+'</div>'+
      '<div class="location-detail">'+icon('time',17)+(c?'活动记录 · '+(Object.hasOwn(labels,c.activity)?labels[c.activity]:'日常活动'):'快照时间 · 暂无活动记录')+'</div>','location-pane');
    return location+scenic(true)+(c?split(panel(head('生活状态',tag(c.paused?'快照时已暂停':'快照记录','blue'))+
      bars([['精力',c.energy,'blue'],['心情',c.mood,'coral'],['饥饿度',c.hunger,'gold'],['整洁度',c.cleanliness,'teal']],100)+
      '<p class="caption">满刻度为 100。饥饿度越低，代表越饱。</p>'),
      panel(head('生活片段')+detail([
        ['小屋事件',fmt(c.events),'cabin'],['生活素材候选',fmt(archive['life-feed.candidates']),'saved'],['个人动态记录',fmt(archive['social-topology.ownMoments']),'photo']
      ])+notice('这里展示最近一次记录的状态。生活模拟使用日本时间，消息统计使用北京时间。','teal')),'even'):notice('快照中没有小屋状态，时钟显示的是快照采集时间。'));
  }
  const labelsForCheck = {
    stamp:'快照与设置',exclusions:'排除区间',rooms:'会话',entries:'消息记录',people:'人物档案',
    memberships:'会话关联',names:'人物别名',notes:'记忆条目',revisions:'记忆版本',
    stickers:'表情目录',voice_calls:'语音调用记录',decisions:'回应决策',archive:'历史归档'
  };
  function migration(){
    const v=data.verification,t=data.totals;
    const {done,matched,expected}=countChecks();
    const table=v.results.filter(r=>shown.verify==='all'||r.source!==r.target);
    const rows=table.map(r=>{
      const same=Number.isFinite(r.source)&&r.source===r.target;
      return '<tr><th scope="row">'+(Object.hasOwn(labelsForCheck,r.section)?labelsForCheck[r.section]:'其他项目')+'</th><td>'+fmt(r.source)+'</td><td>'+fmt(r.target)+'</td><td>'+tag(same?'一致':'有差异',same?'teal':'coral')+'</td></tr>';
    }).join('');
    return stats([
      ['来源库',v.sources,'迁移时读取的数据库','data','blue'],
      ['数量一致',fmt(done)+' / '+fmt(expected),matched?'包含摘要检查':'请核对明细','migration',matched?'teal':'coral'],
      [v.rebuilt?'可检索记忆':'印象索引',data.operation?.indexed??v.indexed??v.indexCount,v.rebuilt?'已按正式记录重建':v.indexMatches?'与正式目录一致':'与正式目录有差异','memory',v.indexMatches||v.rebuilt?'violet':'coral'],
      [data.operation?'发送待核对':'旧发件箱待确认',data.operation?.held??t.ackRequired,'不自动补发','lock','coral']
    ])+(t.ackRequired?notice('旧发件箱有 '+fmt(t.ackRequired)+' 条发送结果待核对。请在旧控制台核实是否送达。当前只显示统计，禁止接管，不会自动补发。','coral'):'')+
      (!v.indexMatches?(v.rebuilt?notice('旧版印象索引有 '+fmt(v.indexDrift)+' 条差异。新版已从正式记录重建索引，待复核记忆不会参与检索。','teal'):notice('印象索引和正式目录不一致，需要单独复核。','coral')):'')+
      (v.references?notice('用 '+fmt(v.references)+' 份旧记录的编号、会话和时间核实了 '+fmt(v.provenance.corroborated)+' 条记忆。没有从备份恢复聊天正文。','teal'):'')+
      (data.operation?notice('迁移核对记录于 '+text(when(data.operation.migrated))+'。当前统计来自新版工作库，接管后收到 '+fmt(data.operation.received)+' 条，确认发出 '+fmt(data.operation.sent)+' 条，其中语音 '+fmt(data.operation.voices)+' 条。',data.operation.held?'coral':'teal'):'')+
      (!data.operation&&v.provenance&&data.state.review?notice(fmt(data.state.review)+' 条记忆待复核。其中 '+fmt(v.provenance.missing)+' 条缺少引用的原始对话，'+
        fmt(data.state.review-v.provenance.missing)+' 条需核对会话归属、来源或排除时段。'+fmt(data.state.archive)+' 条归档记忆继续保留。','coral'):'')+
      panel(head('逐项核对',tabs('核对结果',['all','diff'].map((k,i)=>pill(i?'只看差异':'全部',k===shown.verify,'data-verify="'+k+'"'))),
      '按转换后的记录比对，独立检查印象索引。')+
      '<table><thead><tr><th>核对项</th><th>写入前</th><th>写入后</th><th>数量</th></tr></thead><tbody>'+rows+'</tbody></table>'+
      (!table.length?'<p class="empty">'+(shown.verify==='diff'?'没有发现数量差异。':'没有核对结果。')+'</p>':''))+
      split(panel(head('历史归档')+detail([['归档总数',fmt(t.archives)],['其中旧发件箱',fmt(data.byCategory.outbox)],['历史运行事件',fmt(data.byCategory.incidents)],['会话检查点',fmt(data.byCategory.thread_checkpoints)]])),
        panel(head('迁移范围')+detail([['历史排除区间',fmt(t.exclusions)],['隐藏消息',fmt(t.excluded)],['角色卡',prefs('hasPersona')?'已保留':'未找到']])+btn(desk?'登录与权限':'了解只读限制','access')),'even');
  }
  function sessionSummary(){
    if(rememberedUntil===undefined)return '当前浏览器已登录。';
    return rememberedUntil?'登录至 '+when(rememberedUntil)+'（北京时间）':
      '这次是临时登录，最长 12 小时。';
  }
  function permissions(){
    if(desk)return desk.permissions({sessionSummary:sessionSummary(),manager,icon});
    const channels=[['QQ 接入','message'],['模型服务','cloud'],['Fish Audio','mic'],['消息发送','arrow']];
    return (remote?panel(head('远程访问',tag('已登录','teal'))+
      '<p class="caption"><span data-session-summary>'+sessionSummary()+'</span><br>使用公共设备时，请在离开前退出登录。</p>'+
      '<div class="session-actions"><button class="primary" type="button" data-refresh-options>'+icon('refresh',17)+'更新快照</button>'+
      '<button type="button" data-exit class="secondary">'+icon('logout',17)+'退出登录</button></div>'):'')+
      panel(head(data.operation?'独立只读控制台':'独立只读预览',tag(data.demo?'示例快照':staticMode?'离线快照':remote?'主机快照':'本机快照','blue'))+
      '<p class="intro">页面只读取匿名汇总，不接触聊天正文或账号。以下权限仅指网页，机器人回复状态请看首页。</p>'+
      '<div class="channels">'+channels.map(([name,key],i)=>'<div><span class="flair '+colors[i]+'">'+icon(key)+'</span><div><h3>'+name+'</h3><p>网页未连接</p></div></div>').join('')+'</div>')+
      split(panel(head('本次快照')+detail([
        ['数据时间（北京）',text(captured()),'calendar'],['角色卡',prefs('hasPersona')?'已保留':'未找到','memory'],
        ['旧模型服务限制',prefs('hold')?'有记录':'未发现','shield'],['旧发件箱自动重放','关闭','lock']
      ])+btn('查看迁移核对','migration')),panel(head('使用范围')+
        '<ul class="bounds"><li><h3>仅在本页查看</h3><p>筛选、切换页面和调整动效只影响本机显示。</p></li><li><h3>数据不会实时变化</h3><p>'+
        (staticMode?'当前打开的是离线副本，需要重新导出才能获取更新。':data.demo?'这是固定的示例数据。':
          canPublish?'点顶部刷新，选择「从主机更新」。主机完成匿名汇总和核对后，页面才会显示新数据。':
          remote?'点顶部刷新，可读取主机上次发布的快照。':
          '如果启动窗口提示可更新，输入 U 并回车。看到新时间后点顶部刷新，即可读取新汇总。页面刷新不会触发取数。')+
        '</p></li><li><h3>保护预览入口</h3><p>请妥善保管预览链接，不要转发给他人。</p></li></ul>'),'even')+
      (data.readiness?split(panel(head(data.operation?'接管记录':'切换前的核对项')+detail([
        ['旧版时间限制',data.readiness.timeGuard?'需另行核对':'未启用','time'],
        ['旧版支出限制',data.readiness.budgetGuard?'需另行核对':'未启用','shield'],
        ['原图随快照迁入',fmt(data.readiness.stickerFiles)+' 张','sticker'],
        ['待复核记忆',fmt(data.state.review)+' 条','memory']
      ])+notice(data.operation?'新版工作库独立保存。刷新只更新统计，不会重导旧数据。':'快照反映迁移时的数据。QQ 已连接时，机器人仍可能处于暂停状态。')),
        panel(head('管理演练',tag('独立入口','blue'))+
          '<p class="intro">演练台使用单独的虚构数据。可以练习恢复记忆、调整语音上限、审核好友申请和动态草稿。</p>'+
          '<p class="caption">在本机源码目录运行 <code>npm run lab</code> 打开。关闭演练后改动会清空。</p>'+
          notice('此预览没有管理写入接口，演练台也不能读取本页的快照。','teal')),'even'):'');
  }
  function verifyDesk(response){
    const granted=response.headers.get('X-Stardust-Access')==='manage';
    const server=Date.parse(response.headers.get('Date'));
    const left=Number(response.headers.get('X-Stardust-Until'))-(Number.isFinite(server)?server:Date.now());
    const started=performance.now();
    if(manager&&!granted){leave();return;}
    const changed=granted!==manager;
    manager=granted;
    clearTimeout(deskTimer);
    const arm=()=>{
      const ms=left-(performance.now()-started);
      if(ms<=0){leave();return;}
      deskTimer=setTimeout(arm,Math.min(ms+50,12*3600000));
    };
    if(!Number.isFinite(left)||left<=0){leave();return;}
    arm();
    if(changed&&data&&!leaving){setTop();render();}
  }
  function openDesk(page,params={}){
    if(!desk||!data||leaving||!pageNames.includes(page))return;
    continuation={page,params};
    if(site===page)render();
    else navigate(page);
  }
  /* views */
  function render(){
    disposeDesk?.();disposeDesk=null;
    const views={home,rooms,memory,voice,cabin,migration,access:permissions};
    if(desk)views.analysis=()=>tabs('统计类别',[['rooms','会话'],['memory','记忆'],['voice','表达']].map(([k,label])=>
      pill(label,k===shown.chart,'data-analysis="'+k+'"')))+views[shown.chart]();
    activePage();
    body.dataset.current=site;
    if(desk&&(desk.live(site)||site==='home'||site==='cabin'||site==='access')){
      const params=continuation?.page===site?continuation.params:{};
      continuation=null;
      body.innerHTML=desk.live(site)?'<div id="deskView"></div>':views[site]();
      if(site==='cabin')body.insertAdjacentHTML('afterbegin','<div id="deskHome"></div>');
      const root=$('#deskView')||$('#deskHome')||$('#deskAccess');
      if(root)disposeDesk=desk.mount(root,site,{text,toast,when,icon,fmt,openPage:openDesk,manager,leave,params,
        verify:verifyDesk,readSnapshot:()=>load(),onState:next=>{
          const signal=next.link?.code;
          linkState={at:Date.now(),link:next.ready?'connected':signal==='offline'?'disconnected':'unknown',
            replies:next.paused?'paused':next.link?.hold?'limited':
              next.ready?(next.usage?.daily?.gemini?.hold?'limited':'active'):
              ['unstable','offline','blocked','degraded'].includes(signal)?signal:next.connection==='degraded'?'degraded':'checking'};
          paintLink();
        }});
    }else body.innerHTML=views[site]();
    updateClock();
  }
  function refreshPart(selector,content,focusSelector){
    const section=$(selector,body);
    if(!section)return;
    section.outerHTML=content;
    if(focusSelector)$(focusSelector,body)?.focus({preventScroll:true});
  }
  function updateGraph(focusSelector){
    const view={home:'messages',rooms:'media',voice:'speech'}[site==='analysis'?shown.chart:site];
    if(view)refreshPart('.trend',graph(view),focusSelector);
  }
  function portion(el,index=-1){
    const row=$$('[data-ring-item]',el)[index];
    const ring=$('.ring-center',el);
    $('strong',ring).textContent=row?$('small',row).textContent:el.dataset.summary;
    $('small',ring).textContent=row?$('span:not(.dot)',row).textContent:el.dataset.title;
    el.classList.toggle('inspecting',!!row);
    for(const slice of $$('[data-slice]',el))slice.classList.toggle('selected',Number(slice.dataset.slice)===index);
    for(const button of $$('[data-ring-item]',el))button.classList.toggle('selected',button===row);
  }
  function clearSample(except){
    for(const sample of $$('.sample[aria-pressed=true]'))if(sample!==except)sample.setAttribute('aria-pressed',false);
    pointDay(except);
  }
  function buildDialog(content,label='会话详情'){
    window.StardustPour?.cancel();
    modal.innerHTML='<button type="button" class="icon-btn close" aria-label="关闭" data-close>'+icon('close')+'</button>'+content;
    if($('.daily-sheet,.refresh-box',modal))attachGrip();
    modal.setAttribute('aria-label',label);
    modal.showModal();
    modal.scrollTop=0;
  }
  function attachGrip(){
    const grip=document.createElement('div');
    grip.className='sheet-grip';
    grip.setAttribute('aria-hidden','true');
    modal.prepend(grip);
    let drag;
    const reset=()=>{drag=null;modal.style.removeProperty('translate');};
    modal.addEventListener('close',reset,{once:true});
    grip.onpointerdown=e=>{
      if(!e.isPrimary||e.button!==0||drag)return;
      drag={id:e.pointerId,start:e.clientY,time:performance.now(),dy:0};
      grip.setPointerCapture(e.pointerId);
    };
    grip.onpointermove=e=>{
      if(drag?.id!==e.pointerId)return;
      drag.dy=Math.max(0,e.clientY-drag.start);
      modal.style.translate='0 '+drag.dy+'px';
    };
    grip.onpointercancel=grip.onlostpointercapture=reset;
    grip.onpointerup=e=>{
      if(drag?.id!==e.pointerId)return;
      const {dy,time}=drag;
      const dismiss=dy>68||(dy>26&&performance.now()-time<185);
      reset();
      const finish=()=>{if(dismiss&&grip.isConnected&&modal.open)modal.close();};
      if(!regular()||!modal.animate||dy<2)return finish();
      const end=dismiss?modal.offsetHeight:0;
      modal.animate([{translate:'0 '+dy+'px'},{translate:'0 '+end+'px'}],
        {duration:dismiss?145:225,easing:dismiss?'ease-in':'cubic-bezier(.17,.76,.22,1)'}).finished.then(finish,()=>{});
    };
  }
  function receipt(){
    if(!outcome)return '';
    const state=outcome.problem?'coral':'teal';
    const status='<div class="sync-state '+state+'">'+icon(outcome.problem?'info':'check',17)+
      '<strong>'+text(outcome.title)+'</strong></div>';
    const hint=outcome.body?'<p>'+text(outcome.body)+'</p>':'';
    let delta='';
    if(changes){
      const format=at=>when(at).slice(5);
      const at=changes.to-changes.from<60_000?x=>when(x,'Asia/Shanghai',true).slice(5):format;
      delta='<div class="net-caption">最近两次载入的净变化</div>'+
        '<div class="net-time">'+text(at(changes.from))+' '+icon('arrow',13)+' '+text(at(changes.to))+'</div>'+
        '<dl class="net-grid">'+changes.rows.map(([label,value])=>'<div><dt>'+label+'</dt><dd>'+
        (value>0?'+':'')+fmt(value)+'</dd></div>').join('')+'</dl>';
    }
    return '<section class="receipt" aria-label="最近一次更新结果">'+status+hint+delta+'</section>';
  }
  function refreshOptions(){
    if(busy){toast('正在获取数据，请稍候。');return;}
    if(!data||!canPublish)return load();
    drawer(false);
    buildDialog('<div class="refresh-box"><h2>更新快照</h2>'+
      '<p class="caption">北京 '+text(captured())+' <span data-age></span></p>'+receipt()+
      '<div class="sync-list"><button type="button" data-sync>'+icon('cloud',23)+
      '<span><strong>从主机更新</strong><small>重新汇总并核对，每分钟可更新一次</small></span>'+icon('chevron',17)+'</button>'+
      '<button type="button" data-read>'+icon('data',22)+'<span><strong>读取已有快照</strong><small>仅载入主机最近发布的统计</small></span>'+icon('chevron',17)+'</button></div>'+
      '<p class="caption">两种方式都不会修改旧版数据或发送消息。</p></div>','更新快照');
    updateClock();
  }
  function detailOpen(){
    return modal.open||$('#appearanceDialog')?.open||document.body.classList.contains('drawer');
  }
  function flushRead(){
    if(!remote||!pendingRead||busy||!data||leaving||document.hidden||detailOpen())return;
    load(false,true);
  }
  function published(){
    if(!data||leaving)return;
    pendingRead=true;
    flushRead();
  }
  let leaving=false,channel;
  function leave(){
    if(leaving)return;
    leaving=true;
    disposeDesk?.();disposeDesk=null;clearTimeout(deskTimer);
    cancelRead?.();
    clearTimeout(clockTimer);
    clearTimeout(toastTimer);
    changes=outcome=null;
    $('#toast').replaceChildren();
    stopRouteMotion();
    data=null;
    document.documentElement.classList.add('covered');
    body.replaceChildren();
    $('#stamp').replaceChildren();
    $('#foot').replaceChildren();
    modal.replaceChildren();
    location.replace('/');
  }
  function askLogout(){
    drawer(false);
    buildDialog('<div class="refresh-box"><span class="large-icon blue">'+icon('logout',23)+'</span><h2>退出登录？</h2>'+
      '<p class="caption" data-session-summary>'+sessionSummary()+'</p>'+
      '<label class="exit-scope"><input type="checkbox" autocomplete="off" data-exit-all aria-describedby="exitDetail">退出所有设备</label>'+
      '<p id="exitDetail" class="caption" aria-live="polite">只退出当前浏览器，其他设备可继续使用。</p>'+
      '<div class="session-actions"><button type="button" data-confirm-exit class="primary">退出登录</button>'+
      '<button type="button" data-close class="secondary">取消</button></div><p role="status" class="exit-note"></p></div>','退出登录');
    const scope=$('[data-exit-all]',modal);
    scope.addEventListener('change',()=>{
      $('#exitDetail',modal).textContent=scope.checked?'所有设备都要重新输入口令，包括这台设备。':'只退出当前浏览器，其他设备可继续使用。';
      $('[data-confirm-exit]',modal).textContent=scope.checked?'确认退出所有设备':'退出登录';
    });
  }
  async function logout(button){
    const scope=$('[data-exit-all]',modal);
    const all=scope.checked;
    scope.disabled=true;
    button.disabled=true;
    try{
      const result=await fetch(all?'/logout-all':'/logout',{method:'POST',mode:'same-origin',referrerPolicy:'origin',cache:'no-store',redirect:'error',
        credentials:'same-origin',headers:{'X-Stardust-Intent':'console'},signal:AbortSignal.timeout(9000)});
      if(all&&result.status===401){
        try{sessionStorage.setItem('stardust-exit-incomplete','1');}catch{}
        return leave();
      }
      if(result.status!==204&&result.status!==401)throw new Error();
      channel?.postMessage('logout');
      leave();
    }catch{
      scope.disabled=false;
      button.disabled=false;
      if(button.isConnected&&$('.exit-note'))$('.exit-note').textContent='未能确认退出，请检查网络后重试。';
    }
  }
  function search(){
    if(!data||leaving||$('dialog[open]'))return;
    drawer(false);
    let index=0;
    const messages=desk&&manager&&desk.messageFinder;
    buildDialog('<div id="findPages"><div class="finder-title"><h2>搜索页面</h2>'+
      '<p id="searchState" role="status">按功能或名称快速跳转</p></div><label class="search-field">'+icon('search',20)+
      '<input id="term" type="search" placeholder="搜索记忆、语音、迁移…" aria-label="输入页面或功能" autocomplete="off" aria-controls="results" aria-expanded="true" role="combobox" aria-autocomplete="list"></label>'+
      '<div id="results" role="listbox" aria-label="匹配页面"></div><div class="keys"><kbd>↑</kbd> <kbd>↓</kbd> 选择 <kbd>Enter</kbd> 前往 <kbd>Esc</kbd> 关闭</div></div>',
      messages?'搜索页面和消息':'搜索页面');
    const term=$('#term');
    const box=$('#results');
    function highlight(){
      const options=$$('[role=option]',box);
      options.forEach((r,i)=>r.setAttribute('aria-selected',i===index));
      if(options.length){
        const target=options[index];
        term.setAttribute('aria-activedescendant',target.id);
        target.scrollIntoView({block:'nearest'});
      }else term.removeAttribute('aria-activedescendant');
    }
    function match(){
      const word=term.value.trim().toLowerCase();
      index=0;
      const matches=pageNames.filter(k=>(k+' '+pages[k][0]+' '+pages[k][2]).toLowerCase().includes(word));
      $('#searchState').textContent=!word?'按功能或名称快速跳转':matches.length?'找到 '+matches.length+' 个页面':'没有匹配项，试试更短的词';
      box.innerHTML=matches.map((k,i)=>'<button type="button" id="result-'+i+'" tabindex="-1" role="option" data-page="'+k+'">'+icon(pages[k][1],18)+pages[k][0]+icon('arrow',16)+'</button>').join('')||'<p class="empty">没有相关页面。</p>';
      highlight();
    }
    term.addEventListener('input',match);
    term.addEventListener('keydown',event=>{
      if(event.isComposing||event.keyCode===229)return;
      const buttons=$$('[role=option]',box);
      if(!buttons.length)return;
      if(event.key==='Enter'){
        event.preventDefault();navigate(buttons[index].dataset.page);
      } else if(['ArrowUp','ArrowDown'].includes(event.key)){
        event.preventDefault();index=(index+(event.key==='ArrowUp'?-1:1)+buttons.length)%buttons.length;
        highlight();
      }
    });
    if(messages)messages(modal,{text,icon,when,manager,leave,locate(room,seq){
      if(site==='rooms'){
        if(disposeDesk?.locate?.(room,seq)){modal.close();return true;}
        return false;
      }
      openDesk('rooms',{room,around:seq});
      return true;
    }});
    match();
    term.focus();
  }
  function setSea(light) {
    if(shown.time===light)return;
    shown.time=light;
    const hero=$('.cabin-view');
    const old=$$('.panorama',hero).at(-1);
    const next=document.createElement('div');
    next.className='panorama';
    next.setAttribute('aria-hidden','true');
    next.innerHTML=window.drawStardustCoast(light);
    old.after(next);
    hero.className='hero cabin-view '+light;
    for(const choice of $$('[data-light]',hero))choice.setAttribute('aria-pressed',choice.dataset.light===light);
    if(regular()&&next.animate){
      const anim=next.animate([{opacity:0},{opacity:1}],{duration:520,easing:'ease'});
      anim.finished.then(()=>old.remove()).catch(()=>old.remove());
    } else old.remove();
  }
  // Track only an intentional horizontal gesture. Vertical movement belongs
  // to the browser, including when the first touch is on a chart point.
  let swipe,swipeEnd=0;
  body.addEventListener('pointerdown',event=>{
    swipe=null;
    const plot=event.target.closest('.plot');
    if(!plot||!event.isPrimary||event.button!==0)return;
    swipeEnd=0;
    swipe={id:event.pointerId,plot,x:event.clientX,y:event.clientY,active:false};
  });
  body.addEventListener('pointermove',event=>{
    if(!swipe||event.pointerId!==swipe.id||!swipe.plot.isConnected)return;
    const {plot,x,y}=swipe;
    if(!swipe.active){
      const dx=Math.abs(event.clientX-x),dy=Math.abs(event.clientY-y);
      if(Math.max(dx,dy)<7)return;
      if(dx<=dy){swipe=null;return;}
      swipe.active=true;
      plot.setPointerCapture?.(event.pointerId);
    }
    const rect=plot.getBoundingClientRect();
    const samples=$$('.sample',plot);
    const i=Math.round(Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width))*(samples.length-1));
    const sample=samples[i];
    if(!sample||sample.getAttribute('aria-pressed')==='true')return;
    clearSample(sample);
    sample.setAttribute('aria-pressed',true);
  });
  for(const event of ['pointerup','pointercancel'])document.addEventListener(event,e=>{
    if(e.pointerId!==swipe?.id)return;
    if(swipe.active)swipeEnd=performance.now()+380;
    swipe=null;
  });
  document.addEventListener('click',e=>{
    if(desk&&e.target.closest('#deskHome,#deskView,#deskAccess,.desk-confirm')&&!e.target.closest('[data-exit]'))return;
    const b=e.target.closest('button');
    if(b&&Object.hasOwn(b.dataset,'daily')&&data)return openDay(Number(b.dataset.daily));
    if(b&&Object.hasOwn(b.dataset,'date')&&data)return selectDate(b);
    if(e.detail&&swipeEnd>performance.now()&&e.target.closest('.plot'))return;
    if(!modal.open&&(!b||!b.hasAttribute('data-sample')))clearSample();
    if(!b){
      if(e.target.id==='veil')drawer(false,true);
      if(e.target===modal){
        const box=modal.getBoundingClientRect();
        if(e.clientX<box.left||e.clientX>box.right||e.clientY<box.top||e.clientY>box.bottom)modal.close();
      }
      return;
    }
    const d=b.dataset;
    if(b.disabled)return;
    if(remote){
      if(desk&&b.id==='refresh'&&desk.live(site)){
        if(disposeDesk?.refresh)return disposeDesk.refresh();
        if(!disposeDesk?.dirty?.()||window.confirm('刷新会丢弃未保存的修改。确定刷新吗？'))render();
        return;
      }
      if(Object.hasOwn(d,'linkCheck'))return load();
      if(b.id==='refresh'||Object.hasOwn(d,'refreshOptions'))return refreshOptions();
      if(Object.hasOwn(d,'sync')||Object.hasOwn(d,'read')){modal.close();return load(Object.hasOwn(d,'sync'));}
      if(b.id==='logout'||Object.hasOwn(d,'exit'))return askLogout();
      if(Object.hasOwn(d,'confirmExit'))return logout(b);
    }
    if(Object.hasOwn(d,'cancelRead')){cancelRead?.();return;}
    if(d.page)return navigate(d.page);
    if(b.id==='refresh'||Object.hasOwn(d,'retry'))return load();
    if(b.id==='motion'){
      motion=!motion;
      try { localStorage.setItem('stardust-motion',motion?'on':'off'); } catch {}
      updateMotion();return;
    }
    if(b.id==='menu'||b.id==='more')return drawer(true);
    if(b.id==='dismissNav')return drawer(false,true);
    if(b.id==='finder')return search();
    if(Object.hasOwn(d,'close'))return modal.close();
    if(!data)return;
    if(site==='analysis'&&['rooms','memory','voice'].includes(d.analysis)){
      shown.chart=d.analysis;shown.hidden=[];render();
      $('[data-analysis="'+d.analysis+'"]',body)?.focus({preventScroll:true});
      return;
    }
    if(d.period)return selectPeriod(b);
    if(d.days&&shown.day!==Number(d.days)){shown.day=Number(d.days);updateGraph('[data-days="'+d.days+'"]');}
    if(d.sample!=null){
      const active=b.getAttribute('aria-pressed')==='true';
      clearSample(active?null:b);
      b.setAttribute('aria-pressed',!active);
      if(active)b.blur();
    }
    if(d.series){
      shown.hidden=shown.hidden.includes(d.series)?[]:[d.series];
      updateGraph('[data-series="'+d.series+'"]');
    }
    if(d.ringItem!=null){
      const parent=b.closest('.composition');
      const active=b.getAttribute('aria-pressed')==='true';
      for(const key of $$('[data-ring-item]',parent))key.setAttribute('aria-pressed',!active&&key===b);
      portion(parent,active?-1:Number(d.ringItem));
    }
    if(d.scope) {shown.rooms=d.scope;shown.offset=0;refreshPart('.section-rooms',roomTable(),'[data-scope="'+d.scope+'"]');}
    if(d.verify){shown.verify=d.verify;render();$('[data-verify="'+d.verify+'"]',body)?.focus({preventScroll:true});}
    if(d.move){
      shown.offset+=Number(d.move);refreshPart('.section-rooms',roomTable());
      const table=$('.section-rooms');
      if(table.getBoundingClientRect().top<0)table.scrollIntoView({block:'start'});
      $('[data-room]',table)?.focus({preventScroll:true});
    }
    if(d.room){
      const room=data.rooms.find(r=>r.number===Number(d.room));
      if(room)buildDialog(roomInfo(room));
    }
    if(d.light)setSea(d.light);
  });
  document.addEventListener('change',event=>{
    if(event.target.id==='order'){
      shown.order=event.target.value;shown.offset=0;refreshPart('.section-rooms',roomTable(),'#order');
    }
  });
  document.addEventListener('keydown',event=>{
    if(event.isComposing||event.keyCode===229||$('#appearanceDialog')?.open)return;
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){
      if(data){event.preventDefault();if(modal.open)modal.close();else search();}
    }else if(event.key==='Escape'&&!modal.open){
      if(document.body.classList.contains('drawer'))drawer(false,true);
      clearSample();
      if(event.target.hasAttribute?.('data-sample'))event.target.blur();
    }else if(event.target.hasAttribute?.('data-date') && ['ArrowLeft','ArrowRight','Home','End'].includes(event.key)){
      event.preventDefault();
      const options=$$('[data-date]',modal);
      const next=event.key==='Home'?options[0]:event.key==='End'?options.at(-1):
        options[(options.indexOf(event.target)+(event.key==='ArrowLeft'?-1:1)+options.length)%options.length];
      next.focus();selectDate(next);
    }else if(event.target.hasAttribute?.('data-period') && ['ArrowLeft','ArrowRight'].includes(event.key)){
      event.preventDefault();
      const options=$$('[data-period]');
      const next=options[(options.indexOf(event.target)+(event.key==='ArrowLeft'?-1:1)+options.length)%options.length];
      next.focus();selectPeriod(next);
    }else if(event.target.hasAttribute?.('data-sample') && ['ArrowLeft','ArrowRight'].includes(event.key)){
      event.preventDefault();
      const buttons=$$('.sample');
      const next=buttons[(buttons.indexOf(event.target)+(event.key==='ArrowLeft'?-1:1)+buttons.length)%buttons.length];
      clearSample(next);
      next.focus();
      next.setAttribute('aria-pressed',true);
    }
  });
  for(const e of ['pointerover','focusin'])body.addEventListener(e,event=>{
    if(event.pointerType==='touch')return;
    const key=event.target.closest('[data-ring-item]');
    if(key)portion(key.closest('.composition'),Number(key.dataset.ringItem));
  });
  for(const e of ['pointerout','focusout'])body.addEventListener(e,event=>{
    if(event.pointerType==='touch')return;
    const key=event.target.closest('[data-ring-item]');
    if(!key||key.contains(event.relatedTarget))return;
    const el=key.closest('.composition');
    const active=$('[data-ring-item][aria-pressed=true]',el);
    portion(el,active?Number(active.dataset.ringItem):-1);
  });
  reduce.addEventListener('change',updateMotion);
  tablet.addEventListener('change',()=>drawer(false));
  window.addEventListener('hashchange',()=>{
    if(new URLSearchParams(location.hash.slice(1)).has('key')){obtainKey();load();}
  });
  if(remote){
    let confirming=false;
    async function confirmSession(){
      if(confirming||document.hidden||leaving||!data)return;
      confirming=true;
      try{
        const res=await fetch('/session',{method:'HEAD',mode:'same-origin',credentials:'same-origin',
          cache:'no-store',redirect:'error',signal:AbortSignal.timeout(9000)});
        if([401,403].includes(res.status))leave();
        else if(desk&&res.status===204&&!leaving)verifyDesk(res);
      }catch{}finally{confirming=false;}
    }
    if(desk)setInterval(()=>{if(manager)void confirmSession();},45000);
    try{
      channel=new BroadcastChannel('stardust-session');
      channel.onmessage=e=>{
        if(e.data==='logout')leave();
        if(e.data==='published')published();
      };
    }catch{}
    addEventListener('pagehide',()=>{document.documentElement.classList.add('covered');});
    addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
    addEventListener('online',published);
    document.addEventListener('close',flushRead,true);
    document.addEventListener('visibilitychange',async()=>{
      if(document.hidden||leaving||!data)return;
      if(desk&&desk.live(site)){await confirmSession();return;}
      if(!detailOpen()&&!busy)return published();
      // Check the session immediately but wait for the open sheet to close
      // before replacing the data it describes.
      pendingRead=true;
      await confirmSession();
    });
  }
  document.addEventListener('visibilitychange',updateClock);
  try{history.scrollRestoration='manual';}catch{}
  addEventListener('popstate',event=>{
    if($('#appearanceDialog')?.open)$('#appearanceDialog').close();
    if(data)navigate(historyPage(),event.state?.top??0);
  });
  obtainKey();buildNav();load();
  /* actions */
})();
