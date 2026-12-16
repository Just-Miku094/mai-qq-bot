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
  const defaults={mode:'system',accent:'breeze',art:'gemini',sound:false,solid:null,wide:false};
  const captions={
    mode:{light:'浅色',system:'跟随系统',dark:'深色'},
    accent:{breeze:'海蓝',iris:'鸢尾',tide:'松石',rose:'蔷薇'},
    art:{gemini:'Gemini',kimi:'Kimi',claude:'Claude',none:'纯风景'}
  };
  const icons={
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
  function read(){
    try{
      const saved=JSON.parse(localStorage.getItem(tag));
      for(const [k,value] of Object.entries(defaults)){
        const v=saved?.[k];
        if(typeof value==='string'?typeof v==='string'&&Object.hasOwn(captions[k],v):typeof v==='boolean')p[k]=v;
      }
    }catch{}
  }
  const write=()=>{try{localStorage.setItem(tag,JSON.stringify(p));}catch{}};
  const dark=()=>p.mode==='dark'||p.mode==='system'&&darkOS.matches;
  const motion=()=>!stillOS.matches&&!root.classList.contains('still');
  const prefs=()=>{
    root.dataset.accent=p.accent;
    root.dataset.art=p.art;
    root.dataset.solid=String(p.solid??opaqueOS.matches);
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
  const styleButton=createButton('design','icon-btn design-btn','外观与交互',glyph('brushes'));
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
      '" title="'+name+'">'+(key==='art'?'<span class="thumb" aria-hidden="true"></span>':key==='mode'?glyph(value,16):'<span class="dot-swatch" aria-hidden="true">'+glyph('tick',14)+'</span>')+
      '<span>'+name+'</span></button>').join('')+'</div></fieldset>';
  const option=(key,icon,title,desc)=>'<button type="button" class="look-line" role="switch" data-pref="'+key+'">'+
    glyph(icon,18)+'<span>'+title+'<small>'+desc+'</small></span><span class="switch" aria-hidden="true"></span></button>';
  panel.innerHTML='<header><h2 id="look-title">外观与交互</h2><button type="button" class="icon-btn" id="designClose" aria-label="关闭外观设置">'+glyph('close')+'</button></header>'+
    '<div class="look-scroll">'+section('mode','界面主题')+section('accent','强调色')+section('art','封面插画')+
    '<p class="look-explain">插画只用于装饰，不会更换机器人角色或模型。</p>'+
    '<div class="look-options">'+option('motion','motion','界面动效','液体换肤、切页和状态反馈')+
      option('sound','music','换肤水声','使用本机合成音效，不消耗语音额度')+
      option('solid','glass','降低透明度','增强卡片与背景的对比')+
      option('wide','wide','展开侧栏','宽屏显示完整页面名称')+'</div>'+
    '<details class="art-credit"><summary>插画署名与许可</summary>'+
      '<p>海岸由本项目绘制。Gemini、Kimi、Claude 娘原作为 ZipZipPipe（胖次狐），设定图由 lmy414 补全，选用已裁切、去背及压缩版本。</p>'+
      '<p>github.com/lmy414/ai-chan-sheets<br>补全和相应裁切版本按 CC BY-NC-SA 4.0 提供，保留署名，限非商业用途，衍生素材相同方式共享。原角色权利归原作者。</p>'+
      '<p>creativecommons.org/licenses/by-nc-sa/4.0/</p></details></div>'+
    '<footer><button type="button" id="lookReset">'+glyph('reset',15)+'恢复默认</button><button type="button" class="primary" id="lookDone">完成</button></footer>';
  document.body.append(panel);
  function art(){
    const target=document.querySelector('.portal-hero .cover-art');
    if(!target||target.dataset.decoration===p.art)return;
    target.dataset.decoration=p.art;
    if(motion()&&target.animate&&p.art!=='none'){
      target.animate([{opacity:0,translate:'0 7px'},{opacity:1,translate:'0 0'}],{duration:360,easing:'cubic-bezier(.2,.8,.2,1)'});
    }
  }
  function controls(){
    const isDark=root.dataset.theme==='dark';
    const switchName=isDark?'切换到浅色':'切换到深色';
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
      if(k==='motion')b.querySelector('small').textContent=stillOS.matches?'跟随系统减弱动态效果':'液体换肤、切页和状态反馈';
      if(k==='solid')b.querySelector('small').textContent=p.solid==null&&opaqueOS.matches?'已跟随系统，关闭可单独启用玻璃效果':p.solid===false?'已在此设备上启用玻璃效果':'增强卡片与背景的对比';
      if(k==='sound')b.querySelector('small').textContent=motion()?'使用本机合成音效，不消耗语音额度':'开启动效后可用';
    }
  }
  const setTheme=isDark=>{
    const mode=isDark?'dark':'light';
    const changed=root.dataset.theme!==mode;
    root.dataset.theme=mode;
    const meta=document.querySelector('meta[name="theme-color"]');
    if(meta)meta.content=isDark?'#101629':'#e8f0fc';
    if(changed){
      const scene=document.querySelector('.portal-hero .panorama');
      if(scene)scene.innerHTML=window.drawStardustCoast('daylight');
    }
    controls();
  };
  function apply(){
    window.StardustPour?.cancel();
    prefs();art();setTheme(dark());write();
  }
  function pour(){
    window.StardustPour?.cancel();
    const next=root.dataset.theme!=='dark';
    p.mode=next?'dark':'light';write();
    const commit=()=>setTheme(next);
    if(!window.StardustPour||!motion())return commit();
    const version=++switchId;
    try{
      Promise.resolve(window.StardustPour.run({button:switcher,commit,dark:next,sound:p.sound})).catch(()=>{
        if(version===switchId&&next===dark())commit();
      });
    }catch{if(version===switchId&&next===dark())commit();}
  }
  let switchId=0;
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
    if(['designClose','lookDone'].includes(target.id))return panel.close();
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
    }else if(['sound','wide'].includes(target.dataset.pref)){
      const k=target.dataset.pref;p[k]=!p[k];
    }else return;
    apply();
  });
  panel.addEventListener('close',()=>{styleButton.focus({preventScroll:true});});
  darkOS.addEventListener('change',()=>{if(p.mode==='system'){window.StardustPour?.cancel();setTheme(dark());}});
  opaqueOS.addEventListener('change',()=>{prefs();controls();});
  stillOS.addEventListener('change',()=>{window.StardustPour?.cancel();queueMicrotask(controls);});
  // Reuse the existing preference switch in each console.
  new MutationObserver(controls).observe(motionButton,{attributes:true,attributeFilter:['aria-checked','disabled']});
  const short={home:'总览',rooms:'会话',memory:'记忆',voice:'表达',cabin:'生活',migration:'迁移',access:'说明',
    settings:'设置',notes:'记忆',inbox:'待办',stickers:'表情',usage:'用量',audit:'记录'};
  function labelLinks(){
    for(const b of get('links').querySelectorAll('button[data-page]')){
      const label=b.querySelector('span')?.textContent||b.textContent;
      if(!b.hasAttribute('aria-label'))b.setAttribute('aria-label',label);
      b.title=label;
      b.dataset.short=short[b.dataset.page]||label.slice(0,2);
    }
    const find=get('finder');
    if(find&&!find.querySelector('kbd'))find.insertAdjacentHTML('beforeend','<span>搜索页面</span><kbd>Ctrl K</kbd>');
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
    // A single glass pill slides across the actual hit targets.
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
      frame=0;labelLinks();art();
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
