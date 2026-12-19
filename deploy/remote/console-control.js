'use strict';
(()=>{
  const live=page=>['rooms','memory','voice','control','profile','events','stickers'].includes(page);
  const labels={ready:'QQ 在线',degraded:'QQ 状态待确认',unstable:'QQ 在线，健康待确认',offline:'QQ 已离线',checking:'正在核对账号',
    connecting:'正在连接',blocked:'连接受阻',retry:'重新连接中',closed:'连接已断开',confirming:'正在确认连接',idle:'等待连接',listening:'等待事件'};
  const linkTitle=link=>link?.hold?'QQ 服务受限':Object.hasOwn(labels,link?.code)?labels[link.code]:'等待确认 QQ 连接';
  const operations={'profile.save':'保存角色设定','profile.restore':'恢复角色设定','pause':'调整全局回复','settings':'保存表达设置','text.send':'手动发信',
    'note.edit':'修改记忆','note.archive':'归档记忆','note.restore':'恢复记忆','sticker.hide':'停用表情','sticker.show':'启用表情',
    'room.seen':'标记已读','room.mode':'调整会话回复','room.settings':'调整本会话表达','life.pause':'调整生活模拟','receipt':'核对投递'};
  const reasons={received:'已接收',ignored:'未回复',sent:'已发出',held:'待核对',stopped:'已停止',dispatching:'正在发送',planning:'正在拟稿',
    saved:'已记录',joined:'合并处理',failed:'未送达',listen:'旁听',sample:'随机参与',private:'私聊',addressed:'被点名或引用',
    'follow-up':'连续对话','mention-only':'仅在点名时参与','poke-off':'未开启戳一戳','empty-draft':'模型返回空稿',silence:'没有可发内容',
    'text-filtered':'文字未通过检查','unseen-photo':'缺少图片依据','repeated-detail':'细节重复','repeated-reply':'回复重复',
    'invalid-draft':'拟稿格式不符','missing-translation':'缺少译文','sticker-unavailable':'表情不可用',stale:'消息已过时',recalled:'已撤回',
    'unverified-photo':'图片未核实',disconnected:'连接已断开',paused:'回复暂停或连接待确认',limited:'触发限流',denied:'服务拒绝',
    verification:'需核验账号',timeout:'响应超时',withdrawn:'消息或权限已变更',interrupted:'服务切换',uncertain:'未获得可靠回执',
    reviewed:'人工核对',history:'只存历史',manual:'手动发信',backlog:'排队过多',context:'上下文不适用',unavailable:'暂时不可用',
    ambiguous:'未收到有效回执',internal:'内部处理失败',invalid:'请求不符合要求',text:'文字',audio:'语音',sticker:'表情',ok:'已保存'};
  const stopped={global:'全局暂停',room:'本会话暂停',changed:'处理时设置已变更',closing:'服务正在关闭',
    connection:'原连接已失效',source:'消息或访问权限已变更',quiet:'连接待确认或处于静默时段',
    onebot:'QQ 接口暂停',gemini:'模型服务暂停',recovery:'连接恢复检查未通过',expired:'超过连接恢复时限'};
  const intents={request:'识别到语音请求',playful:'识别到撒娇等互动',translation:'识别到翻译请求',avoid:'本轮不宜语音'};
  const voice={off:'全局语音已关闭','room-text':'本会话已关闭语音',unavailable:'语音接口未启用',paused:'语音服务暂停',
    hourly:'已达每小时语音上限',serial:'其他合成正在进行或间隔不足',cooldown:'本会话语音冷却中',
    translation:'用文字解释语音',avoid:'本轮按文字处理',preference:'发言人偏好文字','no-line':'本轮没有日语稿',
    filtered:'日语稿未通过检查',recent:'近期已使用语音',balance:'本轮优先文字',reservation:'未取得语音预留',
    failed:'语音合成失败，回退文字',synthesized:'日语语音已合成'};
  const visual={image:'已读取图片',reaction:'已读取表情图片',gif:'已提取动图画面',album:'已按顺序读取多份附件',
    video:'已提取视频画面，不含声音',partial:'仅部分附件可见',shape:'消息组合或附件类型暂不支持',
    expired:'附件已超时或撤回',proof:'未通过原消息复核',address:'附件来源未通过检查',download:'未能下载附件',
    size:'附件超过大小限制',format:'无法确认文件格式',mismatch:'文件与原消息不匹配',decode:'无法提取画面'};
  function explainTrace(d){
    const t=d.trace||{};
    const reference={paired:'同一人连发的图文',recent:'接续本人刚发的附件',quote:'引用本人刚发的附件'};
    return [['触发方式',reasons,t.trigger],['附件来源',reference,t.reference],['附件识别',visual,t.visual],['停止原因',stopped,t.stopped],['表达判断',intents,t.intent],['语音处理',voice,t.voice]]
      .filter(([,map,k])=>Object.hasOwn(map,k)).map(([title,map,k])=>[title,map[k]]);
  }
  function permissions({sessionSummary,manager,icon}){
    return '<section class="section panel"><div class="heading"><h2>此设备</h2><span class="tag teal">'+
      (manager?'已开启远程管理':'仅看统计')+'</span></div><p class="caption" data-session-summary>'+sessionSummary+'</p>'+
      '<div class="session-actions"><button class="secondary" data-refresh-options>'+icon('refresh',16)+'更新统计快照</button>'+
      '<button type="button" data-exit class="secondary">'+icon('logout',16)+'退出登录</button></div></section>'+
      '<div id="deskAccess"></div><section class="panel section"><div class="heading"><h2>管理权限</h2></div>'+
      '<ul class="bounds"><li><h3>每台设备单独确认</h3><p>管理权限跟随本次登录，到期或退出后失效。遗失手机时，请在另一台设备的退出窗口勾选「退出所有设备」。</p></li>'+
      '<li><h3>会话与统计</h3><p>会话管理直接读取当前允许查看的消息。总览趋势来自最近更新的统计快照，可能和会话列表不同。撤回、屏蔽和排除的记录不会重新显示。</p></li>'+
      '<li><h3>暂停与发信</h3><p>暂停期间保留来信，恢复后只处理新消息。手动发信会展示收件人和完整文字，确认后才提交。没有明确回执的消息需要人工核对。</p></li></ul></section>';
  }
  const errorText={400:'数据格式或范围有误，请核对输入。',403:'当前设备尚未解锁管理。',404:'这条记录已不可用。',409:'其他操作已经更新了数据。请刷新当前页后再核对。',410:'本次确认已过期，请重新核对。',423:'正在处理其他请求，请稍后再试。',429:'操作较频繁，请稍后再试。',502:'投递结果不确定，请先核对聊天记录。',503:'接收端暂时无法处理，请查看运行状态。'};
  function managementApi({signal,current,manager,leave}){
    return async function api(op,params={}){
      if(!current()||!manager)throw Error('当前页面已关闭。');
      const ctl=new AbortController();
      const abort=()=>ctl.abort();
      signal.addEventListener('abort',abort,{once:true});
      const timeout=setTimeout(abort,op==='text.send'||op==='roster'?31000:22000);
      try{
        const response=await fetch('/api/manage',{method:'POST',mode:'same-origin',referrerPolicy:'origin',cache:'no-store',redirect:'error',credentials:'same-origin',
          headers:{'Content-Type':'application/json','X-Stardust-Intent':'console'},body:JSON.stringify({op,params}),signal:ctl.signal});
        if(response.status===401||response.status===403){leave();throw Error('登录需要重新确认。');}
        if(!response.ok)throw Object.assign(Error(errorText[response.status]||'请求未完成，请核对最新记录。'),{status:response.status});
        const data=await response.json();
        if(!current())throw Error('当前页面已关闭。');
        return data;
      }catch(e){
        if(e.name==='AbortError'||e instanceof TypeError||e instanceof SyntaxError)
          throw Error(op==='messages.search'?'搜索暂时中断，请稍后重试。':'未收到主机确认。请先刷新核对，请勿重复提交。');
        throw e;
      }finally{clearTimeout(timeout);signal.removeEventListener('abort',abort);}
    };
  }
  function mount(root,page,h){
    const {text,toast,when,fmt,icon,openPage,manager,leave,params,verify,onState,readSnapshot}=h;
    const one=s=>root.querySelector(s);
    const lifetime=new AbortController(),signal=lifetime.signal;
    const current=()=>root.isConnected&&!signal.aborted;
    let dispose,box,timer,revision,model,busy=false;
    const finish=()=>{
      lifetime.abort();clearTimeout(timer);
      if(box?.open)box.close();
      box?.remove();dispose?.();root.replaceChildren();
    };
    finish.dirty=()=>dispose?.dirty?.()||Array.from(root.querySelectorAll('.dc-editor input,.dc-editor textarea,.cl-editor textarea'))
      .some(el=>el.type==='checkbox'?el.checked!==el.defaultChecked:el.value!==el.defaultValue);
    listenForExit();
    function listenForExit(){
      window.addEventListener('beforeunload',e=>{
        if(!finish.dirty())return;
        e.preventDefault();e.returnValue=true;
      },{signal});
    }
    const listen=(object,event,callback)=>object.addEventListener(event,callback,{signal});
    const go=(target,name,shape='secondary',symbol='arrow')=>'<button type="button" class="'+shape+'" data-d-go="'+target+'">'+icon(symbol,16)+text(name)+'</button>';
    const btn=(id,name,shape='primary',symbol='')=>'<button type="button" data-d-do="'+id+'" class="'+shape+'">'+(symbol?icon(symbol,17):'')+text(name)+'</button>';
    const pane=(name,content,tools='',css='')=>'<section class="panel section dc-pane '+css+'"><div class="heading"><h2>'+text(name)+'</h2>'+tools+'</div>'+content+'</section>';
    const note=s=>'<p class="caption dc-note">'+text(s)+'</p>';
    const badge=(s,ok=true)=>'<span class="tag '+(ok?'teal':'gold')+'">'+text(s)+'</span>';
    const item=(key,v)=>'<div class="dc-line"><span>'+text(key)+'</span><strong>'+text(v)+'</strong></div>';
    const time=t=>when(t,'Asia/Shanghai',true).slice(5);
    const api=managementApi({signal,current,manager,leave});
    function confirm({title,detail,action,danger}){
      if(!current()||box?.open)return Promise.resolve(false);
      return new Promise(resolve=>{
        const dialog=document.createElement('dialog');
        box=dialog;
        dialog.className='desk-confirm';
        dialog.setAttribute('aria-label',title);
        dialog.innerHTML='<span class="dc-symbol '+(danger?'dc-warn':'')+'">'+icon(danger?'shield':'check',23)+'</span><h2>'+text(title)+'</h2>'+
          '<p class="dc-detail" tabindex="0">'+text(detail)+'</p><div class="dc-actions">'+btn('cancel','取消','secondary')+
          btn('apply',action,danger?'primary dc-red':'primary')+'</div>';
        document.body.append(dialog);
        dialog.querySelector('[data-d-do=cancel]').onclick=()=>dialog.close();
        dialog.querySelector('[data-d-do=apply]').onclick=()=>dialog.close('confirmed');
        dialog.addEventListener('close',()=>{
          dialog.remove();if(box===dialog)box=null;
          resolve(current()&&dialog.returnValue==='confirmed');
        },{once:true});
        dialog.showModal();
        dialog.querySelector('button').focus({preventScroll:true});
      });
    }
    function unlock(){
      root.innerHTML='<section class="panel section dc-unlock"><div class="dc-symbol">'+icon('lock',23)+'</div><div><h2>解锁这台设备的远程管理</h2>'+
        note('你的统计登录仍然有效。用原访问卡口令确认一次，就能在本次登录到期前查看聊天和管理机器人。')+
        '<form class="dc-auth"><label for="dcPass">访问口令</label><input id="dcPass" type="password" autocomplete="current-password" placeholder="输入原来的控制台口令" maxlength="60" required>'+
        '<button type="submit" class="primary">解锁管理</button></form><p class="dc-error" role="status"></p></div></section>';
      const pass=one('#dcPass'),enter=one('form button'),hint=one('[role=status]');
      listen(one('form'),'submit',async e=>{
        e.preventDefault();
        if(enter.disabled)return;
        enter.disabled=true;hint.textContent='正在确认…';
        try{
          const res=await fetch('/unlock',{method:'POST',credentials:'same-origin',mode:'same-origin',referrerPolicy:'origin',redirect:'error',cache:'no-store',
            headers:{'Content-Type':'application/json','X-Stardust-Intent':'console'},body:JSON.stringify({code:pass.value.trim()}),
            signal:AbortSignal.timeout(12000)});
          if(res.status===204){
            if(!current())return;
            const check=await fetch('/session',{method:'HEAD',cache:'no-store',mode:'same-origin',redirect:'error',signal:AbortSignal.timeout(8000)});
            if(check.status===204&&check.headers.get('X-Stardust-Access')==='manage'){verify(check);return;}
            leave();return;
          }
          hint.textContent=res.status===429?'尝试次数较多，请稍后再试。':'口令不正确或登录已到期。请检查访问卡。';
        }catch{hint.textContent='连接暂时不可用，请稍后再试。';}
        finally{pass.value='';enter.disabled=false;}
      });
    }
    const warn=e=>{if(current())toast(e.message);};
    function voicePanel(data,scope=''){
      const w=data.window,reason=data.reason;
      const descriptions={global:'全局回复已暂停',room:'本会话回复已暂停',connection:linkTitle(data.link),
        gemini:'模型服务暂停',hourly:w.roomFull&&w.globalFull?'本会话和全局均已达上限':w.roomFull?'本会话已达上限':'全局已达上限',
        paused:w.until?'语音服务暂时受限':'语音服务需要人工核验',serial:'正在合成或等待请求间隔'};
      const label=reason?(descriptions[reason]||voice[reason]||'暂不可用'):'可按语境使用';
      const meter=(name,n,limit)=>'<div class="dc-budget-meter"><div><span>'+name+'</span><b>'+fmt(n)+' / '+fmt(limit)+'</b></div>'+
        '<progress aria-label="'+name+'" value="'+Math.min(n,limit)+'" max="'+Math.max(limit,1)+'"></progress></div>';
      const wait=reason===w.restriction&&w.until>data.at?
        '按当前记录，最早可在 '+time(w.until)+' 再核对。':'';
      return '<div class="dc-budget"><div class="dc-budget-head"><strong>'+icon('mic',16)+'近 60 分钟</strong>'+badge(label,!reason)+'</div>'+
        '<div class="dc-budget-grid">'+(scope?meter('本会话',w.here,w.roomCeiling):'')+meter('全局用量',w.attempts,w.ceiling)+'</div>'+
        '<p>'+text(wait)+'统计至 '+text(time(data.at))+'。'+(scope&&w.unknown?'含 '+fmt(w.unknown)+' 次来源不明的历史用量。':'')+
        '计入预留和失败次数，显示本机限制。不会自动补发。</p></div>';
    }
    const opts={api,icon,text,toast,when,fmt,openPage,confirm,voicePanel,linkTitle};
    if(!manager){unlock();return finish;}
    if(page==='rooms'){
      dispose=window.StardustInbox(root,{...opts,room:params.room,person:params.person,around:params.around,explainTrace});
      finish.locate=dispose.locate;
      finish.refresh=dispose.refresh;return finish;
    }
    if(page==='memory'||page==='stickers'){
      dispose=window.StardustCollections(root,opts,page,params);return finish;
    }
    if(page==='access'){
      root.innerHTML=pane('管理已解锁',note('这台设备可以浏览会话、管理记忆与表情，并调整回复。请避免在共享设备展示聊天内容。'),go('control','运行控制'));
    }
    const statuses=d=>d.paused?'已暂停回复':d.usage.daily.onebot.hold?'QQ 服务受限':
      d.ready&&d.usage.daily.gemini.hold?'模型暂受限':linkTitle(d.link||{code:d.connection});
    function connectionCard(d){
      const link=d.link||{code:d.connection};
      const stamp=ms=>ms?time(ms):'暂无记录';
      const history=(link.changes||[]).slice(0,4);
      const detail=link.hold?'请查看下方的服务记录。解除限制前不能发信或查询当前成员。':
        !d.ready?'仍可查看聊天记录和历史发言人。当前成员和发信暂不可用，恢复后不补发。':
        d.paused?'全局回复已暂停。可查看历史和当前成员，恢复前不会发送消息。':
        d.usage.daily.gemini.hold?'模型服务暂停，新的自动回复会受影响。':
          '可查看群成员。收发仍按全局和各会话设置执行。';
      const title=d.paused||link.hold||d.ready&&d.usage.daily.gemini.hold?
        linkTitle({...link,hold:false}):d.ready?'连接详情':'当前影响';
      return '<section class="panel dc-link" aria-label="QQ 连接状态"><div class="dc-link-main">'+
        '<div class="dc-link-head"><h2>'+text(title)+'</h2>'+btn('reload','刷新状态','secondary','refresh')+'</div>'+
        '<p>'+text(detail)+'</p><div class="dc-link-time"><span>最近心跳 <b>'+text(stamp(d.heartbeat))+'</b></span>'+
        '<span>上次正常 <b>'+text(stamp(link.lastGood))+'</b></span></div></div>'+
        '<div class="dc-link-history"><h3>最近连接变化</h3>'+
        (history.length?'<ol>'+history.map(entry=>'<li class="'+(entry.code==='ready'?'is-ready':'')+'"><span>'+text(linkTitle(entry))+
          '</span><time>'+text(time(entry.at))+'</time></li>').join('')+'</ol>':'<small>接收端还没有记录到变化</small>')+
        '<small>仅本次启动以来 · 北京时间</small></div></section>';
    }
    const pause=d=>btn('pause',d.paused?'恢复回复':'暂停回复',d.paused?'primary':'secondary',d.paused?'arrow':'motion');
    const meters=[['已收','received'],['发出','sent'],['待核对','held']];
    const warning=d=>!d.ready||d.paused||d.link?.hold||d.usage.daily.onebot.hold||d.usage.daily.gemini.hold;
    const checkName=d=>statuses(d)+'，'+time(d.at)+'，检查连接并读取已有快照';
    function updateStrip(d){
      // Keep focus on the check button during background updates. The pause
      // button is replaced only when a different action is available.
      const title=one('[data-d-do=check]');
      title.setAttribute('aria-label',checkName(d));
      one('.dc-beacon').classList.toggle('pending',!!warning(d));
      one('.dc-live-title strong').textContent=statuses(d);
      one('.dc-live-title small').textContent='实时 · '+time(d.at);
      for(const [,key] of meters){
        const el=one('[data-count='+key+']');
        el.textContent=fmt(d.counts[key]);
        el.toggleAttribute('data-long',d.counts[key]>=1000);
      }
      if(model.paused!==d.paused)one('[data-d-do=pause]').outerHTML=pause(d);
    }
    function strip(d){
      const ok=!warning(d);
      const stamp=text(time(d.at));
      const state='<span class="dc-beacon '+(ok?'':'pending')+'" aria-hidden="true"></span><span><strong>'+text(statuses(d))+
        '</strong><small>实时 · '+stamp+'</small></span>';
      const title=page==='home'?'<button type="button" class="dc-live-title" data-d-do="check" aria-label="'+text(checkName(d))+'" title="检查连接并读取已有快照">'+
        state+icon('refresh',15)+'</button>':'<div class="dc-live-title">'+state+'</div>';
      return '<section class="panel dc-livebar" aria-label="运行状态">'+title+
        '<div class="dc-meters"><span class="dc-since">接管后累计</span>'+meters.map(([label,key])=>
          '<div><b data-count="'+key+'"'+(d.counts[key]>=1000?' data-long':'')+'>'+fmt(d.counts[key])+'</b><span>'+label+'</span></div>').join('')+
        '</div><div class="dc-actions">'+pause(d)+go('events','查看记录','secondary','time')+'</div></section>';
    }
    function homeControls(d){
      const life=d.home;
      if(!life)return note('尚未收到生活状态。');
      const weather={fresh:'已更新',stale:'沿用上次天气',unknown:'等待更新',unavailable:'暂时不可用'};
      return pane('生活模拟',item('当前状态',life.paused?'已暂停':'运行中')+item('天气',weather[life.weather]||'等待更新')+
        item('最近记录',time(life.at))+note('暂停后保留当前生活进度，不影响 QQ 收发。生活页面下方的统计取自快照。'),
        btn('life',life.paused?'继续模拟':'暂停模拟','secondary','cabin'));
    }
    function controls(d){
      const provider=(name,service)=>{
        const x=d.usage.daily[service];
        const total=x.metered?'，合计 '+fmt(x.total)+' 个 token':'';
        return '<div class="dc-service"><div><strong>'+name+'</strong><small>完成 '+fmt(x.completed)+' 次，失败 '+fmt(x.failed)+' 次'+total+'</small></div>'+
          badge(x.hold?(x.hold.untilMs?'受限至 '+time(x.hold.untilMs):'需人工核验'):'无暂停记录',!x.hold)+'</div>';
      };
      return strip(d)+connectionCard(d)+'<div class="dc-columns">'+pane('回复与队列',
        item('机器人',d.name)+item('全局回复',d.paused?'已暂停':'已开启')+
        item('正在处理',d.queue.active+' 条')+item('队列中',d.queue.waiting+' 条')+
        item('人工发出',d.counts.manual+' 条')+item('发出语音',d.counts.voice+' 条')+
        note('收发数从新版接手时累计。暂停后只记录来信，恢复后不补发。已经交给 QQ 的消息无法拦回。'),go('rooms','按会话管理'))+
        pane('今天的服务调用',provider('Gemini','gemini')+provider('Fish Audio','fish')+provider('QQ 发送','onebot')+
          note('北京时间自然日。只统计实际调用，供应商没有返回的剩余额度不做估算。')+
          item('近一小时语音请求',d.usage.voice.attempts+' / '+d.usage.voice.ceiling),badge(d.usage.day))+'</div>'+
        '<div class="dc-columns">'+homeControls(d)+pane('常用管理','<div class="dc-launch">'+
          [['voice','表达与语音','mic'],['profile','角色设定','person'],['memory','记忆与关系','memory'],['stickers','表情管理','sticker']].map(x=>go(x[0],x[1],'secondary',x[2])).join('')+'</div>')+'</div>';
    }
    const settingFields=[['wake','普通群聊参与概率',0,100,'％'],['carry','对话延续时间',0,3600,'秒'],['cooldown','同一会话的语音冷却',90,3600,'秒'],
      ['speechHour','每小时语音总上限',1,80,'次'],['speechRoom','单个会话每小时上限',1,24,'次']];
    const toggles=[['speech','启用日语语音','文字优先，有合适语境才发语音。'],['merge','合并连续短消息','在短时间内连发的内容可合并回复。'],['poke','回应戳一戳','关闭后仍会接收普通消息。']];
    function settings(d){
      const x=d.settings;
      const field=([key,label,lo,hi,unit])=>'<label class="dc-line"><span>'+label+'</span><div class="dc-number"><input type="number" name="'+key+'" min="'+lo+'" max="'+hi+'" required inputmode="numeric" value="'+x[key]+'"><span>'+unit+'</span></div></label>';
      const toggle=([key,label,hint])=>'<label class="dc-line"><span><b>'+label+'</b><small>'+hint+'</small></span>'+
        '<input type="checkbox" role="switch" name="'+key+'" '+(x[key]?'checked ':'')+(key==='speech'&&!d.hasSpeech?'disabled':'')+'></label>';
      return '<form class="dc-editor" id="dc-settings"><div class="dc-columns">'+pane('聊天习惯',settingFields.slice(0,2).map(field).join('')+toggles.slice(1).map(toggle).join('')+
        note('被点名、收到私聊和连续交谈时会单独判断。各会话的暂停和仅点名规则优先。'),go('rooms','会话管理'))+
        pane('日语语音',toggle(toggles[0])+settingFields.slice(2).map(field).join('')+note('每小时全局最多 80 次，单个会话最多 24 次，冷却至少 90 秒。'),badge('Fish Audio'))+'</div>'+
        '<div class="panel dc-bottom"><span>保存后从新消息开始生效</span><div class="dc-actions">'+btn('reset','还原未保存的更改','secondary')+
        '<button class="primary" type="submit">保存设置</button></div></div><p role="status" class="dc-error"></p></form>'+
        pane('语音使用情况',voicePanel({at:d.at,window:d.usage.voice,link:d.link,
          reason:d.paused?'global':!x.speech?'off':!d.hasSpeech?'unavailable':!d.ready?'connection':d.usage.daily.gemini.hold?'gemini':d.usage.voice.restriction})+
          note('只统计已生效的设置。单个会话还受独立开关和冷却限制。可在会话回复模式中查看。'),
          btn('speech-log','语音记录','secondary','time'));
    }
    function profile(d){
      const input=(key,title,max,rows)=>'<label class="dc-card"><span><strong>'+title+'</strong><small data-length="'+key+'">'+d[key].length+' / '+max+'</small></span>'+
        '<textarea name="'+key+'" rows="'+rows+'" maxlength="'+max+'" spellcheck="false" autocomplete="off" '+(key==='role'?'required':'')+'>'+text(d[key])+'</textarea></label>';
      return '<form class="dc-editor" id="dc-profile">'+pane('当前角色卡',input('role','角色设定',6000,11)+input('rules','说话习惯',4200,7)+
        '<div class="dc-bottom"><span>修改后从新消息开始生效。请勿填写口令和密钥。</span><div class="dc-actions">'+btn('reset','撤销未保存的更改','secondary')+
        '<button type="submit" class="primary">保存角色卡</button></div></div><p role="status" class="dc-error"></p>',
        badge(d.updated?time(d.updated):'当前版本'))+'</form>'+
        pane('最近的版本',d.history.map((p,i)=>'<details class="dc-old"><summary>'+text(p.updated?when(p.updated):'原始版本')+'</summary>'+
          '<p>'+text(p.role)+'\n\n'+text(p.rules)+'</p>'+btn('restore-'+i,'恢复此版本','secondary')+'</details>').join('')||
          note('第一次保存时会自动保留修改前的版本。最多保留六份，可随时查看和恢复。'));
    }
    let filter=params.room||'',kind=params.held?'held':params.speech?'decisions':'all';
    function events(d){
      const choices=new Map([...d.items,...d.log].filter(x=>x.room).map(x=>[x.room,x.name]));
      if(filter&&!choices.has(filter))choices.set(filter,'当前会话');
      const opt=(v,label,selected)=>'<option value="'+text(v)+'"'+(v===selected?' selected':'')+'>'+text(label)+'</option>';
      const toolbar='<div class="dc-filters"><select aria-label="会话" id="dc-room">'+opt('','全部会话',filter)+
        [...choices].map(([room,name])=>opt(room,name+' · '+room.split(':')[1],filter)).join('')+'</select><select id="dc-kind" aria-label="记录类型">'+
        [['all','全部处理'],['sent','已发出'],['ignored','未回复'],['empty','模型空稿'],['voice','语音请求与互动'],
          ['decisions','全部语音判断'],['missing','日语稿缺失或未通过'],['restricted','语音冷却或受限'],['audio','已发语音'],
          ['held','待核对'],['stopped','已停止'],['manual','手动发信'],['log','控制台操作']].map(([v,k])=>opt(v,k,kind)).join('')+'</select></div>';
      const list=kind==='log'?d.log:d.items;
      const copy=s=>Object.hasOwn(reasons,s)?reasons[s]:'其他';
      const missing=row=>['no-line','filtered'].includes(row.trace?.voice);
      const restricted=row=>['cooldown','hourly','paused','reservation','serial'].includes(row.trace?.voice);
      const spoken=row=>row.chosen==='audio'&&row.state==='sent';
      const speech=row=>!!(row.trace?.intent||row.trace?.voice||spoken(row));
      function matches(row){
        if(filter&&row.room!==filter)return false;
        if(kind==='all'||kind==='log')return true;
        if(kind==='empty')return row.reason==='empty-draft';
        if(kind==='voice')return ['request','playful','translation'].includes(row.trace?.intent);
        if(kind==='decisions')return speech(row);
        if(kind==='missing')return missing(row);
        if(kind==='restricted')return restricted(row);
        if(kind==='audio')return spoken(row);
        if(kind==='manual')return row.chosen==='manual';
        return row.state===kind;
      }
      const content=list.map((row,i)=>{
        if(!matches(row))return '';
        const name=row.room?(row.name+' · '+row.room.split(':')[1]):'全局';
        const state=kind==='log'?copy(row.status):copy(row.state);
        const steps=explainTrace(row).map(([,v])=>v);
        const info=kind==='log'?operations[row.op]:[...new Set([...steps,
          row.trace?.stopped&&['paused','withdrawn'].includes(row.reason)?'':copy(row.reason),row.chosen&&copy(row.chosen)].filter(Boolean))].join(' · ');
        return '<div class="dc-event"><time>'+text(time(row.at))+'</time><div><strong>'+text(name)+'</strong><small>'+text(info)+'</small></div>'+
          badge(state,kind==='log'||row.state!=='held'&&row.state!=='stopped')+
          (row.room?btn('chat-'+i,row.seq?'定位':'会话','secondary','rooms'):'')+
          (row.state==='held'?'<div class="dc-check">'+note('请在 QQ 核实结果。这里只登记核对结论，不会重新发送。')+btn('sent-'+i,'确认已送达','secondary')+
            btn('failed-'+i,'确认未送达','secondary')+'</div>':'')+'</div>';
      }).join('');
      const sample=d.items.filter(row=>(!filter||row.room===filter)&&speech(row));
      const breakdown=['decisions','restricted','missing','voice','audio'].includes(kind)?
        '<div class="dc-breakdown" role="group" aria-label="当前会话筛选范围的语音统计">'+
        [['decisions','全部判断',sample.length],['voice','邀请与翻译',sample.filter(row=>['request','playful','translation'].includes(row.trace?.intent)).length],
          ['audio','已发语音',sample.filter(spoken).length],['restricted','冷却或受限',sample.filter(restricted).length],
          ['missing','稿件问题',sample.filter(missing).length]].map(([key,label,n])=>
            '<button type="button" data-d-do="trend-'+key+'" aria-pressed="'+(key===kind)+'"><b>'+fmt(n)+'</b>'+label+'</button>').join('')+'</div>'+
        note('按上方会话统计最近可见记录，类别可能重叠。模型空稿和没有日语稿是不同情况。缺少历史标签时不推测原因。'):'';
      return pane('回复与操作记录',note('查看最近 120 条处理记录中的可见项，待核对的排在前面。点「定位」回到原消息。操作记录保留最近 100 条，不含正文。')+toolbar+breakdown+
        (kind==='empty'?note('空稿表示没有可发送的内容，模型没有说明留空的原因。'):'')+
        '<div class="dc-list">'+(content||note('没有符合条件的记录。'))+'</div>',btn('reload','刷新','secondary','refresh'));
    }
    let serial=0;
    async function redraw(){
      if(!current()||page==='access')return;
      const n=++serial;
      const op=page==='events'||page==='profile'?page:'summary';
      try{
        const d=await api(op);
        if(!current()||n!==serial)return;
        if(op==='summary')onState(d);
        const patch=page==='home'&&one('[data-d-do=check]');
        if(patch)updateStrip(d);
        revision=d.revision;model=d;
        if(patch)return;
        const view={home:strip,cabin:homeControls,events,profile,control:controls,voice:settings}[page];
        const html=view(d);
        const first=!!one('.dc-loading');
        const retry=page==='home'&&root.contains(document.activeElement)&&document.activeElement.dataset.dDo==='reload';
        root.innerHTML=html;
        if(retry||(first&&page==='home'&&root===document.activeElement))one('[data-d-do=check]')?.focus({preventScroll:true});
        if(first&&!document.documentElement.classList.contains('still')&&!root.getAnimations?.().some(a=>a.id==='console-route')){
          root.classList.add('dc-ready');
          const clear=()=>root.classList.remove('dc-ready');
          const arrival=root.getAnimations?.().find(a=>a.animationName==='dc-arrive');
          if(arrival)arrival.finished.then(clear,clear);
          else clear();
        }
        const form=one('form');
        if(form){
          if(page==='profile')for(const key of ['role','rules']){
            const control=form.elements.namedItem(key);
            control.defaultValue=control.value=d[key];
          }
          listen(form,'submit',save);
          const count=()=>{for(const target of root.querySelectorAll('[data-length]')){
            const el=form.elements[target.dataset.length];
            target.textContent=el.value.length+' / '+el.maxLength;
          }};
          listen(form,'input',count);
          listen(form,'reset',()=>queueMicrotask(count));
        }
      }catch(e){
        if(current()&&n===serial){
          const focused=root.contains(document.activeElement);
          root.innerHTML=pane('暂时无法读取',note(e.message),btn('reload','重试','secondary','refresh'));
          if(focused)one('[data-d-do=reload]')?.focus({preventScroll:true});
        }
      }finally{
        if(n===serial&&current()&&(page==='home'||page==='control')){
          clearTimeout(timer);
          const refresh=()=>{
            if(!current())return;
            const active=document.activeElement;
            const editing=root.contains(active)&&active!==one('[data-d-do=check]');
            if(!document.hidden&&!busy&&!document.querySelector('dialog[open]')&&!editing)void redraw();
            else timer=setTimeout(refresh,12000);
          };
          timer=setTimeout(refresh,20000);
        }
      }
    }
    async function commit(op,values,statement,success){
      if(busy||!current())return;
      busy=true;
      const version=revision;
      try{
        if(!await confirm(statement)||!current())return;
        root.setAttribute('aria-busy','true');
        await api(op,{...values,revision:version});
        if(current()){toast(success||'已保存');await redraw();}
      }catch(e){
        const msg=one('.dc-error');
        if(msg)msg.textContent=e.message;
        warn(e);
      }finally{busy=false;root.removeAttribute('aria-busy');}
    }
    function save(event){
      event.preventDefault();
      const editor=event.target.elements;
      const error=one('.dc-error');
      error.textContent='';
      if(page==='profile'){
        const role=editor.namedItem('role').value.trim(),rules=editor.namedItem('rules').value.trim();
        if(!role){error.textContent='请保留角色设定。';return;}
        if(role===model.role&&rules===model.rules){toast('角色卡没有变化。');return;}
        return commit('profile.save',{role,rules},{title:'保存角色卡？',detail:'将替换当前设定，并保留旧版本。正在拟稿的回复可能会取消。',action:'确认保存'},'角色卡已更新');
      }
      const changes=[],values={};
      for(const [key,label,, ,unit] of settingFields){
        const v=editor[key].valueAsNumber;
        values[key]=v;
        if(v!==model.settings[key])changes.push(label+'  '+model.settings[key]+' → '+v+' '+unit);
      }
      for(const [key,label] of toggles){
        values[key]=editor[key].checked;
        if(values[key]!==model.settings[key])changes.push(label+'  '+(values[key]?'开启':'关闭'));
      }
      if(values.speechRoom>values.speechHour){error.textContent='单个会话的上限不能超过每小时总上限。';return;}
      if(!changes.length){toast('设置没有变化。');return;}
      return commit('settings',values,{title:'保存下面的调整？',detail:changes.join('\n')+'\n\n从新消息开始生效。正在拟稿的回复可能会取消。',action:'确认保存'},'表达设置已生效');
    }
    function act(key){
      if(key==='reload'&&!busy)return redraw();
      if(key==='check'&&page==='home'&&!busy){
        busy=true;
        const trigger=one('[data-d-do=check]');
        trigger.setAttribute('aria-busy','true');
        return readSnapshot().then(()=>{if(current())return redraw();}).finally(()=>{
          busy=false;
          trigger.removeAttribute('aria-busy');
        });
      }
      if(key==='reset')return one('form').reset();
      if(!model||busy)return;
      if(key==='speech-log')return openPage('events',{speech:true});
      if(page==='events'&&key.startsWith('trend-')){
        const next=key.slice(6);
        if(!['decisions','restricted','missing','voice','audio'].includes(next))return;
        kind=next;root.innerHTML=events(model);
        one('[data-d-do="trend-'+kind+'"]').focus({preventScroll:true});
        return;
      }
      if(key==='pause'){
        const paused=!model.paused;
        return commit('pause',{paused},{title:paused?'暂停所有会话的回复？':'恢复所有会话的回复？',
          detail:paused?'继续接收消息。未提交的自动回复将被取消，无法撤回已交给 QQ 的消息。':'只响应恢复后的新消息。单独暂停的会话保持暂停，之前积压的消息不会补发。',
          action:paused?'确认暂停':'确认恢复',danger:paused},paused?'已暂停回复':'已恢复回复');
      }
      if(key==='life'){
        const paused=!model.home.paused;
        return commit('life.pause',{paused},{title:paused?'暂停生活模拟？':'继续生活模拟？',
          detail:'仅改变生活模拟进度，聊天和语音设置保持不变。',action:paused?'确认暂停':'继续模拟'});
      }
      const [op,i]=key.split('-');
      if(op==='restore'){
        const entry=model.history[i];
        return commit('profile.restore',{key:entry.key},{title:'恢复这份角色卡？',detail:entry.role+'\n\n'+entry.rules,action:'确认恢复'});
      }
      const row=(kind==='log'?model.log:model.items)?.[Number(i)];
      if(!row)return;
      if(op==='chat')return openPage('rooms',{room:row.room,around:row.seq});
      if(op==='sent'||op==='failed'){
        return commit('receipt',{room:row.room,key:row.key,result:op},{title:'登记为'+(op==='sent'?'已送达':'未送达')+'？',
          detail:row.name+' · '+row.room.split(':')[1]+'\n'+when(row.at,'Asia/Shanghai',true)+'\n\n请以真实对话为准。这一操作不补发消息，登记后不能再次核对。',
          action:'确认登记',danger:true});
      }
    }
    listen(root,'click',e=>{
      const b=e.target.closest('button');
      if(!b||b.disabled||!current())return;
      if(b.dataset.dGo)openPage(b.dataset.dGo);
      else if(b.dataset.dDo)act(b.dataset.dDo);
    });
    listen(root,'change',e=>{
      if(!['dc-room','dc-kind'].includes(e.target.id)||!model)return;
      const el=e.target.id;
      filter=one('#dc-room').value;kind=one('#dc-kind').value;
      root.innerHTML=events(model);one('#'+el).focus({preventScroll:true});
    });
    if(page!=='access'){
      root.innerHTML='<div class="panel section dc-loading" role="status">正在读取主机…</div>';
      void redraw();
    }
    return finish;
  }
  // This dialog is also used by the static preview. Attach message controls
  // only for a device with management access, never to the public snapshot.
  function messageFinder(modal,{text,icon,when,manager,leave,locate}){
    const one=s=>modal.querySelector(s),pages=one('#findPages'),term=one('#term');
    if(!manager||!pages||!term)return;
    pages.insertAdjacentHTML('beforebegin','<div class="dc-find-tabs" role="group" aria-label="搜索范围">'+
      '<button type="button" data-find="pages" aria-pressed="true" aria-controls="findPages">'+icon('search',16)+'页面</button>'+
      '<button type="button" data-find="messages" aria-pressed="false" aria-controls="findMessages">'+icon('message',16)+'消息</button></div>');
    pages.insertAdjacentHTML('afterend','<section id="findMessages" hidden aria-label="搜索聊天记录">'+
      '<form autocomplete="off"><div class="dc-find-line"><label class="search-field">'+icon('search',18)+
      '<input type="search" id="messageTerm" aria-label="消息关键词" placeholder="搜索聊天记录" spellcheck="false" autocomplete="off" autocapitalize="off" enterkeyhint="search" maxlength="200" required></label>'+
      '<button class="primary" type="submit">搜索</button></div>'+
      '<div class="dc-find-filters"><label>会话<select data-find="type"><option value="all">全部会话</option>'+
      '<option value="group">群聊</option><option value="private">私聊</option></select></label>'+
      '<label>消息<select data-find="kind"><option value="all">全部消息</option><option value="text">纯文字</option>'+
      '<option value="image">图片</option><option value="audio">语音</option><option value="mine">机器人发出</option></select></label>'+
      '<label>日期 · 北京时间<input type="date" aria-label="日期（北京时间）" autocomplete="off" data-find="day"></label>'+
      '</div></form><div class="dc-find-info"><p role="status"></p><button type="button" data-find="reset" hidden>清空筛选</button></div>'+
      '<div class="dc-find-hits" aria-label="消息搜索结果" role="group"></div>'+
      '<div class="dc-find-pager" hidden><button class="secondary" type="button" data-find="prev">上一页</button>'+
      '<span></span><button class="secondary" type="button" data-find="next">更早</button></div></section>');
    const pane=one('#findMessages'),form=pane.querySelector('form'),input=one('#messageTerm');
    const control=key=>one('[data-find="'+key+'"]');
    const type=control('type'),kind=control('kind'),day=control('day'),reset=control('reset');
    const submit=form.querySelector('[type=submit]'),info=pane.querySelector('[role=status]');
    const hits=one('.dc-find-hits'),pager=one('.dc-find-pager');
    const prev=control('prev'),next=control('next'),page=control('pages'),messages=control('messages');
    const lifetime=new AbortController(),{signal}=lifetime;
    let pending=null,cursors=[],older=null,typed=false,composing=false;
    const current=()=>modal.open&&pane.isConnected&&!signal.aborted&&!document.hidden;
    function clear(){
      pending?.abort();pending=null;
      submit.disabled=false;
      hits.removeAttribute('aria-busy');
      hits.replaceChildren();pager.hidden=true;older=null;cursors=[];
      reset.hidden=type.value==='all'&&kind.value==='all'&&!day.value;
      info.textContent='只查有权查看的文字和媒体说明。按搜索后才查询。';
    }
    function dispose(){
      if(signal.aborted)return;
      lifetime.abort();clear();form.reset();term.value='';
      if(pane.isConnected){
        if(modal.open)modal.close();
        modal.replaceChildren();
      }
    }
    modal.addEventListener('close',dispose,{signal});
    window.addEventListener('pagehide',dispose,{signal});
    document.addEventListener('visibilitychange',()=>{if(document.hidden)dispose();},{signal});
    function switchTo(chat){
      if(!current())return;
      if(chat&&!typed)input.value=term.value.slice(0,200);
      if(!chat)clear();
      pages.hidden=chat;pane.hidden=!chat;
      page.setAttribute('aria-pressed',String(!chat));messages.setAttribute('aria-pressed',String(chat));
      modal.scrollTop=0;
      (chat?input:term).focus({preventScroll:true});
    }
    page.onclick=()=>switchTo(false);
    messages.onclick=()=>switchTo(true);
    input.oncompositionstart=()=>{composing=true;};
    input.oncompositionend=()=>{composing=false;};
    input.oninput=()=>{typed=true;clear();};
    for(const field of [type,kind,day])field.oninput=field.onchange=clear;
    reset.onclick=()=>{type.value=kind.value='all';day.value='';clear();input.focus();};
    const fold=value=>value.normalize('NFKC').toLowerCase();
    function snippet(value,q){
      const source=value.normalize('NFKC'),word=fold(q);
      const offset=fold(source).indexOf(word);
      if(offset<0||fold(source.slice(offset,offset+word.length))!==word)return text(value);
      return text(source.slice(0,offset))+'<mark>'+text(source.slice(offset,offset+word.length))+'</mark>'+
        text(source.slice(offset+word.length));
    }
    function show(items,more,q){
      const last=items.at(-1);
      older=more&&last?{beforeRoom:last.room,beforeSeq:last.seq}:null;
      info.textContent=items.length?'本页 '+items.length+' 条 · 选择一条查看上下文':'没有找到可见消息，试试其他关键词或筛选条件。';
      for(const item of items){
        const b=document.createElement('button');
        b.type='button';b.className='dc-find-hit';
        b.innerHTML='<span class="dc-find-meta"><small>'+ (item.type==='group'?'群聊':'私聊')+'</small>'+
          '<strong><bdi>'+text(item.name)+'</bdi></strong><time>'+text(when(item.at))+'</time></span>'+
          '<span class="dc-find-copy"><bdi class="dc-find-author">'+text(item.author)+'</bdi><bdi>'+snippet(item.snippet,q)+'</bdi></span>';
        b.onclick=()=>{
          if(!current()||pane.hidden||!hits.contains(b))return;
          if(!locate(item.room,item.seq)){
            clear();info.textContent='暂时无法定位，请稍后刷新会话列表。';
          }
        };
        hits.append(b);
      }
      hits.scrollTop=0;
      pager.hidden=!(cursors.length>1||older);
      pager.querySelector('span').textContent='第 '+cursors.length+' 页';
      prev.disabled=cursors.length===1;next.disabled=!older;
    }
    async function run(stack){
      if(pending||composing||pane.hidden||!current())return;
      const q=input.value.trim();
      clear();
      if(!q||[...q].length>100){
        info.textContent='请输入 1 至 100 个字符。';input.focus();return;
      }
      const request=new AbortController();
      pending=request;
      const active=()=>current()&&!pane.hidden&&pending===request;
      const api=managementApi({signal:request.signal,current:active,manager,leave});
      submit.disabled=true;hits.setAttribute('aria-busy','true');
      info.textContent='正在查找可见消息…';
      try{
        const data=await api('messages.search',{q,type:type.value,kind:kind.value,day:day.value,...stack.at(-1)});
        if(!active())return;
        cursors=stack;
        show(data.items,data.more,q);
        if(document.activeElement===input)input.blur();
        if(hits.firstElementChild)hits.firstElementChild.focus({preventScroll:true});
        if(hits.childElementCount)hits.scrollIntoView({block:'nearest'});
      }catch(e){
        if(!active())return;
        clear();
        info.textContent=e.status===404?'可见范围已变化，请重新搜索。':e.message;
      }finally{
        if(active()){pending=null;submit.disabled=false;hits.removeAttribute('aria-busy');}
      }
    }
    form.onsubmit=e=>{e.preventDefault();void run([{}]);};
    next.onclick=()=>{if(older)void run([...cursors,older]);};
    prev.onclick=()=>{if(cursors.length>1)void run(cursors.slice(0,-1));};
    clear();
  }
  window.StardustControl=Object.freeze({live,permissions,mount,messageFinder});
})();
