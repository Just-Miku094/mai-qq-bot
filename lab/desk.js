'use strict';

(() => {
  const $ = (selector, root=document) => root.querySelector(selector);
  const $$ = (selector, root=document) => [...root.querySelectorAll(selector)];
  const html = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const fmt = v => Number.isFinite(v) ? v.toLocaleString('zh-CN') : '—';
  const clock = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const time = v => Number.isFinite(v) ? clock.format(v).replaceAll('/','.') : '—';
  const plain = v => String(v ?? '').trim().toLowerCase();
  const total = (rows,predicate) => rows.filter(predicate).length;
  const max = (amount,cap) => Math.min(100,Math.max(0,amount/Math.max(cap,1)*100));
  const integer = n => Number.isSafeInteger(n)&&n>=0;
  const mobile = matchMedia('(max-width:800px)');
  const reduced = matchMedia('(prefers-reduced-motion:reduce)');
  const page = $('#page'), modal = $('#dialog'), rail = $('#rail');
  const filters = {notes:'all',stickers:'all',inbox:'all',audit:'all',room:'',notesQuery:'',stickersQuery:'',auditQuery:''};
  const views = {
    home:['管理总览','home','总览'],
    settings:['参与与语音','tune','设置'],
    notes:['记忆管理','memory','记忆'],
    inbox:['申请与动态','inbox','待办'],
    stickers:['表情收藏','sticker','表情'],
    usage:['用量统计','chart','用量'],
    audit:['操作记录','history','记录']
  };
  const names = Object.keys(views);
  let state, current='home', busy=false, animate=true, navId=0, token='', timer, draft=null, opener=null;
  let confirmAction=null, cancelAction=null, editState=null, needsRefresh=false, uncertain=null;

  const icons = {
    tune:'M3 7h8m6 0h4M3 17h4m6 0h8M17 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM13 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
    audit:'M6 5h14v12q0 4-4 4H6q-3 0-3-3V9h3M6 5V3h13v2M6 5v12m4-8h6m-6 4h6m-6 4h3',
    chart:'M3 3v18h18M7 16V9m6 7V4m6 12v-5',
    inbox:'M3 14 7 4h10l4 10v5q0 2-2 2H5q-2 0-2-2ZM3 14h5l2 3h4l2-3h5M12 3v8m-3-3 3 3 3-3',
    edit:'M16 4l4 4M4 20l5-1L21 7q1-1-1-3t-3-1L5 15Z',
    archive:'M4 9v10q0 2 2 2h12q2 0 2-2V9M3 4h18v5H3Zm7 9h4',
    history:'M3 3v6h6M3 9a9 9 0 1 1 0 6m9-8v5l3 2',
    undo:'M4 10h10q6 0 6 6v3M4 10l5-5m-5 5 5 5',
    flask:'M9 4v6L3 19q-1 2 2 2h14q3 0 2-2l-6-9V4M7 4h10M7 14h10',
    reset:'M3 9V4m0 5h5M3 9a9 9 0 1 1 0 6m8-7v5m0 3v.3',
    eye:'M2 12c5-9 15-9 20 0-5 9-15 9-20 0Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
    hidden:'M2 12c5-9 15-9 20 0-5 9-15 9-20 0ZM4 4l16 16',
    warn:'M11 4 2 19q-1 2 2 2h16q3 0 2-2L13 4q-1-2-2 0ZM12 9v5m0 3v.1',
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


  const flair = (name,c='blue',size=19) => `<span class="flair ${c}">${icon(name,size)}</span>`;
  const badge = (label,c='blue') => `<span class="tag ${c}">${html(label)}</span>`;
  const notice = (msg,c='blue',name='info') => `<div class="notice ${c}">${icon(name,18)}<span>${html(msg)}</span></div>`;
  const panel = (content,cls='')=>`<section class="panel section ${cls}">${content}</section>`;
  const heading = (title,tool='',name='',color='blue')=>`<div class="heading"><h2>${name?flair(name,color):''}${html(title)}</h2>${tool}</div>`;
  const go = (view,label,cls='jump')=>`<button type="button" class="${cls}" data-page="${view}">${label}${icon('arrow',16)}</button>`;
  const button = (label,action,cls='secondary',name='',disabled=false)=>
    `<button type="button" class="${cls}" ${action}${disabled?' disabled':''}>${name?icon(name,16):''}${html(label)}</button>`;
  const itemButton = (op,id,label,name='',cls='secondary',disabled=false)=>button(label,`data-op="${op}" data-id="${html(id)}"`,cls,name,disabled);
  const tabs = (key,options) => `<div class="choices" role="group" aria-label="筛选${views[key][0]}">${
    options.map(([k,label])=>button(label,`data-filter="${k}" aria-pressed="${filters[key]===k}"`,'choice')).join('')
  }</div>`;
  const empty = label=>`<div class="empty">${icon('waves',29)}<span>${html(label)}</span></div>`;
  const warning = msg => {
    const box=$('#result');
    box.hidden=!msg;
    box.innerHTML=msg?notice(msg,'coral','warn'):'';
  };
  const motion = ()=>animate&&!reduced.matches;
  function updateMotion(){
    const toggle=$('#motion');
    document.documentElement.classList.toggle('still',!motion());
    if(!motion())for(const a of page.getAnimations())a.cancel();
    toggle.innerHTML=icon('motion',18)+(reduced.matches?'跟随系统减弱动效':'界面动效')+'<span class="switch" aria-hidden="true"></span>';
    toggle.setAttribute('role','switch');
    toggle.setAttribute('aria-checked',motion());
    toggle.disabled=reduced.matches;
  }
  function drawer(show,restore=false,button=null){
    const open=show&&mobile.matches;
    if(open)opener=button;
    document.body.classList.toggle('drawer',open);
    $('#veil').hidden=!open;
    $('.skip').inert=open;
    $('#work').inert=open;
    $('#bottom').inert=open;
    $('#menu').setAttribute('aria-expanded',open);
    $('#more').setAttribute('aria-expanded',open);
    rail.inert=mobile.matches&&!open;
    if(open)$('#dismissNav').focus({preventScroll:true});
    else if(restore&&mobile.matches)(opener||$('#menu')).focus({preventScroll:true});
  }
  function navigation(){
    for(const [id,name] of Object.entries({menu:'menu',dismissNav:'close',refresh:'refresh',help:'info'}))$('#'+id).innerHTML=icon(name);
    $('#mode').innerHTML=icon('flask',15)+'合成数据';
    const link=(k,short=false)=>'<button type="button" data-page="'+k+'">'+icon(views[k][1])+'<span>'+views[k][short?2:0]+'</span></button>';
    $('#links').innerHTML='<div class="group-label">演练工作台</div>'+names.slice(0,5).map(k=>link(k)).join('')+
      '<div class="group-label">本次演练</div>'+names.slice(5).map(k=>link(k)).join('');
    $('#bottom').innerHTML=names.slice(0,4).map(k=>link(k,true)).join('')+
      '<button type="button" id="more" aria-controls="rail" aria-label="更多页面">'+icon('more')+'<span>更多</span></button>';
    try{animate=localStorage.getItem('stardust-motion')!=='off';}catch{}
    updateMotion();drawer(false);
  }
  function chrome(){
    $('#pageTitle').textContent=views[current][0];
    $('#stamp').dateTime=new Date(state.at).toISOString();
    $('#stamp').innerHTML=icon('time',16)+'读取于 '+time(state.at).slice(5);
    $('#stamp').title='本次读取时间（北京）';
    $('#foot').innerHTML=`<span>${icon('shield',15)}本地演练 · 第 ${fmt(state.revision)} 版 · 与正式系统隔离</span>${go('audit','操作记录','foot-link')}`;
    for(const el of $$('#links [data-page],#bottom [data-page]')){
      if(el.dataset.page===current)el.setAttribute('aria-current','page');
      else el.removeAttribute('aria-current');
    }
    $('#more').classList.toggle('active',names.indexOf(current)>3);
  }
  function toast(msg){
    clearTimeout(timer);
    const el=$('#toast');
    el.textContent=msg;
    if(msg)timer=setTimeout(()=>{el.textContent='';},3400);
  }
  function goTo(dest,focusId='',filter=''){
    if(!state||!Object.hasOwn(views,dest)||busy||needsRefresh)return;
    window.StardustPour?.cancel();
    drawer(false);
    const request=++navId;
    if(dest===current){
      if(mobile.matches)$('#pageTitle').focus({preventScroll:true});
      return window.scrollTo({top:0,behavior:'instant'});
    }
    if(dirtySettings())return discard(()=>goTo(dest,focusId,filter));
    const dir=Math.sign(names.indexOf(dest)-names.indexOf(current));
    const change=()=>{
      // The old screen is still interactive while the browser prepares the
      // snapshot. Never replace an edit or a dialog started in that interval.
      if(!state||request!==navId||busy||needsRefresh||dirtySettings()||$('dialog[open]'))return;
      toast('');
      current=dest;
      if(filter){
        filters[dest]=filter;
        filters.room='';
        if(Object.hasOwn(filters,dest+'Query'))filters[dest+'Query']='';
      }
      render();
      window.scrollTo({top:0,behavior:'instant'});
      const focus=focusId&&$$('[data-entry]',page).find(x=>x.dataset.entry===focusId);
      if(focus){
        focus.focus({preventScroll:true});focus.scrollIntoView({block:'center'});
        focus.classList.add('flash');
      }else $('#pageTitle').focus({preventScroll:true});
    };
    if(dir&&motion()&&!mobile.matches&&document.startViewTransition){
      document.documentElement.style.setProperty('--shift',17*dir+'px');
      // Rapid navigation may skip an older visual transition. Its ready
      // promise rejects even when the newest page has rendered correctly.
      let transition;
      try{transition=document.startViewTransition(change);}
      catch{return change();}
      transition.ready.catch(error=>{
        if(!['AbortError','InvalidStateError'].includes(error.name))throw error;
      });
    }else{
      change();
      if(dir&&motion()&&page.animate){
        for(const a of page.getAnimations())a.cancel();
        page.animate([{opacity:.25,transform:'translate('+dir*12+'px, 3px)'},{opacity:1,transform:'none'}],
          {duration:280,easing:'cubic-bezier(.19,.73,.24,1)'});
      }
    }
  }
  function render(){
    page.dataset.current=current;
    chrome();
    page.innerHTML=({home,settings,notes,inbox,stickers,usage,audit})[current]();
    if(current==='settings')validateSettings();
    if($('#matches'))$('#matches').innerHTML=numberOf($$('#rows>:not(.empty)').length);
  }


  // 只有这一个同源入口。写入需要本页显式确认和读取时的版本号。
  function readKey(){
    const hash=new URLSearchParams(location.hash.slice(1));
    if(hash.has('key')){
      const raw=hash.get('key');
      try{history.replaceState(null,'',location.pathname+location.search);}catch{location.hash='';}
      token=/^[a-f0-9]{64}$/i.test(raw)?raw:'';
      try{
        if(token)sessionStorage.setItem('stardust-lab',token);
        else sessionStorage.removeItem('stardust-lab');
      }catch{}
    }else{
      try{token=sessionStorage.getItem('stardust-lab')||'';}catch{}
    }
  }
  function valid(p){
    const string=v=>typeof v==='string';
    const has=(v,keys)=>keys.every(k=>string(v?.[k]));
    const task=x=>integer(x?.at)&&['pending','draft','approved','ignored','expired'].includes(x.state);
    return p?.demo===true&&p.format===1&&integer(p.revision)&&integer(p.at)&&Number.isFinite(new Date(p.at).valueOf())&&
      p.usage?.remaining===null&&string(p.usage.day)&&['requests','tokens','voice','voiceHour'].every(k=>integer(p.usage[k]))&&
      p.settings&&Object.keys(fields).every(k=>fields[k].length===1?
        typeof p.settings[k]==='boolean':integer(p.settings[k]))&&
      ['notes','stickers','friends','drafts','audit'].every(k=>Array.isArray(p[k]))&&
      p.notes.every(n=>has(n,['id','room','topic','body','source'])&&integer(n.updated)&&['active','review','archive'].includes(n.state)&&
        typeof n.canApprove==='boolean'&&Array.isArray(n.versions)&&n.versions.every(v=>integer(v?.id)&&integer(v.at)&&string(v.body)))&&
      p.stickers.every(s=>has(s,['id','name','icon'])&&Array.isArray(s.tags)&&s.tags.every(string)&&integer(s.uses)&&
        typeof s.hidden==='boolean'&&typeof s.ready==='boolean')&&
      p.friends.every(f=>task(f)&&has(f,['id','label']))&&p.drafts.every(d=>task(d)&&has(d,['id','title','text']))&&
      p.audit.every(r=>has(r,['action','target'])&&integer(r.id)&&integer(r.at));
  }
  const failure=(status,message)=>Object.assign(new Error(message),{status});
  async function request(command){
    if(!/^[a-f0-9]{64}$/i.test(token))throw failure(401);
    const opts={method:command?'POST':'GET',headers:{'x-stardust-lab':token},cache:'no-store',
      redirect:'error',mode:'same-origin',credentials:'omit',signal:AbortSignal.timeout(12000)};
    if(command){
      opts.headers['Content-Type']='application/json';
      opts.body=JSON.stringify(command);
    }
    const res=await fetch('/api/lab',opts);
    if([401,403].includes(res.status))throw failure(res.status);
    const p=await res.json().catch(()=>null);
    if(!res.ok)throw failure(res.status,typeof p?.error==='string'?p.error:'演练服务暂时无法处理请求。');
    if(res.status!==200||!valid(p))throw failure(498,'演练数据格式不符，已停止操作。');
    return p;
  }
  function setBusy(on){
    busy=on;
    page.inert=on||needsRefresh;
    page.setAttribute('aria-busy',on);
    $('#refresh').classList.toggle('spin',on);
    $('#refresh').disabled=on||(!state&&!$('[data-reload]'));
    for(const el of $$('#links button,#bottom button,.brand,#menu,#help,#mode'))el.disabled=on||!state||needsRefresh;
    $('#bottom').hidden=!state||needsRefresh;
    if(modal.open){
      modal.setAttribute('aria-busy',on);
      for(const b of $$('button',modal))b.disabled=on;
    }
  }
  function block(msg,retry){
    state=null;draft=null;uncertain=null;needsRefresh=false;page.inert=false;navId++;
    drawer(false);
    closeModal();
    warning('');toast('');
    $('#pageTitle').textContent='管理演练';
    $('#stamp').innerHTML=$('#foot').innerHTML='';
    $('#stamp').removeAttribute('datetime');
    page.innerHTML=panel(`${flair('lock','blue',25)}<h2>演练暂不可用</h2><p>${html(msg)}</p>${retry?button('重新读取','data-reload','primary','refresh'):''}`,'blocked');
  }
  function pendingEdit(command){
    if(command?.op==='note.edit'){
      return `<label class="copy-label">本次填写的正文<textarea readonly rows="4">${html(command.value)}</textarea></label>`;
    }
    return command?.op==='settings.save'?changes(state.settings,command.value):'';
  }
  function recover(error,command){
    if([401,403].includes(error.status)){
      token='';
      try{sessionStorage.removeItem('stardust-lab');}catch{}
      return block('入口凭据缺失或已失效，请从安全入口重新打开管理演练。',false);
    }
    if(error.status===498)return block(error.message,true);
    if(!state)return block('请检查本地演练服务，确认运行后重新读取。',true);
    if(command&&[400,422].includes(error.status)){
      $('#modalError').textContent=error.message;
      return;
    }
    closeModal();
    needsRefresh=true;
    if(command)uncertain=command;
    warning(uncertain?'未能确认改动结果。请先重新读取，再核对操作记录。':'读取失败，当前仍是上次的内容。请重新读取后再操作。');
    page.inert=true;
    const backup=pendingEdit(uncertain);
    if(backup)$('#result').insertAdjacentHTML('beforeend',`<div class="backup">${backup}</div>`);
    $('#result').insertAdjacentHTML('beforeend',button('重新读取','data-reload','secondary','refresh'));
    $('#result button').focus();
  }
  async function sync(command,success=''){
    if(busy)return;
    ++navId;
    const refreshing=!!state;
    setBusy(true);
    try{
      let next,conflict=false;
      try{next=await request(command);}
      catch(error){
        if(!command||error.status!==409)throw error;
        conflict=true;
        next=await request();
      }
      closeModal();
      const lost=uncertain;
      uncertain=null;
      state=next;needsRefresh=false;draft=null;page.inert=false;
      warning('');
      if(command?.op==='lab.reset'&&!conflict){
        for(const k of Object.keys(filters))filters[k]=Object.hasOwn(views,k)?'all':'';
      }
      render();
      if(conflict||lost?.op==='settings.save'||lost?.op==='note.edit'){
        const backup=pendingEdit(command||lost);
        const notice=conflict?'本次更改没有写入。':'上次请求未收到回执，请查看操作记录。';
        openModal(conflict?'演练已有更新':'核对改动结果',`<p class="intro">${notice}已读取第 ${fmt(state.revision)} 版，请核对后再操作。</p>${backup}`,
          button('查看最新状态','data-close','primary'),'history','gold');
      }else if(command){
        toast(success||'已保存至本次演练');
        const row=command.id&&$$('[data-entry]').find(b=>b.dataset.entry===command.id);
        if(row){
          row.focus({preventScroll:true});row.classList.add('flash');
          const rect=row.getBoundingClientRect();
          if(rect.top<0||rect.bottom>innerHeight-72)row.scrollIntoView({block:'nearest'});
        }else $('#pageTitle').focus({preventScroll:true});
      }else if(refreshing)toast('已读取本地演练');
    }catch(error){
      recover(error,command);
    }finally{setBusy(false);}
  }

  function closeModal(){
    if(modal.open)modal.close();
    modal.replaceChildren();
    modal.removeAttribute('aria-busy');
    confirmAction=cancelAction=editState=null;
  }
  function openModal(title,content,actions,name='info',color='blue'){
    ++navId;
    toast('');
    const opened=modal.open;
    if(!opened){
      modal.innerHTML=`<button type="button" class="icon-btn close" data-close aria-label="关闭">${icon('close',18)}</button>
        <div class="review-head"><h2 id="modalTitle"></h2></div><div class="review-step"></div>`;
    }
    $('#modalTitle',modal).innerHTML=flair(name,color)+html(title);
    $('.review-step',modal).innerHTML=`<div class="review-content">${content}
      <p id="modalError" role="alert"></p><div class="actions">${actions}</div></div>`;
    modal.scrollTop=0;
    if(!opened)modal.showModal();
    ($('[autofocus]',modal)||$('.actions button',modal)||$('.close',modal))?.focus({preventScroll:true});
  }
  function cancel(){
    if(busy)return;
    if(cancelAction){const cb=cancelAction;cancelAction=null;confirmAction=null;cb();return;}
    if(editState&&editState.text!==editState.initial){
      const {note,text}=editState;
      return confirm('放弃这次编辑？','未保存的正文会丢失。','放弃编辑',closeModal,
        {danger:true,back:()=>editor(note,text),backLabel:'继续编辑'});
    }
    closeModal();
  }
  function confirm(title,description,ok,callback,options={}){
    const {danger=false,extra='',back=null,backLabel='取消'}=options;
    confirmAction=callback;
    cancelAction=back;
    openModal(title,`<p class="intro">${html(description)}</p>${extra}<p class="scope">${icon('shield',15)}仅影响本次本地演练</p>`,
      button(backLabel,'data-close','secondary')+button(ok,'data-confirm',danger?'primary danger':'primary'),danger?'warn':'shield',danger?'coral':'blue');
  }
  function about(){
    openModal('关于管理演练',`<div class="about-scene"><div class="panorama" aria-hidden="true">${window.drawStardustCoast('night')}</div></div>
      <ul class="bounds"><li><h3>全部使用合成数据</h3><p>演练与正式系统隔离。请勿填写真实身份信息、密钥或聊天记录。</p></li>
      <li><h3>只在本次演练中保留</h3><p>保存后刷新页面仍可查看。重启本地演练服务会清空改动和记录。</p></li>
      <li><h3>不会发出任何消息</h3><p>演练不会连接 QQ、模型或 Fish Audio。通过申请不会添加好友，审核草稿也不会发布。</p></li></ul>`,
      button('知道了','data-close','primary'),'flask','teal');
  }


  const isPending = x=>['pending','draft'].includes(x.state);
  const ready = s=>s.ready&&!s.hidden;
  const fieldState = on=>on?'已开启':'已关闭';
  const shortcut = (dest,title,value,meta,name,color,filter='')=>`<button class="panel stat ${color}" type="button" data-page="${dest}" data-list="${filter}">
    <span class="stat-top">${flair(name,color)}${title}${icon('up',16)}</span><strong>${value}</strong><span class="stat-caption">${meta}</span></button>`;
  function home(){
    const {notes,stickers,friends,drafts,settings:s}=state;
    const reviews=notes.filter(n=>n.state==='review');
    const applications=friends.filter(isPending),posts=drafts.filter(isPending);
    const tasks=[
      ...reviews.filter(n=>n.canApprove).map(n=>['notes',n.id,'记忆复核',n.topic,n.room,'memory','blue','review']),
      ...applications.map(n=>['inbox',n.id,'好友申请',n.label,time(n.at).slice(5),'people','teal','friends']),
      ...posts.map(n=>['inbox',n.id,'动态草稿',n.title,time(n.at).slice(5),'edit','violet','drafts'])
    ];
    const link=row=>`data-page="${row[0]}" data-focus="${html(row[1])}" data-list="${row[7]}"`;
    const hero=`<section class="hero portal-hero">
      <div class="panorama" aria-hidden="true">${window.drawStardustCoast('daylight')}</div>
      <div class="hero-copy"><span class="eyebrow"><span></span>QQ BOT / LAB</span><h2>管理演练台${star}</h2>
      <p>只用合成数据，改动仅在本地生效。</p>
      <div class="lab-shortcuts">
        ${tasks.length?button('处理下一项',link(tasks[0]),'primary','arrow'):go('audit','查看记录','primary')}
        ${button('调整设置','data-page="settings"','secondary','tune')}
      </div></div>
      <div class="cover-art" aria-hidden="true"></div></section>`;
    const shortcuts=`<div class="stat-grid">
      ${shortcut('notes','待复核记忆',fmt(reviews.length),fmt(total(reviews,n=>n.canApprove))+' 条来源已核实','memory','blue','review')}
      ${shortcut('inbox','待处理申请',fmt(applications.length),'共 '+fmt(friends.length)+' 条好友申请','people','teal','friends')}
      ${shortcut('inbox','动态草稿',fmt(posts.length),fmt(posts.length)+' 条待审 · 不会发布','edit','violet','drafts')}
      ${shortcut('stickers','可用表情',fmt(total(stickers,ready)),fmt(total(stickers,s=>s.hidden))+' 项隐藏 · '+fmt(total(stickers,s=>!s.ready))+' 项缺文件','sticker','coral')}
    </div>`;
    const pending=panel(heading('可以处理的事项',badge(tasks.length+' 项'))+
      (tasks.length?`<div class="tasks">${tasks.map(t=>`<button class="task" type="button" ${link(t)}>
        ${flair(t[5],t[6],17)}<span><b>${html(t[3])}</b><small>${html(t[4])}</small></span>
        ${badge(t[2],t[6])}${icon('chevron',16)}</button>`).join('')}</div>`:empty('可以处理的事项都已完成。')),'pending-panel');
    const meter=`<div class="wake-preview blue"><div><span>群聊唤醒概率</span><strong>${fmt(s.wake)}%</strong></div>
      <span class="bar"><span style="width:${max(s.wake,100)}%"></span></span></div>`;
    const controls=panel(heading('参与与表达',go('settings','调整设置'))+meter+
      `<dl class="detail">${[['merge','rooms'],['speech','voice'],['collect','sticker']].map(([k,ic])=>
        `<div><dt>${icon(ic,17)}${fields[k][0]}</dt><dd>${badge(fieldState(s[k]),s[k]?'teal':'violet')}</dd></div>`).join('')}
        <div><dt>${icon('time',17)}语音冷却</dt><dd>${fmt(s.cooldown)} 秒</dd></div></dl>`+
      `<div class="local-note">${icon('shield',18)}<span>刷新保留改动，重启演练服务后清空。</span></div>`,'settings-preview');
    return hero+shortcuts+`<div class="split dashboard">${pending}${controls}</div>`;
  }

  const fields = {
    wake:['群聊唤醒概率',0,100,'%'],merge:['合并连续消息'],
    speech:['语音回复'],cooldown:['语音冷却时间',90,3600,'秒'],speechHour:['每小时语音总上限',1,80,'次'],speechRoom:['单会话每小时上限',1,24,'次'],
    collect:['自动收藏表情'],collectHour:['每小时收藏上限',1,3,'个'],collectDay:['每天收藏上限',1,6,'个']
  };
  const fieldLabel=(k,v)=>typeof v==='boolean'?fieldState(v):fmt(v)+' '+fields[k][3];
  const changed=(a,b)=>Object.keys(fields).filter(k=>a[k]!==b[k]);
  const dirtySettings=()=>state&&draft&&changed(state.settings,draft).length>0;
  const changes=(a,b)=>`<dl class="delta">${changed(a,b).map(k=>`<div><dt>${fields[k][0]}</dt><dd>
    <span>${fieldLabel(k,a[k])}</span>${icon('arrow',14)}<strong>${fieldLabel(k,b[k])}</strong></dd></div>`).join('')}</dl>`;
  const field=(key,note='')=>{
    const [title,low,high,unit]=fields[key];
    const v=draft[key];
    const number=unit!==undefined;
    const control=number?`<div class="unit"><input type="number" id="s-${key}" name="${key}" inputmode="numeric" min="${low}" max="${high}"
      value="${v}" required step="1" aria-describedby="hint-${key} error-${key}"><span>${unit}</span></div>`:
      `<button id="s-${key}" type="button" role="switch" aria-checked="${v}" data-toggle="${key}" aria-labelledby="label-${key}" aria-describedby="hint-${key}"><span class="switch"></span></button>`;
    return `<div class="field"><div class="pair"><div><label id="label-${key}" for="s-${key}">${title}</label>
      <small id="hint-${key}">${html(note||(low+' – '+high+' '+unit))}</small></div>${control}</div>
      ${key==='wake'?`<input id="wakeSlider" aria-label="调节群聊唤醒概率" type="range" min="0" max="100" value="${v}" style="--amount:${v}%">
        <div class="axis"><span>0%</span><span>50%</span><span>100%</span></div>`:''}<p class="error" id="error-${key}"></p></div>`;
  };
  function settings(){
    draft={...state.settings};
    return `<form id="prefs" novalidate><div class="settings-grid">
      ${panel(heading('群聊参与','','rooms')+
        field('wake','普通群聊的基础唤醒设置')+field('merge','让连续发送的短句一起处理。'),'engagement')}
      ${panel(heading('语音回复',badge('Fish Audio · 演练','violet'),'mic','violet')+
        field('speech','文字优先，适时使用日语语音。')+field('cooldown')+field('speechHour')+field('speechRoom')+
        notice('单会话上限不超过每小时总上限。演练不会请求语音服务。','violet'),'speech-settings')}
      ${panel(heading('表情收藏',go('stickers','管理表情'),'sticker','coral')+
        field('collect','按规则收录重复出现的表情。')+field('collectHour')+field('collectDay'),'collect-settings')}
      </div>
      <div class="panel savebar"><span class="save-status" role="status"></span><div class="actions">
      ${button('还原','data-revert','secondary','undo')}<button type="submit" id="save" class="primary">检查并保存</button></div></div>
    </form>`;
  }
  function validateSettings(){
    if(!draft||current!=='settings')return;
    const errors={};
    for(const [key,[,lo,hi]] of Object.entries(fields)){
      if(lo===undefined)continue;
      const v=draft[key];
      if(!Number.isInteger(v)||v<lo||v>hi)errors[key]=`请输入 ${lo} 到 ${hi} 之间的整数。`;
    }
    if(!errors.speechHour&&!errors.speechRoom&&draft.speechRoom>draft.speechHour)errors.speechRoom='单会话上限不能超过语音总上限。';
    if(!errors.collectHour&&!errors.collectDay&&draft.collectDay<draft.collectHour)errors.collectDay='每日上限不能低于每小时上限。';
    for(const key of Object.keys(fields)){
      $('#s-'+key).setAttribute('aria-invalid',!!errors[key]);
      $('#error-'+key).textContent=errors[key]||'';
    }
    const count=changed(state.settings,draft).length;
    const invalid=Object.keys(errors).length;
    $('#save').disabled=!count||!!invalid;
    $('[data-revert]').disabled=!count;
    $('.save-status').innerHTML=invalid?icon('warn',17)+invalid+' 项需要修正':count?icon('edit',17)+count+' 项尚未保存':icon('shield',17)+'仅本次演练有效';
    $('.savebar').classList.toggle('invalid',!!invalid);
    return count&&!invalid;
  }
  function discard(action){
    confirm('放弃未保存的设置？','当前修改还没有保存，继续将丢失这些改动。','放弃改动',()=>{
      draft=null;closeModal();action();
    },{danger:true,backLabel:'继续调整'});
  }
  function saveSettings(){
    if(!validateSettings())return;
    const command={op:'settings.save',revision:state.revision,value:{...draft}};
    confirm('确认保存设置？','刷新页面会保留改动，重启演练服务后恢复初始设置。','保存设置',
      ()=>sync(command,'设置已保存至本次演练'),{extra:changes(state.settings,draft)});
  }


  const tokenBadge = {
    review:['待复核','gold'],archive:['已归档','violet'],active:['可检索','teal'],
    approved:['已通过','teal'],ignored:['已忽略','violet'],pending:['待处理','blue'],expired:['已过期','gold'],draft:['待审核','blue']
  };
  const stateBadge = state=>badge(...tokenBadge[state]);
  const card = (id,content,cls='')=>`<article data-entry="${html(id)}" class="panel entry ${cls}" tabindex="-1">${content}</article>`;
  const textOf = (s,caption='')=>`<div class="quote">${caption?`<small>${html(caption)}</small>`:''}${html(s)}</div>`;
  const listHeader = (title,key,options,placeholder='',extra='')=>`<section class="list-head">
    <div class="list-main"><h2>${title}<small id="matches"></small></h2>${tabs(key,options)}</div>
    ${placeholder?`<div class="list-tools">${extra}<label class="find">${icon('search',17)}
      <input type="search" id="query" placeholder="${placeholder}" aria-label="${placeholder}" autocomplete="off" value="${html(filters[key+'Query'])}"></label></div>`:''}</section>`;
  const match = (s,k)=>plain(s).includes(plain(filters[k+'Query']));
  const numberOf = n=>`<span aria-live="polite" class="sr-only">已显示 ${n} 项</span><span aria-hidden="true">${n}</span>`;
  function repaintList(){
    const getRows={notes:noteRows,stickers:stickerRows,inbox:socialRows,audit:auditRows};
    const rows=getRows[current]();
    $('#matches').innerHTML=numberOf(rows.length);
    $('#rows').innerHTML=rows.join('')||empty('当前筛选下没有记录。');
  }
  const list = (key,fn,cls='')=>`<div class="${cls}" id="rows" data-list-type="${key}">${fn().join('')||empty('当前筛选下没有记录。')}</div>`;
  function notes(){
    const rooms=[...new Set(state.notes.map(n=>n.room))];
    const room=`<label class="select-label">会话<select id="room" aria-label="按会话筛选"><option value="">全部会话</option>
      ${rooms.map(name=>`<option value="${html(name)}" ${filters.room===name?'selected':''}>${html(name)}</option>`).join('')}</select></label>`;
    return listHeader('记忆条目','notes',[['all','全部'],['review','待复核'],['active','可检索'],['archive','归档']],'搜索主题、内容或来源',room)+
      list('notes',noteRows,'note-grid');
  }
  function noteRows(){
    return state.notes.filter(n=>(filters.notes==='all'||filters.notes===n.state)&&(!filters.room||n.room===filters.room)&&
      match([n.topic,n.body,n.source,n.room].join(' '),'notes')).map(n=>{
      const review=n.state==='review';
      const versions=itemButton('versions',n.id,'历史版本 '+n.versions.length,'history','bare',!n.versions.length);
      const controls=review?(n.canApprove?itemButton('note.approve',n.id,'确认来源','check'):
        `<span class="readonly">${icon('lock',15)}来源未核实，无法通过</span>`):
        versions+(n.state==='active'?itemButton('note.archive',n.id,'归档','archive','bare')+itemButton('editor',n.id,'编辑','edit'):'');
      return card(n.id,`<div class="item-head"><h3>${html(n.topic)}</h3>${stateBadge(n.state)}</div>
        <p class="meta">${icon('rooms',16)}${html(n.room)}<span>·</span>${time(n.updated).slice(5)}</p>
        <p class="body-copy">${html(n.body)}</p><p class="origin">${icon('shield',15)}${html(n.source)}</p>
        <div class="actions">${controls}</div>`,'note');
    });
  }
  function editor(note,body=note.body){
    editState={note,initial:note.body,text:body};
    openModal('编辑记忆',`<p class="intro">${html(note.topic)} · ${html(note.room)}</p>
      <label class="copy-label">正文<textarea id="bodyEdit" aria-describedby="editHint chars" autofocus rows="5" spellcheck="false">${html(body)}</textarea></label>
      <div class="editor-footer"><span id="editHint">请使用单行合成内容，避免隐私和链接。</span><span id="chars"></span></div>`,
      button('取消','data-close')+button('检查改动','data-review-edit','primary'),'edit');
    validateBody();
  }
  function validateBody(){
    const raw=$('#bodyEdit').value;
    editState.text=raw;
    const value=raw.trim().normalize('NFC');
    const normalized=value.normalize('NFKC');
    const size=[...raw.trim()].length;
    let msg='';
    if(!value)msg='正文不能为空。';
    else if(size>300||[...value].length>300||[...normalized].length>300)msg='请将正文缩短到 300 个字以内。';
    else if(/[\p{Cc}\p{Cs}\p{Cf}<>]/u.test(normalized))msg='请去除换行和特殊控制字符。';
    $('#chars').textContent=size+' / 300';
    $('#modalError').textContent=msg;
    $('#bodyEdit').setAttribute('aria-invalid',!!msg);
    $('[data-review-edit]').disabled=!!msg||value===editState.initial.trim().normalize('NFC');
    return msg?'':value;
  }
  function checkEdit(){
    const value=validateBody();
    if(!value)return;
    const {note,text}=editState;
    const command={revision:state.revision,op:'note.edit',id:note.id,value:text.trim()};
    confirm('保存记忆改动？','原文会留在历史版本中，可以稍后恢复。','保存记忆',()=>sync(command,'记忆已更新，原文已存入历史版本'),
      {extra:textOf(note.body,'原文')+textOf(value,'保存后'),backLabel:'继续编辑',back:()=>editor(note,text)});
  }
  function versions(note){
    openModal('历史版本',`<p class="intro">${html(note.topic)} · ${html(note.room)}</p>${textOf(note.body,'当前内容')}
      <div class="versions">${note.versions.map(v=>`<div><div><b>版本 ${fmt(v.id)}</b><small>${time(v.at)}</small></div><p>${html(v.body)}</p>
       ${button('恢复此版本',`data-restore="${v.id}" data-id="${html(note.id)}"`,'secondary','undo')}</div>`).join('')}</div>`,button('关闭','data-close'),'history');
  }
  function stickers(){
    return listHeader('表情目录','stickers',[['all','全部'],['ready','可用'],['hidden','隐藏'],['missing','缺文件']],'搜索名称或标签')+
      list('stickers',stickerRows,'sticker-grid')+
      notice('图标仅作演示。表情需要在目录中显示且具备本地文件才可使用。演练不会加载外部图片或发送消息。','blue','sticker');
  }
  function stickerRows(){
    return state.stickers.filter(s=>(filters.stickers==='all'||(filters.stickers==='ready'?ready(s):filters.stickers==='hidden'?s.hidden:!s.ready))&&
      match([s.name,...s.tags].join(' '),'stickers')).map(s=>{
      const color=['teal','violet','coral','blue','gold','blue'][state.stickers.indexOf(s)%6];
      return card(s.id,`<div class="picture ${color}"><span aria-hidden="true">${html(s.icon)}</span>
        <div>${s.hidden?badge('已隐藏','violet'):''}${s.ready?(s.hidden?'':badge('可用','teal')):badge('缺文件','gold')}</div></div>
        <h3>${html(s.name)}</h3><p class="meta">${s.tags.map(t=>'#'+html(t)).join('　')}</p>
        <div class="item-foot"><span>使用 ${fmt(s.uses)} 次</span>
        ${itemButton(s.hidden?'sticker.show':'sticker.hide',s.id,s.hidden?'恢复显示':'隐藏',s.hidden?'eye':'hidden')}</div>`,'sticker-item');
    });
  }
  function inbox(){
    return listHeader('本地审核','inbox',[['all','全部'],['friends','好友申请'],['drafts','动态草稿'],['pending','待处理']])+
      notice('审核结果只记录在本次演练中。不会添加真实好友，也不会发布动态。','teal','shield')+
      list('inbox',socialRows,'inbox-list');
  }
  function socialRows(){
    const rows=[...state.friends.map(f=>({...f,group:'friends'})),...state.drafts.map(d=>({...d,group:'drafts'}))];
    return rows.filter(x=>['all',x.group].includes(filters.inbox)||(filters.inbox==='pending'&&isPending(x))).sort((a,b)=>b.at-a.at).map(x=>{
      const friend=x.group==='friends',key=friend?'friend':'draft';
      const info=friend?'好友申请':'动态草稿';
      const controls=isPending(x)?itemButton(key+'.ignore',x.id,friend?'忽略':'搁置','','bare')+
        itemButton(key+'.approve',x.id,'通过','check'):x.state==='expired'?'':itemButton(key+'.undo',x.id,'撤销决定','undo');
      return card(x.id,`${flair(friend?'people':'edit',friend?'teal':'violet',21)}
        <div class="item-copy"><div class="item-head"><h3>${html(friend?x.label:x.title)}</h3>
        ${!friend&&x.state==='ignored'?badge('已搁置','violet'):stateBadge(x.state)}</div>
        <p class="meta">${info} · ${time(x.at)}</p>${friend?'':`<p class="body-copy">${html(x.text)}</p>`}</div>
        <div class="actions">${controls}</div>`,'review-item');
    });
  }


  function usage(){
    const {usage:u,settings:s}=state;
    const ratio=max(u.voiceHour,s.speechHour);
    const gap=Math.max(0,s.speechHour-u.voiceHour);
    const day=html(u.day).replaceAll('-','.');
    const chart=`<div class="meter blue"><svg viewBox="0 0 200 119" aria-hidden="true">
      <path d="M16 102a84 84 0 0 1 168 0" fill="none" stroke="#eaf1fc" stroke-linecap="round" stroke-width="19"/>
      <path class="arc" d="M16 102a84 84 0 0 1 168 0" fill="none" pathLength="100" stroke="currentColor" stroke-dasharray="${ratio} 100" stroke-linecap="${ratio?'round':'butt'}" stroke-width="19"/>
      </svg><div><strong>${fmt(u.voiceHour)} <small>/ ${fmt(s.speechHour)}</small></strong><span>近一小时尝试</span></div></div>`;
    return `<div class="list-main"><h2>演练用量</h2>${badge(day,'blue')}</div>
      <div class="stat-grid">${[
        ['Gemini 请求',fmt(u.requests),'次请求','cloud','blue'],['模型用量',fmt(u.tokens),'Token','chart','teal'],
        ['Fish Audio 请求',fmt(u.voice),'次语音请求','mic','violet'],['官方剩余额度','未知','未连接官方服务','lock','coral']
      ].map(([title,value,note,name,c])=>`<div class="stat panel ${c}"><span class="stat-top">${flair(name,c)}${title}</span><strong style="--digits:${value.length}">${value}</strong><span class="stat-caption">${note}</span></div>`).join('')}</div>
      <div class="split">${panel(heading('语音使用限制',go('settings','调整设置'))+chart+`<p class="meter-caption">${
        !s.speech?'语音回复已关闭':gap?'按演练总上限还可尝试 '+fmt(gap)+' 次':'已达到演练总上限'
      }</p>`+notice('此处只按演练的每小时总上限计算。实际可用次数还受单会话限制和冷却时间影响。'),'usage-meter')}
      ${panel(heading('计数说明','','info','teal')+`<ul class="bounds">
        <li><h3>仅作演练</h3><p>日期和用量由本地合成数据提供，页面刷新不会向官方服务查询额度。</p></li>
        <li><h3>请求与用量分别统计</h3><p>请求数按调用次数统计，模型用量按记录的 Token 合计。</p></li>
        <li><h3>未读取官方余额</h3><p>演练没有连接 Gemini 或 Fish Audio 的计费系统，无法推断真实剩余量。</p></li>
      </ul>`)}</div>`;
  }
  function audit(){
    const groups=[['all','全部'],['settings','设置'],['notes','记忆'],['stickers','表情'],['inbox','审核']];
    return listHeader('最近操作','audit',groups,'搜索操作或对象')+
      panel(list('audit',auditRows,'audit-list')+`<p class="caption">最多显示最近 60 条操作。时间为北京时间。</p>`,'audit-panel')+
      panel(`<div><h2>重置本次演练</h2><p class="caption">恢复初始合成数据，保留本次操作记录。</p></div>
        ${button('重置演练','data-op="lab.reset"','secondary reset','reset')}`,'reset-panel');
  }
  function auditRows(){
    return state.audit.filter(row=>{
      const group=row.action.includes('记忆')?'notes':row.action.includes('表情')?'stickers':
        /好友|草稿/.test(row.action)?'inbox':row.action.includes('设置')?'settings':'home';
      return ['all',group].includes(filters.audit)&&match(row.action+' '+row.target,'audit');
    }).map(r=>`<div class="audit-row"><span class="revision">#${fmt(r.id)}</span>
      <strong>${html(r.action)}</strong><span>${html(r.target)}</span><time>${time(r.at)}</time></div>`);
  }

  function decide(op,id,version){
    const [group,operation]=op.split('.');
    const command={revision:state.revision,op};
    const item=state[group+'s']?.find(x=>x.id===id);
    if(item)command.id=item.id;
    const ask=(title,desc,label,success,options)=>confirm(title,desc,label,()=>sync(command,success),options);
    if(op==='lab.reset')return ask('重置本次演练？','设置、记忆与历史版本、表情、申请和草稿将恢复到初始状态。操作记录会保留，其他改动无法找回。',
      '确认重置','已恢复初始合成数据，操作记录保留',{danger:true});
    if(!item)return;
    if(op==='note.approve'&&item.state==='review'&&item.canApprove){
      return ask('确认记忆来源？','通过后，这条记忆可在原会话中检索。','确认通过','记忆已通过复核',
        {extra:textOf(item.body,item.topic+' · '+item.room)+notice(item.source,'teal','shield')});
    }
    if(op==='note.archive'&&item.state==='active'){
      return ask('归档这条记忆？','归档后将退出检索，原文保留在历史版本中。','归档','记忆已归档',
        {danger:true,extra:textOf(item.body,item.topic)});
    }
    if(op==='note.restore'&&['active','archive'].includes(item.state)){
      const v=item.versions.find(row=>row.id===version);
      if(!v)return;
      command.value=v.id;
      return ask('恢复到版本 '+fmt(v.id)+'？','恢复后可在原会话中检索，当前内容会存入历史版本。','确认恢复','记忆版本已恢复',
        {extra:textOf(item.body,'当前内容')+textOf(v.body,'恢复后'),back:()=>versions(item),backLabel:'返回版本'});
    }
    if(group==='sticker'){
      const hide=operation==='hide';
      return ask((hide?'隐藏':'恢复显示')+'「'+item.name+'」？',hide?'这项表情会退出可用目录，可以稍后恢复。':
        item.ready?'恢复显示后，这项表情会回到可用目录。':'这项表情缺少本地文件，恢复显示后仍然无法使用。',
        hide?'确认隐藏':'恢复显示',hide?'表情已隐藏':'表情已恢复显示');
    }
    if(group==='friend'||group==='draft'){
      const friend=group==='friend',undo=operation==='undo',approve=operation==='approve';
      const label=undo?'撤销决定':approve?'通过':friend?'忽略':'搁置';
      const title=undo?'撤销这次决定？':label+(friend?'好友申请？':'动态草稿？');
      const desc=undo?'撤销后可以重新审核。':friend?'只更新演练记录，不会添加好友或通知对方。':'只更新演练记录，不会发布或发送这条动态。';
      return ask(title,desc,undo?label:'确认'+label,undo?'已撤销决定，可重新审核':(friend?'申请':'草稿')+'已'+label,
        {extra:friend?textOf(item.label,'合成申请人'):textOf(item.text,item.title)});
    }
  }

  // 委托交互只分派本地视图动作。唯一的写入出口是确认对话框。
  document.addEventListener('click',event=>{
    if(busy||event.target.closest('#appearanceDialog'))return;
    const b=event.target.closest('button');
    if(!b){
      if(event.target.id==='veil')drawer(false,true);
      if(event.target===modal){
        const box=modal.getBoundingClientRect();
        const {clientX:x,clientY:y}=event;
        if(x<box.left||x>box.right||y<box.top||y>box.bottom)cancel();
      }
      return;
    }
    if(b.disabled)return;
    const d=b.dataset;
    if(!d.page)++navId;
    if(b.id==='refresh'||Object.hasOwn(d,'reload')){
      if(dirtySettings())return discard(()=>sync());
      return sync();
    }
    if(!state)return;
    if(Object.hasOwn(d,'close'))return cancel();
    if(Object.hasOwn(d,'confirm'))return confirmAction?.();
    if(Object.hasOwn(d,'info'))return about();
    if(b.id==='menu'||b.id==='more')return drawer(true,false,b);
    if(b.id==='dismissNav')return drawer(false,true);
    if(b.id==='motion'){
      animate=!animate;updateMotion();
      try{localStorage.setItem('stardust-motion',animate?'on':'off');}catch{}
      return;
    }
    if(needsRefresh)return;
    if(d.page)return goTo(d.page,d.focus,d.list);
    if(d.filter){
      filters[current]=d.filter;
      for(const choice of $$('[data-filter]',page))choice.setAttribute('aria-pressed',choice===b);
      repaintList();
    }
    if(d.toggle){
      draft[d.toggle]=!draft[d.toggle];
      b.setAttribute('aria-checked',draft[d.toggle]);
      validateSettings();
    }
    if(Object.hasOwn(d,'revert'))return discard(()=>render());
    if(d.op==='editor'||d.op==='versions'){
      const n=state.notes.find(note=>note.id===d.id);
      if(!n)return;
      if(d.op==='editor'&&n.state==='active')return editor(n);
      if(d.op==='versions'&&n.versions.length)return versions(n);
    }
    if(Object.hasOwn(d,'reviewEdit'))return checkEdit();
    if(d.restore)return decide('note.restore',d.id,Number(d.restore));
    if(d.op)decide(d.op,d.id);
  });
  document.addEventListener('input',event=>{
    if(busy||!state)return;
    const el=event.target;
    if(!page.contains(el)&&!modal.contains(el))return;
    ++navId;
    if(el.id==='query'){
      filters[current+'Query']=el.value;
      repaintList();
    }
    if(el.id==='bodyEdit')validateBody();
    if(el.form?.id==='prefs'){
      const slider=$('#wakeSlider');
      if(el===slider)$('#s-wake').value=slider.value;
      const key=el===slider?'wake':el.name;
      draft[key]=el.valueAsNumber;
      if(key==='wake'&&Number.isFinite(draft.wake)){
        slider.value=String(draft.wake);slider.style.setProperty('--amount',slider.value+'%');
      }
      validateSettings();
    }
  });
  document.addEventListener('change',event=>{
    if(event.target.id==='room'&&page.contains(event.target)){++navId;filters.room=event.target.value;repaintList();}
  });
  document.addEventListener('submit',event=>{
    if(event.target.id!=='prefs')return;
    event.preventDefault();
    if(!busy&&!needsRefresh)saveSettings();
  });
  document.addEventListener('keydown',event=>{
    if(event.isComposing||event.repeat)return;
    if(event.key==='Escape'&&!modal.open&&document.body.classList.contains('drawer'))drawer(false,true);
  });
  modal.addEventListener('cancel',event=>{event.preventDefault();cancel();});
  window.addEventListener('beforeunload',event=>{
    if(!dirtySettings()&&(!editState||editState.text===editState.initial)&&!uncertain)return;
    event.preventDefault();event.returnValue=true;
  });
  mobile.addEventListener('change',()=>drawer(false));
  reduced.addEventListener('change',updateMotion);
  readKey();
  navigation();
  sync();
})();
