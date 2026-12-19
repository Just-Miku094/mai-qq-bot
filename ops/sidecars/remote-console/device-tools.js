'use strict';
(()=>{
  const button=document.getElementById('device-exit');
  if(!button)return;
  const dialog=document.createElement('dialog');
  dialog.setAttribute('aria-labelledby','remote-title');
  dialog.style.cssText='width:min(22rem,90vw);padding:22px;border:1px solid var(--border,#8884);border-radius:18px;background:var(--panel,Canvas);color:var(--text,CanvasText);box-shadow:0 12px 42px #0002';
  dialog.innerHTML='<h3 id="remote-title" style="margin:0">登录设备</h3><p id="remote-note" role="status" style="margin:12px 0 18px;line-height:1.6;font-size:14px"></p><div style="display:grid;gap:10px"><button class="btn" data-signout="/logout">退出这台设备</button><button class="btn" data-signout="/logout-all">退出所有设备</button><button class="btn btn-small" autofocus data-back>取消</button></div>';
  document.body.append(dialog);
  const css=document.createElement('style');
  css.textContent="html[data-side-rail='1'] #sidebar:not([data-side-open]) #device-exit{opacity:0} html[data-side-rail='1'] #sidebar:not([data-side-open]) #device-exit:focus-visible{opacity:1} #device-exit-mobile{min-height:40px;margin-inline-end:2px}";
  document.head.append(css);
  const note=dialog.querySelector('#remote-note');
  const actions=[...dialog.querySelectorAll('button')];
  const session=()=>fetch('/session',{method:'HEAD',mode:'same-origin',redirect:'error',cache:'no-store'});
  let leaving=false;
  function check(){
    if(!leaving)session().then(r=>{if(r.status===401)location.replace('/');}).catch(()=>{});
  }
  async function openDevices(){
    note.textContent='退出不会暂停机器人。';dialog.showModal();
    try{
      const r=await session();if(r.status===401)return location.replace('/');
      const date=Number(r.headers.get('x-stardust-until'));
      if(date>Date.now())note.textContent='本次登录最晚到 '+new Date(date).toLocaleDateString('zh-CN')+'。退出不会暂停机器人。';
    }catch{}
  }
  button.addEventListener('click',openDevices);
  function mobileExit(){
    const close=document.querySelector('#ac6-nav-sheet [data-ac6-close-sheet]');
    if(!close||document.getElementById('device-exit-mobile'))return;
    const opt=button.cloneNode(true);
    opt.id='device-exit-mobile';opt.textContent='退出';opt.setAttribute('aria-label','退出登录');
    close.before(opt);opt.addEventListener('click',openDevices);
  }
  mobileExit();
  new MutationObserver(mobileExit).observe(document.body,{childList:true,subtree:true});
  dialog.querySelector('[data-back]').addEventListener('click',()=>dialog.close());
  for(const opt of dialog.querySelectorAll('[data-signout]'))opt.addEventListener('click',async()=>{
    const path=opt.dataset.signout;
    if(path==='/logout-all'&&!window.confirm('手机和电脑都将需要重新输入访问口令。继续退出所有设备吗？'))return;
    leaving=true;actions.forEach(a=>a.disabled=true);
    try{
      const r=await fetch(path,{method:'POST',mode:'same-origin',redirect:'error',cache:'no-store',
        headers:{'x-stardust-intent':'console'},referrerPolicy:'origin'});
      if(r.ok||r.status===401)return location.replace('/');
    }catch{}
    leaving=false;actions.forEach(a=>a.disabled=false);note.textContent='连接中断，无法确认是否退出，请重试。';
  });
  addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)check();});
  new MutationObserver(()=>{if(document.getElementById('console-login')?.open)check();})
    .observe(document.body,{attributes:true,attributeFilter:['open'],subtree:true});
  // Remote access uses a device session. Server-side token rotation remains local.
  const disable=()=>{
    const node=document.getElementById('change-console-token-btn');
    if(!node||node.disabled&&node.dataset.localOnly)return;
    node.disabled=true;node.dataset.localOnly='1';
    document.querySelectorAll('[id^="cfg-console-token-"]').forEach(item=>item.disabled=true);
    const hint=document.getElementById('console-token-result');
    if(hint)hint.textContent='此处为主机内部令牌。远程访问请使用侧栏的「退出」管理设备。';
  };
  disable();
  new MutationObserver(disable).observe(document.body,{childList:true,subtree:true});
})();
