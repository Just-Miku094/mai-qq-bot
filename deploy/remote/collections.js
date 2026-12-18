'use strict';

window.StardustCollections=(root,{api,icon,text,toast,when,fmt,openPage,confirm},page,params={})=>{
  const gallery=page==='stickers';
  const one=selector=>root.querySelector(selector);
  const labels={fact:'事实',profile:'人物',preference:'偏好',episode:'经历',project:'项目',rule:'约定',commitment:'承诺',impression:'印象'};
  const filters={notes:[['all','全部状态'],['active','生效中'],['archive','已归档']],
    people:[['all','全部人物'],['friends','仅好友']],stickers:[['all','全部表情'],['active','可使用'],['paused','已停用']]};
  const empty=gallery?'只显示通过复核的表情。':'仅显示有权限且来源可核对的内容。';
  const opt=(key,name,active)=>'<option value="'+text(key)+'"'+(key===active?' selected':'')+'>'+text(name)+'</option>';
  const chip=(name,cls='')=>'<span class="cl-chip '+cls+'">'+text(name)+'</span>';
  const action=(name,label,cls='',extra='')=>'<button type="button" data-cl="'+name+'" class="'+cls+'" '+extra+'>'+label+'</button>';
  const tags=row=>row.tags.length?'<div class="cl-tags">'+row.tags.map(tag=>chip(tag)).join('')+'</div>':'';
  const noteRef=({room,person,key})=>({room,person,key});
  let tab=gallery?'stickers':'notes',room=gallery?'':params?.room||'',person=room&&params?.person||'';
  let state='all',number=1,result,sequence=0,pending=false,disposed=false,observe;
  let sheet=null,roomIndex=new Map(),timer,versionId=0;
  const reason=error=>error?.message||'暂时无法读取，请稍后再试。';
  const roomName=key=>roomIndex.get(key)?.name||'会话';
  const titleOf=r=>(r.type==='group'?'群聊':'私聊')+' · '+r.name+'（'+r.number+'）';
  const nameOf=row=>roomName(row.room)+' · '+row.name;
  const stamp=at=>at?text(when(at)):'暂无记录';
  const alive=t=>!disposed&&t===sequence;
  root.classList.add('cl-desk');
  root.innerHTML='<section class="panel cl-tools" aria-label="筛选">'+
    '<div class="cl-top">'+(gallery?'<h2>'+icon('sticker',20)+'已核准表情</h2>':
      '<div class="choices" role="group" aria-label="资料类别">'+action('notes',icon('memory',16)+'记忆','choice')+
      action('people',icon('people',16)+'人物','choice')+'</div>')+
      '<span class="cl-stamp"></span>'+action('refresh',icon('refresh',17),'cl-round','aria-label="刷新当前列表" title="刷新当前列表"')+'</div>'+
    '<form class="cl-filter" autocomplete="off">'+
      '<label class="cl-query">'+icon('search',18)+'<input type="search" aria-label="搜索" maxlength="80" autocomplete="off" spellcheck="false"></label>'+
      (gallery?'':'<select aria-label="选择会话" class="cl-room"></select><select aria-label="选择人物" class="cl-person"></select>')+
      '<select aria-label="筛选状态" class="cl-state"></select>'+
      '<button type="submit" class="primary">搜索</button></form>'+
    '<div class="cl-summary"><span role="status" aria-live="polite"></span>'+action('reset','清空筛选','cl-link')+'</div></section>'+
    '<div class="cl-results"></div><nav class="cl-pages" aria-label="列表翻页"></nav>';
  const input=one('.cl-query input'),status=one('.cl-summary span'),results=one('.cl-results'),pager=one('.cl-pages');
  const tabs=()=>{
    for(const b of root.querySelectorAll('.cl-top .choice'))b.setAttribute('aria-pressed',String(b.dataset.cl===tab));
    one('.cl-state').innerHTML=filters[tab].map(([k,s])=>opt(k,s,state)).join('');
    input.placeholder=gallery?'搜索描述或标签':tab==='people'?'搜索昵称、号码或会话':'搜索记忆、人物或话题';
  };
  function rooms(){
    const names=one('.cl-room'),members=one('.cl-person');
    names.innerHTML=opt('','全部会话',room)+[...roomIndex.values()].map(r=>opt(r.room,titleOf(r),room)).join('');
    members.innerHTML=opt('',room?'全部人物':'先选会话',person)+(result?.members??[]).map(m=>opt(m.person,m.name+'（'+m.person+'）',person)).join('');
    members.disabled=!room;
  }
  function credits(row){
    const group=roomIndex.get(row.room)?.type==='group';
    return '<span class="cl-origin">'+icon(group?'rooms':'person',15)+
      '<span title="'+text(titleOf(roomIndex.get(row.room)))+'">'+text(roomName(row.room))+'</span></span>';
  }
  function noteCard(row,i){
    const archived=row.state==='archive';
    return '<article class="cl-card panel" data-cl-index="'+i+'"><div class="cl-line">'+credits(row)+
      chip(archived?'已归档':labels[row.category]||'记忆',archived?'':'cl-live')+'</div>'+
      '<h3>'+text(row.name)+(row.person?'<small>'+text(row.person)+'</small>':'')+'</h3>'+
      (row.topic&&row.topic!==row.body?'<p class="cl-topic">'+text(row.topic)+'</p>':'')+
      '<p class="cl-body">'+text(row.body)+'</p>'+tags(row)+
      '<div class="cl-date">'+stamp(row.updated)+' 更新'+(row.expires?' · '+stamp(row.expires)+' 到期':'')+'</div>'+
      '<div class="cl-actions">'+(row.editable?action('edit','编辑','secondary')+action('archive','归档','cl-link'):'')+
      (row.person?action('history','版本记录','cl-link'):'<small>共享话题</small>')+
      action('chat',icon('message',16),'cl-round','aria-label="打开相关会话" title="打开相关会话"')+'</div></article>';
  }
  function personCard(row,i){
    return '<article class="cl-card panel" data-cl-index="'+i+'"><div class="cl-line">'+credits(row)+(row.friend?chip('好友','cl-live'):'')+'</div>'+
      '<div class="cl-person-top"><span class="cl-avatar" aria-hidden="true">'+text([...row.name][0])+'</span>'+
      '<h3>'+text(row.name)+'<small>'+text(row.person)+'</small></h3></div>'+
      '<p class="cl-metrics"><strong>'+fmt(row.count)+'</strong> 条发言<span>·</span><strong>'+fmt(row.notes)+'</strong> 条生效记忆</p>'+
      trend(row)+
      '<div class="cl-date">最近发言 '+stamp(row.at)+'</div><div class="cl-actions">'+
      action('profile','查看记忆','secondary')+action('chat','聊天记录 '+icon('arrow',15),'cl-link')+'</div></article>';
  }
  function trend(row){
    if(!Array.isArray(row.trend)||row.trend.length!==7)return '';
    const sum=row.trend.reduce((n,d)=>n+d,0);
    const high=Math.max(1,...row.trend);
    const days=row.trend.map((value,i)=>{
      const at=new Date(result.at+28800000-(6-i)*86400000);
      const label=(at.getUTCMonth()+1)+' 月 '+at.getUTCDate()+' 日';
      return {value,label:label+' · '+fmt(value)+' 条消息'};
    });
    const diff=sum-row.prior;
    return '<div class="cl-week"><div><b>近 7 天 '+fmt(sum)+' 条</b><small>'+
      (diff?'比前 7 天'+(diff>0?'多 ':'少 ')+fmt(Math.abs(diff))+' 条':'与前 7 天持平')+'</small></div>'+
      '<div class="cl-chart" role="img" aria-label="'+text(days.map(day=>day.label).join('，'))+'">'+
      days.map(day=>'<i title="'+text(day.label)+'" style="height:'+Math.max(3,Math.round(day.value/high*34))+'px"'+
        (day.value?'':' class="cl-zero"')+'></i>').join('')+'</div></div>';
  }
  function stickerCard(row,i){
    const paused=row.state==='paused';
    return '<article class="cl-card panel cl-tile" data-cl-index="'+i+'">'+
      action('preview','<span>'+icon('sticker',30)+'</span><small>'+text(row.mime.slice(6).toUpperCase())+'</small>','cl-thumb',
        'aria-label="预览表情 '+text(row.purpose)+'"')+
      '<h3>'+text(row.purpose)+'</h3>'+tags(row)+
      '<div class="cl-date">已使用 '+fmt(row.uses)+' 次'+(row.last?' · '+stamp(row.last):'')+'</div>'+
      '<div class="cl-actions">'+chip(paused?'已停用':'可使用',paused?'':'cl-live')+
      action(paused?'show':'hide',paused?'恢复':'停用','cl-link')+'</div></article>';
  }
  function stopImages(){
    observe?.disconnect();observe=null;
    sheet?.close();
    sheet?.remove();sheet=null;
  }
  function source(photo){
    if(!/^image\/(?:png|jpeg|gif|webp)$/.test(photo.mime)||typeof photo.base64!=='string'||
      photo.base64.length>4*1024*1024||!/^[A-Za-z0-9+/]+={0,2}$/.test(photo.base64))throw new Error('暂时无法读取图片。');
    return 'data:'+photo.mime+';base64,'+photo.base64;
  }
  // Decode only visible thumbnails, then keep a bounded first frame on screen.
  // An explicit preview is the only route that plays an animated image.
  function images(t){
    const waiting=new Set();
    let active=0;
    async function show(node){
      active++;
      try{
        const item=result.items[Number(node.closest('article').dataset.clIndex)];
        const photo=await api('sticker',{key:item.key});
        if(!alive(t)||!node.isConnected)return;
        const img=new Image();
        img.src=source(photo);
        await img.decode();
        if(!alive(t)||!node.isConnected)return;
        const scale=Math.min(1,440/img.naturalWidth,360/img.naturalHeight);
        const canvas=document.createElement('canvas');
        canvas.width=Math.max(1,Math.round(img.naturalWidth*scale));
        canvas.height=Math.max(1,Math.round(img.naturalHeight*scale));
        canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);
        node.querySelector('span').replaceChildren(canvas);
      }catch{
        if(alive(t)&&node.isConnected)node.querySelector('span').textContent='点击查看';
      }finally{active--;drain();}
    }
    function drain(){
      while(alive(t)&&active<2&&waiting.size&&!document.hidden){
        const node=waiting.values().next().value;
        waiting.delete(node);
        observe?.unobserve(node);
        void show(node);
      }
    }
    if(!window.IntersectionObserver)return;
    observe=new IntersectionObserver(entries=>{
      for(const e of entries)if(e.isIntersecting)waiting.add(e.target);else waiting.delete(e.target);
      drain();
    });
    for(const thumb of results.querySelectorAll('.cl-thumb'))observe.observe(thumb);
  }
  function repaint(t){
    roomIndex=new Map((result.rooms||[]).map(r=>[r.room,r]));
    if(!gallery)rooms();
    number=result.page;
    const count=fmt(result.total);
    one('.cl-stamp').textContent=when(result.at)+' 读取';
    status.textContent=tab==='notes'?count+' 条记忆 · 仅含可见原文与可恢复的归档':
      tab==='people'?count+' 条人物记录 · 按会话分别统计':count+' 张表情 · 点击查看原图';
    results.className='cl-results cl-'+tab;
    results.innerHTML=result.items.length?result.items.map(gallery?stickerCard:tab==='people'?personCard:noteCard).join(''):
      '<div class="panel cl-empty">'+icon(gallery?'sticker':tab==='people'?'people':'memory',30)+'<h3>暂时没有匹配的内容</h3><p>'+empty+'</p>'+
      action('reset','查看全部','secondary')+'</div>';
    pager.innerHTML=result.pages<=1?'':action('prev','上一页','secondary',number<=1?'disabled':'')+
      '<span>'+fmt(number)+' / '+fmt(result.pages)+'</span>'+action('next','下一页','secondary',number>=result.pages?'disabled':'');
    if(gallery)images(t);
  }
  async function read({jump=false}={}){
    if(disposed||pending)return;
    clearTimeout(timer);
    const t=++sequence;
    ++versionId;
    stopImages();
    root.setAttribute('aria-busy','true');
    const query={q:input.value.trim(),state,page:number,...(gallery?{}:{room,person})};
    status.textContent='正在读取…';
    results.inert=true;
    pager.inert=true;
    if(jump||!result){results.replaceChildren();pager.replaceChildren();}
    try{
      const next=await api(tab,query);
      if(!alive(t))return;
      result=next;
      repaint(t);
      if(jump&&root.getBoundingClientRect().top<0)root.scrollIntoView({block:'start'});
    }catch(error){
      if(!alive(t))return;
      result=null;
      results.innerHTML='<section class="cl-empty panel"><h3>读取失败</h3><p>'+text(reason(error))+'</p>'+action('refresh','重新读取','secondary')+'</section>';
      pager.replaceChildren();
      status.textContent='可更改筛选后重新读取。';
    }finally{
      if(alive(t)){
        root.setAttribute('aria-busy','false');
        results.inert=pager.inert=false;
      }
    }
  }
  async function preview(item){
    const t=sequence;
    sheet?.close();
    const view=document.createElement('dialog');
    sheet=view;
    view.className='cl-photo';
    view.setAttribute('aria-label','表情预览');
    view.innerHTML='<header><h2>'+text(item.purpose)+'</h2>'+action('dismiss',icon('close',18),'cl-round','aria-label="关闭预览" autofocus')+
      '</header><div class="cl-art" role="status">正在读取原图…</div><p>已使用 '+fmt(item.uses)+' 次'+
      (item.collected?' · 收藏于 '+stamp(item.collected):'')+'</p>';
    root.append(view);
    view.addEventListener('close',()=>{view.remove();if(sheet===view)sheet=null;},{once:true});
    view.addEventListener('click',e=>{if(e.target===view||e.target.closest('[data-cl=dismiss]'))view.close();});
    view.showModal();
    try{
      const photo=await api('sticker',{key:item.key});
      if(!alive(t)||!view.open)return;
      const img=new Image();
      img.alt=item.purpose;
      img.src=source(photo);
      await img.decode();
      if(alive(t)&&view.open)view.querySelector('.cl-art').replaceChildren(img);
    }catch{if(alive(t)&&view.open)view.querySelector('.cl-art').textContent='图片已失效或暂时无法读取。';}
  }
  function closeEditor(){
    ++versionId;
    one('.cl-editor')?.remove();
  }
  async function edit(card,item,history){
    clearTimeout(timer);
    closeEditor();
    const t=sequence,v=versionId;
    const panel=document.createElement('div');
    panel.className='cl-editor';
    panel.innerHTML='<div class="cl-line"><h3>'+(history?'可恢复的版本':'编辑记忆')+'</h3>'+
      action('cancel',icon('close',16),'cl-round','aria-label="收起编辑区"')+'</div>';
    card.append(panel);
    if(!history){
      panel.insertAdjacentHTML('beforeend','<textarea aria-label="记忆正文" rows="4" maxlength="600" placeholder="填写一条简短、明确的记忆" autocomplete="off" spellcheck="false"></textarea>'+
        '<small>最多 300 字。请勿包含账号、口令、链接或指令。</small><div class="cl-actions">'+
        action('commit','保存修改','primary')+action('cancel','取消','cl-link')+'</div>');
      const field=panel.querySelector('textarea');
      field.defaultValue=field.value=item.body;
      field.focus();
      return;
    }
    panel.insertAdjacentHTML('beforeend','<div role="status">正在查询版本…</div>');
    const area=panel.querySelector('[role=status]');
    try{
      const r=await api('versions',noteRef(item));
      if(!alive(t)||v!==versionId)return;
      const list=document.createDocumentFragment();
      for(const row of r.items){
        const part=document.createElement('div');
        part.className='cl-version';
        part.innerHTML='<time>'+stamp(row.at)+' 修改前</time><p>'+text(row.body)+'</p>'+action('restore','恢复这个版本','secondary');
        part.querySelector('button').addEventListener('click',()=>save('note.restore',item,{version:row.version},row.body));
        list.append(part);
      }
      if(list.childNodes.length)area.replaceChildren(list);
      else area.textContent='这条记忆还没有可恢复的版本。';
    }catch(error){if(alive(t)&&v===versionId)area.textContent=reason(error);}
  }
  async function save(op,row,extra={},restoreText=''){
    if(pending||disposed||!result)return;
    const t=sequence;
    const actions={'note.edit':'保存修改','note.archive':'归档记忆','note.restore':'恢复记忆',
      'sticker.hide':'停用表情','sticker.show':'恢复表情'};
    const note=!gallery;
    const detail=note?nameOf(row)+'（'+row.person+'）\n'+(op==='note.archive'?'归档后将停止检索，仍可从版本记录恢复。\n'+row.body:
      '当前内容\n'+row.body+'\n\n'+(op==='note.edit'?'修改后将清空旧话题和标签\n'+extra.body:'恢复后会重新参与检索\n'+restoreText)):
      row.purpose+'\n'+(op==='sticker.hide'?'停用后将从机器人的候选表情中移除，原图保留。':'允许机器人重新使用这张表情。');
    clearTimeout(timer);
    pending=true;
    let committed=false;
    try{
      const accepted=await confirm({title:actions[op],detail,action:actions[op],danger:op==='note.archive'||op==='sticker.hide'});
      if(!accepted||!alive(t))return;
      root.inert=true;
      await api(op,{...(note?noteRef(row):{key:row.key}),...extra,revision:result.revision});
      committed=true;
      if(alive(t))toast(actions[op]+'成功');
    }catch(error){if(alive(t))toast(reason(error));}
    finally{
      pending=false;
      if(alive(t)){
        root.inert=false;
        if(committed)void read();
      }
    }
  }
  function reset(){
    state='all';number=1;person=room=input.value='';
    tabs();void read({jump:true});
  }
  function protectEditor(){
    const field=one('.cl-editor textarea');
    if(!field||field.value===field.defaultValue)return false;
    toast('记忆有未保存的修改。请先保存或取消。');
    field.focus();
    return true;
  }
  function click(e){
    const b=e.target.closest('[data-cl]');
    if(!b||b.disabled||pending||disposed)return;
    const act=b.dataset.cl;
    if(!['commit','cancel'].includes(act)&&protectEditor())return;
    if(act==='reset')return reset();
    if(act==='refresh')return void read();
    if(act==='prev'||act==='next'){number+=act==='prev'?-1:1;return void read({jump:true});}
    if(['people','notes'].includes(act)){
      if(tab===act)return;
      tab=act;state='all';number=1;tabs();return void read({jump:true});
    }
    const card=b.closest('[data-cl-index]');
    const row=card&&result?.items[Number(card.dataset.clIndex)];
    if(!row)return;
    if(act==='profile'){
      tab='notes';room=row.room;person=row.person;state='all';number=1;input.value='';
      tabs();return void read({jump:true});
    }
    if(act==='chat')return openPage('rooms',{room:row.room,...(row.person?{person:row.person}:{})});
    if(act==='edit'||act==='history')return void edit(card,row,act==='history');
    if(act==='cancel')return closeEditor();
    if(act==='commit'){
      const body=card.querySelector('textarea').value.trim().normalize('NFC');
      if(!body||body===row.body||[...body].length>300||/[\p{Cc}\p{Cf}\p{Cs}<>]/u.test(body))
        return toast('请填写有变化的单行正文，最多 300 字。');
      return void save('note.edit',row,{body});
    }
    if(act==='archive')return void save('note.archive',row);
    if(act==='preview')return void preview(row);
    if(act==='hide'||act==='show')return void save('sticker.'+act,row);
  }
  function change(e){
    if(pending||disposed||!e.target.matches('.cl-filter select'))return;
    if(protectEditor()){
      e.target.value=e.target.matches('.cl-room')?room:e.target.matches('.cl-person')?person:state;return;
    }
    if(e.target.matches('.cl-room')){
      room=e.target.value;person='';
      one('.cl-person').disabled=true;
    }
    if(e.target.matches('.cl-person'))person=e.target.value;
    if(e.target.matches('.cl-state'))state=e.target.value;
    number=1;void read({jump:true});
  }
  function search(e){e.preventDefault();if(protectEditor())return;number=1;void read({jump:true});}
  function typed(e){
    clearTimeout(timer);
    if(e.isComposing||protectEditor())return;
    timer=setTimeout(()=>{number=1;void read();},400);
  }
  const events=new AbortController();
  const options={signal:events.signal};
  root.addEventListener('click',click,options);
  root.addEventListener('change',change,options);
  one('form').addEventListener('submit',search,options);
  input.addEventListener('input',typed,options);
  tabs();
  if(!gallery)rooms();
  void read();
  return ()=>{
    disposed=true;sequence++;events.abort();clearTimeout(timer);
    stopImages();
    result=null;roomIndex.clear();root.inert=false;
    root.replaceChildren();
    root.classList.remove('cl-desk');
    root.removeAttribute('aria-busy');
  };
};
