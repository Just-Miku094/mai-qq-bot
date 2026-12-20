'use strict';
(()=>{
  const root=document.documentElement;
  const $=q=>document.querySelector(q);
  const preferred=matchMedia('(prefers-color-scheme: dark)').matches;
  const reduceMotion=matchMedia('(prefers-reduced-motion: reduce)');
  let art='gemini',accent='lagoon',dark=preferred;
  try{
    if(location.hash)history.replaceState(null,'',location.pathname);
    const saved=JSON.parse(localStorage.getItem('stardust-appearance-v1')||'null');
    if(['gemini','kimi','claude','qwen','glm','grok','minimax','none'].includes(saved?.art))art=saved.art;
    if(['light','dark'].includes(saved?.mode))dark=saved.mode==='dark';
    const qqaMode=localStorage.getItem('qqa-mode');
    if(qqaMode==='light'||qqaMode==='dark')dark=qqaMode==='dark';
    const qqaPreset=localStorage.getItem('qqa-accent-preset');
    if(['lagoon','sky','sunset','indigo','emerald','rose'].includes(qqaPreset))accent=qqaPreset;
    if(saved?.solid===true)root.classList.add('solid');
    if(Number.isInteger(saved?.frost)&&saved.frost>=0&&saved.frost<=100){
      const strength=saved.frost/100;
      root.style.setProperty('--fill',(18+62*Math.pow(strength,1.37)).toFixed(2)+'%');
      root.style.setProperty('--blur',(6+26*Math.pow(strength,1.45)).toFixed(2)+'px');
    }
    if(localStorage.getItem('stardust-motion')==='off')root.classList.add('still');
  }catch{}

  const daynightBtn=$('#daynight');
  function applyTheme(isDark,persist){
    dark=Boolean(isDark);
    root.dataset.theme=dark?'dark':'light';
    root.dataset.art=art;
    root.dataset.accent=accent;
    $('meta[name=theme-color]').content=dark?'#071219':'#ebf7f6';
    if(daynightBtn)daynightBtn.setAttribute('aria-label',dark?'切换白天模式':'切换黑夜模式');
    if(persist){
      try{
        localStorage.setItem('qqa-mode',dark?'dark':'light');
        const prev=JSON.parse(localStorage.getItem('stardust-appearance-v1')||'{}');
        localStorage.setItem('stardust-appearance-v1',JSON.stringify({...prev,mode:dark?'dark':'light'}));
      }catch{}
    }
  }
  applyTheme(dark,false);

  function buildPourPath(p,ox,oy,W,H){
    const pad=24;
    const c=Math.max(0,Math.min(1,p));
    const streamT=Math.min(1,c/0.34);
    const fallY=oy+(H+pad-oy)*(1-Math.pow(1-streamT,2.2));
    const taper=c<0.02?c/0.02:(c>0.72?Math.max(0,1-(c-0.72)/0.20):1);
    const topR=Math.max(0.1,(11+9*Math.sin(Math.min(1,c*3.2)*Math.PI*0.5))*taper);
    const midR=Math.max(0.1,topR*0.58);
    const botR=Math.max(0.1,(12+42*Math.pow(streamT,1.45))*taper);
    const midY=oy+(fallY-oy)*0.48;
    const stream=
      `M ${(ox-topR).toFixed(1)} ${(oy-topR*0.35).toFixed(1)} `+
      `L ${(ox+topR).toFixed(1)} ${(oy-topR*0.35).toFixed(1)} `+
      `Q ${(ox+midR).toFixed(1)} ${midY.toFixed(1)} ${(ox+botR).toFixed(1)} ${fallY.toFixed(1)} `+
      `L ${(ox-botR).toFixed(1)} ${fallY.toFixed(1)} `+
      `Q ${(ox-midR).toFixed(1)} ${midY.toFixed(1)} ${(ox-topR).toFixed(1)} ${(oy-topR*0.35).toFixed(1)} Z`;

    const poolT=c<=0.24?0:Math.min(1,(c-0.24)/0.76);
    const ease=1-Math.pow(1-poolT,2.25);
    const baseY=H+pad-(H+pad*2.5)*ease;
    const amp=poolT<=0?0:(1-poolT*0.95)*Math.min(34,H*0.044)*Math.sin(Math.min(1,poolT*2.2)*Math.PI*0.5);
    const segs=22;
    let pool=`M ${-pad} ${(H+pad).toFixed(1)} L ${-pad} `;
    for(let i=0;i<=segs;i++){
      const u=i/segs;
      const x=-pad+(W+pad*2)*u;
      const dist=Math.abs(x-ox)/Math.max(1,W);
      const crest=Math.sin(u*Math.PI*3.2-c*10)*amp*0.62+Math.cos(dist*8-c*14)*amp*0.38;
      const y=baseY+crest;
      pool+=(i===0?`${y.toFixed(1)}`:` L ${x.toFixed(1)} ${y.toFixed(1)}`);
    }
    pool+=` L ${(W+pad).toFixed(1)} ${(H+pad).toFixed(1)} Z`;
    return `${stream} ${pool}`;
  }

  let pouring=false;
  function toggleDayNight(ev){
    if(pouring)return;
    const nextDark=!dark;
    const noAnim=reduceMotion.matches||root.classList.contains('still')||typeof document.startViewTransition!=='function';
    if(noAnim){applyTheme(nextDark,true);return;}
    const rect=daynightBtn?.getBoundingClientRect();
    const ox=rect?rect.left+rect.width/2:(ev?.clientX??innerWidth-48);
    const oy=rect?rect.top+rect.height/2:(ev?.clientY??48);
    const W=innerWidth||1280,H=innerHeight||800;
    pouring=true;
    let canvas=null;
    try{
      const vt=document.startViewTransition(()=>applyTheme(nextDark,true));
      vt.ready.then(()=>{
        const dur=780;
        const frames=[];
        for(let i=0;i<=48;i++){
          const p=i/48;
          frames.push({clipPath:`path("${buildPourPath(p,ox,oy,W,H)}")`,offset:p});
        }
        try{
          root.animate(frames,{duration:dur,easing:'linear',pseudoElement:'::view-transition-new(root)',fill:'forwards'});
        }catch{}
        const start=performance.now();
        canvas=document.createElement('canvas');
        canvas.className='vt-pour-canvas';
        const dpr=Math.min(devicePixelRatio||1,2);
        canvas.width=Math.round(W*dpr);canvas.height=Math.round(H*dpr);
        const cctx=canvas.getContext('2d');
        if(cctx)cctx.setTransform(dpr,0,0,dpr,0,0);
        document.body.appendChild(canvas);
        const drops=Array.from({length:12},(_,i)=>({
          vx:(i-5.5)*28+(i%2?16:-14),vy:-(140+(i%5)*42),r:2.2+(i%3)*1.3,t0:0.25+(i%4)*0.025
        }));
        const step=(now)=>{
          const p=Math.min(1,(now-start)/dur);
          if(cctx){
            cctx.clearRect(0,0,W,H);
            if(p>0.24&&p<0.92){
              const a=Math.sin(Math.min(1,(p-0.24)/0.68)*Math.PI)*0.65;
              cctx.fillStyle=nextDark?`rgba(124,227,214,${a.toFixed(3)})`:`rgba(255,255,255,${a.toFixed(3)})`;
              for(const d of drops){
                const lt=Math.max(0,(p-d.t0)/0.55);
                if(lt<=0||lt>=1)continue;
                const x=ox+d.vx*lt;
                const y=H-18+d.vy*lt+420*lt*lt;
                cctx.beginPath();cctx.arc(x,y,d.r*(1-lt*0.5),0,Math.PI*2);cctx.fill();
              }
            }
          }
          if(p<1)requestAnimationFrame(step);
          else{canvas?.remove();canvas=null;}
        };
        requestAnimationFrame(step);
      }).catch(()=>{});
      vt.finished.finally(()=>{canvas?.remove();canvas=null;pouring=false;});
    }catch{
      canvas?.remove();pouring=false;applyTheme(nextDark,true);
    }
  }
  daynightBtn?.addEventListener('click',toggleDayNight);

  const field=$('#code'),show=$('#reveal'),button=$('#enter'),hint=$('#feedback');
  try{
    if(sessionStorage.getItem('stardust-exit-incomplete')==='1'){
      sessionStorage.removeItem('stardust-exit-incomplete');
      hint.classList.add('warn');
      hint.textContent='本次登录已失效。请重新登录后再退出所有设备。';
    }
  }catch{}
  button.disabled=false;
  // External links and QR scanners can omit the referrer and withhold the
  // Strict cookie on the first navigation. Check again from this origin.
  if(root.dataset.resume==='true'||document.referrer||performance.getEntriesByType('navigation')[0]?.redirectCount){
    fetch('/session',{method:'HEAD',mode:'same-origin',credentials:'same-origin',
      redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)})
      .then(r=>{if(r.status===204&&!button.disabled)location.replace('/');}).catch(()=>{});
  }
  function reveal(on){
    field.type=on?'text':'password';
    show.setAttribute('aria-pressed',on);
    show.setAttribute('aria-label',on?'隐藏口令':'显示口令');
  }
  show.addEventListener('click',()=>{reveal(field.type==='password');field.focus({preventScroll:true});});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)reveal(false);});
  addEventListener('pagehide',()=>{reveal(false);field.value='';});
  addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
  field.addEventListener('input',()=>field.removeAttribute('aria-invalid'));
  $('form').addEventListener('submit',async event=>{
    event.preventDefault();
    if(button.disabled)return;
    reveal(false);
    button.disabled=true;
    button.setAttribute('aria-busy','true');
    $('#enter span').textContent='正在验证';
    hint.classList.remove('warn');
    hint.textContent='正在连接主机…';
    const control=new AbortController();
    const timer=setTimeout(()=>control.abort(),12_000);
    let accepted=false;
    try{
      // A document-wide no-referrer policy can serialize a same-site POST
      // Origin as null. Send the origin alone on this same-origin fetch.
      const res=await fetch('/session',{method:'POST',credentials:'same-origin',mode:'same-origin',referrerPolicy:'origin',
        redirect:'error',cache:'no-store',signal:control.signal,
        headers:{'Content-Type':'application/json','X-Stardust-Intent':'console'},
        body:JSON.stringify({code:field.value.trim(),stay:$('#stay').checked})});
      if(res.status===204){
        field.value='';
        const check=await fetch('/session',{method:'HEAD',credentials:'same-origin',mode:'same-origin',
          redirect:'error',cache:'no-store',signal:control.signal});
        if(check.status!==204){hint.textContent='请允许此站点使用 Cookie 后再登录。';return;}
        accepted=true;
        hint.textContent='验证成功，正在打开控制台。';
        document.body.classList.add('welcome');
        location.replace('/');
        return;
      }
      if(res.status===429){
        const secs=Math.max(1,Number(res.headers.get('Retry-After'))||60);
        hint.textContent='尝试次数较多，请在 '+secs+' 秒后重试。';
      }else if(res.status===401||res.status===400){
        hint.textContent='口令不匹配，请核对访问卡，重新输入。';
        field.setAttribute('aria-invalid','true');
        field.focus();field.select();
      }else hint.textContent='暂时无法登录，请重新打开访问卡上的网址。';
    }catch{hint.textContent='主机没有响应，请检查网络后重试。';}
    finally{
      clearTimeout(timer);
      if(!accepted){
        button.disabled=false;
        button.removeAttribute('aria-busy');
        $('#enter span').textContent='进入控制台';
        hint.classList.add('warn');
      }
    }
  });
})();
