'use strict';
(()=>{
  const root=document.documentElement;
  const $=q=>document.querySelector(q);
  const preferred=matchMedia('(prefers-color-scheme: dark)').matches;
  let art='gemini',dark=preferred;
  try{
    if(location.hash)history.replaceState(null,'',location.pathname);
    const saved=JSON.parse(localStorage.getItem('stardust-appearance-v1'));
    if(['gemini','kimi','claude','qwen','glm','grok','minimax','none'].includes(saved?.art))art=saved.art;
    if(['light','dark'].includes(saved?.mode))dark=saved.mode==='dark';
    if(saved?.solid===true)root.classList.add('solid');
    if(Number.isInteger(saved?.frost)&&saved.frost>=0&&saved.frost<=100){
      const strength=saved.frost/100;
      root.style.setProperty('--fill',(18+62*strength**1.37).toFixed(2)+'%');
      root.style.setProperty('--blur',(2.5+29.5*strength**1.66).toFixed(2)+'px');
    }
    if(localStorage.getItem('stardust-motion')==='off')root.classList.add('still');
  }catch{}
  root.dataset.theme=dark?'dark':'light';
  root.dataset.art=art;
  $('meta[name=theme-color]').content=dark?'#151931':'#e9e5ff';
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
