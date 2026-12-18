'use strict';
// Presentation preferences only. This file never sees a snapshot, account,
// session token or editor contents. It can also run from the single offline file.
(()=>{
  const root=document.documentElement;
  const get=id=>document.getElementById(id);
  const tag='stardust-appearance-v1';
  const media=key=>matchMedia(key);
  const darkOS=media('(prefers-color-scheme: dark)');
  const stillOS=media('(prefers-reduced-motion: reduce)');
  const opaqueOS=media('(prefers-reduced-transparency: reduce)');
  const mobile=media('(max-width: 800px)');
  const narrow=media('(max-width: 1000px)');
  const defaults={skin:'letter',mode:'system',accent:'auto',art:'gemini',sound:false,solid:root.dataset.remote==='true'?false:null,wide:false,illustrations:false,frost:46};
  const themes={
    gemini:'星辉紫',kimi:'月光银',claude:'琥珀橙',qwen:'青花蓝',
    glm:'墨玉灰',grok:'酒红金',minimax:'珊瑚粉',none:'海风蓝'
  };
  // Small, decorative marks only. Never change a bot's name or account badge.
  const motifs={
    gemini:['M16 1Q18 17 32 18Q18 21 16 37Q14 21 1 18Q14 16 16 1','M34 0Q35 7 42 8Q35 9 34 16Q33 9 26 8Q33 7 34 0'],
    kimi:['M26 3C6 5 14 34 35 25A17 17 0 1 1 26 3','M30 3Q31 12 40 13Q31 14 30 23Q29 14 20 13Q29 12 30 3'],
    claude:['M21 18C12-3 30-3 21 18C29-3 42 10 23 19C44 11 44 29 23 21C42 30 29 43 21 22C30 43 12 43 21 22C12 43 0 30 19 21C-2 29-2 11 19 19C0 10 12-3 21 18','M26 20a5 5 0 1 1-10 0 5 5 0 1 1 10 0'],
    qwen:['M3 25C-1 20 4 13 11 15C15 1 35 5 32 17C40 15 44 26 34 28H8Q5 28 3 25','M7 31H26Q34 32 26 35H7Z'],
    glm:['M5 12L16 1H31L20 12H28L13 31H3L16 12ZM31 22L41 32 31 40 22 32Z','M17 5H25L16 10H10ZM31 26L36 32 31 36 27 32Z'],
    grok:['M20 15Q8 5 1 10Q6 14 5 20Q14 18 14 27Q20 27 21 35Q22 27 28 27Q28 18 37 20Q36 14 41 10Q30 7 22 15L21 9Z','M22 13L26 19 21 26 16 19Z'],
    minimax:['M2 17Q4 13 6 17V23Q4 27 2 23ZM10 10Q12 6 14 10V30Q12 34 10 30ZM18 5Q20 1 22 5V35Q20 39 18 35ZM26 11Q28 7 30 11V29Q28 33 26 29ZM34 16Q36 12 38 16V24Q36 28 34 24Z'],
    none:['M1 14Q9 7 20 14T41 14V19Q31 26 20 19T1 19Z','M1 25Q9 18 20 25T41 25V30Q31 37 20 30T1 30Z']
  };
  const captions={
    skin:{letter:'酸橙来信',glass:'经典玻璃'},
    mode:{light:'浅色',system:'跟随系统',dark:'深色'},
    accent:{auto:'自动',breeze:'海蓝',iris:'鸢尾',tide:'松石',rose:'蔷薇'},
    art:{gemini:'Gemini',kimi:'Kimi',claude:'Claude',qwen:'Qwen',glm:'GLM',grok:'Grok',minimax:'MiniMax',none:'海风'}
  };
  const icons={
    back:'M15 5 8 12l7 7',
    next:'m9 5 7 7-7 7',
    view:'M2 12S6 5 12 5s10 7 10 7-4 7-10 7S2 12 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    light:'M16.8 12a4.8 4.8 0 1 1-9.6 0 4.8 4.8 0 1 1 9.6 0M12 1.4v2.1M12 20.5v2.1M22.6 12h-2.1M3.5 12H1.4M19.5 4.5 18 6M6 18l-1.5 1.5M19.5 19.5 18 18M6 6 4.5 4.5',
    dark:'M21 13.2A9.1 9.1 0 1 1 10.8 3a7.5 7.5 0 0 0 10.2 10.2ZM17.5 2v4.5M15.25 4.25h4.5M21.5 8.5v.2',
    system:'M4 4.5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-10a2 2 0 0 1 2-2ZM8 21.5h8M12 18.5v3',
    brushes:'M12 2.3a9.7 9.7 0 1 0 .2 19.4c2 0 2.9-1.5 2.1-3.1-1.5-3.1-.1-4.3 2.1-4.3h1.5C24.4 14.3 22.5 2.3 12 2.3ZM7 11a.65.65 0 1 0-1.3 0A.65.65 0 1 0 7 11ZM10.2 7a.65.65 0 1 0-1.3 0 .65.65 0 1 0 1.3 0ZM15 6.7a.65.65 0 1 0-1.3 0 .65.65 0 1 0 1.3 0ZM18.4 10a.65.65 0 1 0-1.3 0 .65.65 0 1 0 1.3 0Z',
    close:'M6 6 18 18M18 6 6 18',
    wide:'M4 3.5h16a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2ZM9 4v16m5-11 3 3-3 3',
    music:'M10 5 5.5 9H3a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h2.5l4.5 4a.9.9 0 0 0 1.5-.7V5.7A.9.9 0 0 0 10 5ZM16 8a5.6 5.6 0 0 1 0 8M19 5a9.9 9.9 0 0 1 0 14',
    glass:'m12 2 10 5.5L12 13 2 7.5Zm-10 10 10 5.5L22 12M2 16.5 12 22l10-5.5',
    motion:'M2 9h9a3.7 3.7 0 1 0-3.6-4M2 13h16a3.6 3.6 0 1 0-3.3-5M4 17h8a2.7 2.7 0 1 1-2.7 3',
    tick:'m5 12 4 4L19 6',
    reset:'M3 5v6h6M3.2 10.2A9 9 0 1 1 4 16'
  };
  const glyph=(key,px=19)=>'<svg class="i" viewBox="0 0 24 24" fill="none" aria-hidden="true" width="'+px+
    '" height="'+px+'" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="'+icons[key]+'"/></svg>';
  let p={...defaults};
  const letter=()=>p.skin==='letter';
  function read(){
    try{
      const saved=JSON.parse(localStorage.getItem(tag));
      for(const [k,value] of Object.entries(defaults)){
        const v=saved?.[k];
        if(k==='frost'){if(Number.isInteger(v)&&v>=0&&v<=100)p.frost=v;continue;}
        if(typeof value==='string'?typeof v==='string'&&Object.hasOwn(captions[k],v):typeof v==='boolean')p[k]=v;
      }
      // Earlier builds wrote "breeze" even when only the light switch was used.
      if(saved?.edition!==2&&p.accent==='breeze')p.accent='auto';
    }catch{}
  }
  const write=()=>{try{localStorage.setItem(tag,JSON.stringify({...p,edition:2}));}catch{}};
  const dark=()=>p.mode==='dark'||p.mode==='system'&&darkOS.matches;
  const motion=()=>!stillOS.matches&&!root.classList.contains('still');
  function frost(){
    root.style.setProperty('--frost-fill',(30+p.frost*.5)+'%');
    root.style.setProperty('--frost-radius',(12+p.frost*.25)+'px');
    root.style.setProperty('--frost-position',p.frost+'%');
    if(get('frostLevel'))get('frostLevel').textContent=p.frost+'%';
  }
  const prefs=()=>{
    root.dataset.skin=p.skin;
    root.dataset.accent=letter()?'auto':p.accent;
    root.dataset.palette=letter()?'letter':p.accent==='auto'?p.art:p.accent;
    root.dataset.art=p.art;
    root.dataset.illustrations=String(!letter()&&p.illustrations);
    frost();
    root.dataset.solid=String(letter()||(p.solid??opaqueOS.matches));
    root.dataset.rail=p.wide?'wide':'compact';
  };
  read();prefs();
  root.dataset.theme=dark()?'dark':'light';
  const createButton=(id,cls,label,inner)=>{
    const b=document.createElement('button');
    b.type='button';b.id=id;b.className=cls;
    b.setAttribute('aria-label',label);b.title=label;b.innerHTML=inner;
    return b;
  };
  const tools=document.querySelector('#head .tools');
  const switcher=createButton('themeToggle','theme-toggle','切换深浅色','<span class="theme-knob"></span>'+glyph('light',17)+glyph('dark',17));
  const styleButton=createButton('design','icon-btn design-btn','外观与交互',window.StardustLetter.icon('brushes',20));
  const fold=createButton('foldRail','rail-fold','展开侧栏',glyph('wide')+'<span>收起侧栏</span>');
  const strip=document.querySelector('.rail-foot');
  const brand=document.querySelector('.brand');
  const motionButton=get('motion');
  tools.append(switcher,styleButton);
  strip.prepend(fold);
  brand.title='星尘 · QQ Bot';
  const panel=document.createElement('dialog');
  panel.id='appearanceDialog';
  panel.setAttribute('aria-labelledby','look-title');
  styleButton.setAttribute('aria-haspopup','dialog');
  styleButton.setAttribute('aria-controls',panel.id);
  const section=(key,title)=>'<fieldset class="look-'+key+'"><legend>'+title+'</legend><div class="look-group">'+
    Object.entries(captions[key]).map(([value,name])=>'<button type="button" data-look="'+key+'" data-value="'+value+
      '" title="'+(key==='art'?name+' · '+themes[value]:name)+'">'+(key==='art'?'<span class="thumb" aria-hidden="true"></span>':key==='mode'?glyph(value,16):'<span class="dot-swatch" aria-hidden="true">'+glyph('tick',14)+'</span>')+
      '<span>'+name+'</span></button>').join('')+'</div></fieldset>';
  const option=(key,icon,title,desc)=>'<button type="button" class="look-line" role="switch" data-pref="'+key+'">'+
    glyph(icon,18)+'<span>'+title+'<small>'+desc+'</small></span><span class="switch" aria-hidden="true"></span></button>';
  panel.innerHTML='<header><h2 id="look-title">外观与交互</h2><span class="theme-sample"><i aria-hidden="true"></i><span id="paletteName" role="status"></span></span><button type="button" class="icon-btn" id="designClose" aria-label="关闭外观设置">'+glyph('close')+'</button></header>'+
    '<div class="look-scroll">'+section('skin','界面风格')+section('mode','明暗模式')+section('art','主题')+
    '<label class="frost-control" for="frost"><span>磨砂强度 <output id="frostLevel" for="frost"></output></span>'+
    '<input type="range" id="frost" min="0" max="100" step="1"><span><small>通透</small><small>柔雾</small></span></label>'+
    section('accent','强调色')+'<p class="look-explain" id="paletteHint"></p>'+
    '<div class="look-options">'+option('motion','motion','界面动效','液体换肤、切页和状态反馈')+
      option('sound','music','换肤水声','使用本机合成音效，不消耗语音额度')+
      option('solid','glass','降低透明度','增强卡片与背景的对比')+
      option('illustrations','view','显示旧版插画','在总览和生活模拟中显示原有封面')+
      option('wide','wide','展开侧栏','宽屏显示完整页面名称')+'</div>'+
    '<details class="art-credit"><summary>插画署名与许可</summary>'+
      '<p>海岸由本项目绘制。Gemini、Kimi、Claude、Qwen、GLM、Grok 娘原作为 ZipZipPipe（胖次狐）。MiniMax 娘科幻导播形态原作为 @甶丶（Pixiv 72492206）。设定图由 lmy414 补全，选用已裁切、去背及压缩版本。</p>'+
      '<p>github.com/lmy414/ai-chan-sheets<br>补全和相应裁切版本按 CC BY-NC-SA 4.0 提供，保留署名，限非商业用途，衍生素材相同方式共享。原角色权利归原作者。</p>'+
      '<p>creativecommons.org/licenses/by-nc-sa/4.0/</p></details></div>'+
    '<footer><button type="button" id="lookReset">'+glyph('reset',15)+'恢复默认</button>'+
    '<button type="button" id="lookPreview">'+glyph('view',17)+'预览效果</button>'+
    '<button type="button" class="primary" id="lookDone">完成</button></footer>'+
    '<div class="preview-tools"><button type="button" id="lookBack" title="返回外观设置" aria-label="返回外观设置">'+glyph('brushes')+'</button>'+
    '<button type="button" data-slide="-1" aria-label="上一个主题">'+glyph('back')+'</button>'+
    '<span id="coverLabel" role="status" aria-live="polite" aria-atomic="true"></span>'+
    '<button type="button" data-slide="1" aria-label="下一个主题">'+glyph('next')+'</button>'+
    '<button type="button" id="lookDay"></button><button type="button" id="lookFinish" class="primary">完成</button></div>';
  document.body.append(panel);
  get('frost').addEventListener('input',e=>{
    p.frost=e.currentTarget.valueAsNumber;
    frost();write();
  });
  function art(){
    if(letter())return;
    const target=document.querySelector('.portal-hero .cover-art');
    if(!target||target.dataset.decoration===p.art)return;
    target.dataset.decoration=p.art;
    const glyph=target.closest('.portal-hero').querySelector('.twinkle');
    if(glyph){
      glyph.dataset.motif=p.art;
      glyph.replaceChildren(...motifs[p.art].map(d=>{
        const path=document.createElementNS('http://www.w3.org/2000/svg','path');
        path.setAttribute('d',d);return path;
      }));
    }
    if(p.illustrations&&motion()&&target.animate&&p.art!=='none'){
      target.getAnimations?.().forEach(a=>a.cancel());
      target.animate([{opacity:0},{opacity:1}],{duration:260,easing:'ease-out'});
    }
  }
  function controls(){
    const isDark=root.dataset.theme==='dark';
    const auto=p.accent==='auto';
    const label=letter()?(isDark?'星夜蓝':'晴空蓝'):auto?themes[p.art]:captions.accent[p.accent];
    if(get('paletteName').textContent!==label)get('paletteName').textContent=label;
    const caption=get('coverLabel');
    const colorName=(auto||letter()?'':'固定 · ')+label;
    const name=letter()?captions.skin.letter:captions.art[p.art];
    if(caption.firstElementChild?.textContent!==name||caption.lastElementChild?.textContent!==colorName){
      const title=document.createElement('strong'),hint=document.createElement('small');
      title.textContent=name;hint.textContent=colorName;
      caption.replaceChildren(title,hint);
    }
    get('paletteHint').textContent=letter()?'晴空、邮票与旅行地图随页面切换。玻璃风格的配色和插画设置将保留。':
      auto?'强调色跟随主题。外观不会改变机器人或模型。':'已固定强调色。选择「自动」可恢复主题配色。';
    for(const e of panel.querySelectorAll('.look-art,.look-accent,.frost-control,.art-credit,[data-pref=illustrations],[data-pref=solid],[data-pref=sound]'))e.hidden=letter();
    for(const e of panel.querySelectorAll('[data-slide]'))e.hidden=letter();
    get('frost').value=String(p.frost);
    get('frost').disabled=root.dataset.solid==='true';
    if(get('frost').disabled)get('frostLevel').textContent='已降低透明度';
    else get('frostLevel').textContent=p.frost+'%';
    const switchName=isDark?'切换到浅色':'切换到深色';
    const day=get('lookDay');
    if(day.title!==switchName){
      day.setAttribute('aria-label',switchName);day.title=switchName;
      day.innerHTML=glyph(isDark?'light':'dark');
    }
    switcher.setAttribute('aria-label',switchName);switcher.title=switchName;
    switcher.setAttribute('aria-pressed',String(isDark));
    fold.setAttribute('aria-expanded',String(p.wide));
    fold.setAttribute('aria-label',fold.title=p.wide?'收起侧栏':'展开侧栏');
    motionButton.setAttribute('aria-label',motion()?'关闭界面动效':stillOS.matches?'系统已减弱动效':'开启界面动效');
    for(const b of panel.querySelectorAll('[data-look]'))b.setAttribute('aria-pressed',String(p[b.dataset.look]===b.dataset.value));
    for(const b of panel.querySelectorAll('[data-pref]')){
      const k=b.dataset.pref;
      b.setAttribute('aria-checked',String(k==='motion'?motion():k==='solid'?root.dataset.solid==='true':p[k]));
      b.disabled=k==='motion'?stillOS.matches:k==='sound'?!motion():false;
      if(k==='motion')b.querySelector('small').textContent=stillOS.matches?'跟随系统减弱动态效果':
        letter()?'信件展开、页面切换和轻触反馈':'液体换肤、切页和状态反馈';
      if(k==='solid')b.querySelector('small').textContent=p.solid==null&&opaqueOS.matches?'已跟随系统，关闭可单独启用玻璃效果':p.solid===false?'已在此设备上启用玻璃效果':'增强卡片与背景的对比';
      if(k==='sound')b.querySelector('small').textContent=motion()?'使用本机合成音效，不消耗语音额度':'开启动效后可用';
    }
  }
  const setTheme=isDark=>{
    const mode=isDark?'dark':'light';
    const changed=root.dataset.theme!==mode;
    root.dataset.theme=mode;
    const meta=document.querySelector('meta[name="theme-color"]');
    if(meta)meta.content=getComputedStyle(root).backgroundColor;
    if(changed){
      const scene=document.querySelector('.portal-hero .panorama');
      if(scene&&!letter()&&p.illustrations)scene.innerHTML=window.drawStardustCoast('daylight');
    }
    controls();
  };
  let railTimer;
  function apply(){
    window.StardustPour?.cancel();
    const changedCover=root.dataset.illustrations!==String(!letter()&&p.illustrations);
    const changedSkin=root.dataset.skin!==p.skin;
    if(motion()&&!narrow.matches&&root.dataset.rail!==(p.wide?'wide':'compact')){
      clearTimeout(railTimer);
      root.classList.add('rail-changing');
      railTimer=setTimeout(()=>root.classList.remove('rail-changing'),470);
    }
    prefs();art();setTheme(dark());write();
    if(changedCover){
      for(const el of document.querySelectorAll('.hero .panorama')){
        const time=el.closest('.cabin-view')?
          ['morning','evening','night'].find(key=>el.parentElement.classList.contains(key)):'daylight';
        el.innerHTML=!letter()&&p.illustrations?window.drawStardustCoast(time):'';
      }
    }
    if(changedSkin)sync();
  }
  function pour(){
    window.StardustPour?.cancel();
    const next=root.dataset.theme!=='dark';
    p.mode=next?'dark':'light';write();
    const commit=()=>setTheme(next);
    if(letter()){
      commit();
      if(motion())window.StardustLetter.turn(switcher);
      return;
    }
    if(!window.StardustPour||!motion())return commit();
    const version=++switchId;
    try{
      Promise.resolve(window.StardustPour.run({button:switcher,commit,dark:next,sound:p.sound})).catch(()=>{
        if(version===switchId&&next===dark())commit();
      });
    }catch{if(version===switchId&&next===dark())commit();}
  }
  let switchId=0;
  const slide=step=>{
    const keys=Object.keys(captions.art);
    p.art=keys[(keys.indexOf(p.art)+step+keys.length)%keys.length];
    apply();
  };
  let panelOffset=0;
  function peek(on){
    const content=panel.querySelector('.look-scroll');
    if(on)panelOffset=content.scrollTop;
    panel.classList.toggle('peek',on);
    panel.setAttribute('aria-labelledby',on?'coverLabel':'look-title');
    if(!on)content.scrollTop=panelOffset;
    (on?letter()?get('lookDay'):panel.querySelector('[data-slide="1"]'):get('lookPreview')).focus({preventScroll:true});
    if(motion()&&panel.animate){
      panel.getAnimations().forEach(a=>a.cancel());
      panel.animate([{opacity:.4,transform:'translateY(10px) scale(.98)'},{opacity:1,transform:'none'}],
        {duration:225,easing:'cubic-bezier(.2,.82,.2,1)'});
    }
  }
  function open(){
    if(panel.open||document.querySelector('dialog[open]'))return;
    window.StardustPour?.cancel();
    controls();panel.showModal();panel.querySelector('.look-scroll').scrollTop=0;
    if(motion()&&panel.animate)panel.animate(
      [{opacity:0,transform:mobile.matches?'translateY(65px)':'translateY(10px) scale(.976)'},{opacity:1,transform:'none'}],
      {duration:280,easing:'cubic-bezier(.2,.82,.2,1)'});
  }
  switcher.addEventListener('click',pour);
  styleButton.addEventListener('click',open);
  fold.addEventListener('click',()=>{p.wide=!p.wide;apply();});
  panel.addEventListener('keydown',ev=>{
    if(ev.altKey||ev.ctrlKey||ev.metaKey||ev.shiftKey||ev.isComposing)return;
    if(panel.classList.contains('peek')){
      if(!['ArrowLeft','ArrowRight','Escape'].includes(ev.key))return;
      ev.preventDefault();ev.stopPropagation();
      if(ev.key==='Escape')peek(false);
      else if(!letter())slide(ev.key==='ArrowLeft'?-1:1);
      return;
    }
    const b=ev.target.closest('button[data-look]');
    if(!b)return;
    const group=[...b.parentElement.querySelectorAll('button')];
    const i=group.indexOf(b),n=group.length;
    const delta={ArrowLeft:-1,ArrowRight:1,Home:-i,End:n-1-i};
    if(b.dataset.look==='art')Object.assign(delta,{ArrowUp:-4,ArrowDown:4});
    if(!Object.hasOwn(delta,ev.key))return;
    ev.preventDefault();ev.stopPropagation();
    const next=group[(i+delta[ev.key]+n)%n];
    next.focus();next.click();
  });
  panel.addEventListener('click',ev=>{
    const target=ev.target.closest('button');
    if(!target){
      if(ev.target===panel){
        const box=panel.getBoundingClientRect();
        if(ev.clientX<box.left||ev.clientX>box.right||ev.clientY<box.top||ev.clientY>box.bottom)panel.close();
      }
      return;
    }
    if(target.disabled)return;
    if(['designClose','lookDone','lookFinish'].includes(target.id))return panel.close();
    if(target.id==='lookPreview'||target.id==='lookBack')return peek(target.id==='lookPreview');
    if(target.dataset.slide)return slide(target.dataset.slide==='1'?1:-1);
    if(target.id==='lookDay'){p.mode=dark()?'light':'dark';return apply();}
    if(target.id==='lookReset'){
      p={...defaults};if(!motion()&&!stillOS.matches)motionButton.click();
    }else if(target.dataset.look){
      const {look,value}=target.dataset;
      if(!Object.hasOwn(captions,look)||!Object.hasOwn(captions[look],value))return;
      p[look]=value;
    }else if(target.dataset.pref==='motion'){
      motionButton.click();
    }else if(target.dataset.pref==='solid'){
      p.solid=root.dataset.solid!=='true';
    }else if(['sound','wide','illustrations'].includes(target.dataset.pref)){
      const k=target.dataset.pref;p[k]=!p[k];
    }else return;
    apply();
  });
  panel.addEventListener('close',()=>{
    panel.classList.remove('peek');
    panel.setAttribute('aria-labelledby','look-title');
    styleButton.focus({preventScroll:true});
  });
  darkOS.addEventListener('change',()=>{if(p.mode==='system'){window.StardustPour?.cancel();setTheme(dark());}});
  opaqueOS.addEventListener('change',()=>{prefs();controls();});
  stillOS.addEventListener('change',()=>{window.StardustPour?.cancel();queueMicrotask(controls);});
  // Reuse the existing preference switch in each console.
  new MutationObserver(controls).observe(motionButton,{attributes:true,attributeFilter:['aria-checked','disabled']});
  const short={home:'总览',rooms:'会话',memory:'记忆',voice:'表达',cabin:'生活',migration:'迁移',access:root.dataset.desk==='true'?'权限':'说明',
    settings:'设置',notes:'记忆',inbox:'待办',stickers:'表情',usage:'用量',audit:'记录'};
  function labelLinks(){
    for(const b of get('links').querySelectorAll('button[data-page]')){
      const label=b.querySelector('span')?.textContent||b.textContent;
      if(!b.hasAttribute('aria-label'))b.setAttribute('aria-label',label);
      b.title=label;
      b.dataset.short=short[b.dataset.page]||label.slice(0,2);
    }
    const find=get('finder');
    if(find&&!find.querySelector('kbd')){
      find.insertAdjacentHTML('beforeend','<span></span><kbd>Ctrl K</kbd>');
      find.querySelector('span').textContent=find.getAttribute('aria-label')||'搜索页面';
    }
  }
  function highlight(container){
    const el=container.querySelector('[aria-current="page"]')||container.querySelector('.active');
    let lens=container.querySelector('.nav-lens');
    if(!el||!el.offsetWidth){
      if(lens)lens.hidden=true;
      return;
    }
    if(!lens){
      lens=document.createElement('span');lens.className='nav-lens';lens.setAttribute('aria-hidden','true');
      container.prepend(lens);
    }
    // The indicator tracks the current control even when the rail changes width.
    const before=lens.hidden||!lens.style.width;
    const {offsetLeft:x,offsetTop:y,offsetWidth:w,offsetHeight:h}=el;
    if(before)lens.style.transition='none';
    lens.hidden=false;lens.style.width=w+'px';lens.style.height=h+'px';
    lens.style.transform='translate3d('+x+'px,'+y+'px,0)';
    if(before)requestAnimationFrame(()=>lens.style.removeProperty('transition'));
  }
  let frame=0;
  const sync=()=>{
    if(frame)return;
    frame=requestAnimationFrame(()=>{
      frame=0;labelLinks();art();window.StardustLetter.decorate();
      highlight(get('links'));highlight(get('bottom'));
    });
  };
  const navWatcher=new MutationObserver(sync);
  for(const nav of [get('links'),get('bottom')]){
    navWatcher.observe(nav,{subtree:true,childList:true,attributes:true,attributeFilter:['aria-current','class']});
    if(window.ResizeObserver)new ResizeObserver(sync).observe(nav);
  }
  new MutationObserver(sync).observe(get('page'),{childList:true});
  narrow.addEventListener('change',sync);
  mobile.addEventListener('change',sync);
  window.addEventListener('resize',sync,{passive:true});
  // Optical highlight tracks a fine pointer on glass controls only.
  let queued=0,point;
  const fine=media('(hover:hover) and (pointer:fine)');
  document.addEventListener('pointermove',event=>{
    if(!motion()||!fine.matches||event.pointerType==='touch'||root.dataset.solid==='true')return;
    const button=event.target.closest?.('button.stat,.hero .primary,.theme-toggle');
    if(!button)return;
    point={button,x:event.clientX,y:event.clientY};
    if(!queued)queued=requestAnimationFrame(()=>{
      queued=0;
      if(!point.button.isConnected)return;
      const r=point.button.getBoundingClientRect();
      point.button.style.setProperty('--shine-x',Math.round(point.x-r.left)+'px');
      point.button.style.setProperty('--shine-y',Math.round(point.y-r.top)+'px');
    });
  },{passive:true});
  const watchTop=()=>root.classList.toggle('scrolled',scrollY>8);
  document.addEventListener('scroll',watchTop,{passive:true});
  window.addEventListener('pageshow',()=>{watchTop();sync();});
  setTheme(dark());sync();
})();
