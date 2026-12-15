const state={activity:'rest',subActivity:'cushion_nap',activityLabel:'休息',activityTitle:'',activitySubtitle:'',moodTag:'',remainingMs:0,energy:0,mood:0,hunger:0,cleanliness:0,paused:false,updatedAt:Date.now(),period:'day',events:[]};
const presets={sleep:{title:'把时间睡得柔软',subtitle:'粉色长发落在枕边，房间留一盏安静的灯。',mood:'安睡'},desk:{title:'安静的桌前时光',subtitle:'撑着下巴坐在桌边，安静翻两页闲书看看屏幕。',mood:'闲适'},rest:{title:'在自己的小世界里',subtitle:'抱着软垫，慢慢度过这一会儿。',mood:'松弛'}};
const $=s=>document.querySelector(s);const params=new URLSearchParams(location.search);const preview=params.get('preview');const visual=presets[preview]?preview:null;
function fmt(ms){return `约剩 ${Math.max(0,Math.ceil(ms/60000))} 分钟`}
function seaDiary(air) {
  const panel = $('#seaNotes');
  if (!panel) return;
  panel.hidden = !air || !!visual;
  if (panel.hidden) return;
  const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' });
  const scene = $('#dormScene');
  scene.style.setProperty('--sea-exposure', String(0.76 + air.daylight * 0.24 * air.light));
  const local = air.forecast;
  $('#seaWeather').hidden = !local;
  if (local) {
    $('#weatherNow').textContent = local.location + ' · ' + air.weather + ' ' + local.temperature + ' °C';
    $('#weatherSun').textContent = local.sunrise && local.sunset
      ? '日出 ' + time.format(local.sunrise) + '　日落 ' + time.format(local.sunset) : '';
    $('#weatherAt').textContent = time.format(local.at) + ' JST · 模型估算' + (local.cached ? '（缓存）' : '');
  }
  $('#seaStatus').textContent = [air.daylight < 0.1 ? '夜色' : air.daylight < 0.65 ? '晨昏' : '白昼',
    local ? '' : air.weather, air.mood].filter(Boolean).join(' · ');
  $('#seaPosts').replaceChildren(...air.posts.map((post) => {
    const line = document.createElement('p');
    line.textContent = time.format(new Date(post.at)) + '　空间手记 · ' + post.topic;
    return line;
  }));
  const reply = $('#seaReply');
  if (reply.textContent !== air.reply) reply.textContent = '';
  $('#seaAsk').onclick = () => { reply.textContent = reply.textContent ? '' : air.reply; };
}

function render(s){Object.assign(state,s||{});seaDiary(state.atmosphere);const active=visual||state.activity;const p=presets[active]||presets.rest;const titleText=visual?p.title:(state.activityTitle||p.title);const subText=visual?p.subtitle:(state.activitySubtitle||state.activityLabel||p.subtitle);const moodText=visual?p.mood:(state.moodTag||p.mood);const scene=$('#dormScene');scene.dataset.activity=active;scene.dataset.period=state.atmosphere?(state.atmosphere.daylight<0.1?'night':'day'):state.period;scene.setAttribute('aria-label',`AI 的虚拟宿舍：${moodText}`);$('#activityTitle').textContent=titleText;$('#activitySubtitle').textContent=subText;$('#energyValue').textContent=state.energy;$('#energyMeter').style.width=`${Math.max(0,Math.min(100,state.energy))}%`;$('#moodValue').textContent=moodText;$('#remaining').textContent=visual?'动作预览，不改变生活状态':state.paused?'时间暂停中':fmt(state.remainingMs);$('#moodStat').textContent=state.mood;$('#hungerStat').textContent=state.hunger;$('#cleanStat').textContent=state.cleanliness;$('#periodPill').textContent=state.period==='day'?'日光':'夜色';$('#pauseBtn').setAttribute('aria-pressed',state.paused);$('#pauseBtn b').textContent=state.paused?'继续':'暂停';$('#pauseBtn span').textContent=state.paused?'▶':'Ⅱ';$('#previewBadge').hidden=!visual;const date=$('.date-chip');if(date)date.textContent=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Tokyo',month:'2-digit',day:'2-digit'}).format(state.updatedAt);for(const b of document.querySelectorAll('#subChips [data-sub]'))b.classList.toggle('is-current',b.dataset.sub===state.subActivity);renderTimeline(state.events)}
function renderTimeline(events){$('#timeline').replaceChildren();for(const [i,e] of [...(events||[])].reverse().slice(0,5).entries()){const li=document.createElement('li');if(i===0)li.className='active';for(const [cls,text] of [['time',new Date(e.at).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Tokyo'})],['event-dot',''],['event-label',e.label||'']]){const span=document.createElement('span');span.className=cls;span.textContent=text;li.append(span)}$('#timeline').append(li)}}
async function fetchState(){try{const r=await fetch('/api/state',{headers:{Accept:'application/json'}});if(!r.ok)throw Error();render(await r.json());document.body.dataset.connected='true'}catch{$('#activitySubtitle').textContent='暂时连接不到房间，正在保留最后一次状态。';document.body.dataset.connected='false'}}
$('#pauseBtn').disabled=!!visual;$('#pauseBtn').addEventListener('click',async()=>{if(visual)return;const button=$('#pauseBtn');button.disabled=true;try{const r=await fetch('/api/pause',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({paused:!state.paused})});if(!r.ok)throw Error();render(await r.json())}catch{$('#activitySubtitle').textContent='暂停操作未完成，请稍后重试。'}finally{button.disabled=false}});
for(const btn of document.querySelectorAll('#subChips [data-sub]')){btn.addEventListener('click',async()=>{if(visual)return;btn.disabled=true;try{const r=await fetch('/api/shift',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({subActivity:btn.dataset.sub})});if(!r.ok)throw Error();render(await r.json())}catch{$('#activitySubtitle').textContent='状态切换未完成，请稍后重试。'}finally{btn.disabled=false}})}
function tick(){const d=new Date();$('#clock').textContent=d.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Tokyo'})+' JST';if(!state.paused&&!visual&&state.remainingMs>0){state.remainingMs-=1000;$('#remaining').textContent=fmt(state.remainingMs)}}
render(state);fetchState();tick();setInterval(tick,1000);setInterval(fetchState,20000);

let activeCabinAudio=null,bubbleTimer=null;async function playCabinVoice(){const btn=$('#voiceBtn'),bubble=$('#voiceBubble');if(btn?.disabled)return;if(btn){btn.disabled=true;btn.querySelector('b').textContent='合成中…'}try{const r=await fetch('/api/voice',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const d=await r.json();if(!r.ok||!d.ok||!d.audio){if(bubble){bubble.textContent=d.error||'暂时说不了话';bubble.hidden=false;clearTimeout(bubbleTimer);bubbleTimer=setTimeout(()=>bubble.hidden=true,3800)}return}if(bubble){bubble.textContent=`「${d.line}」`;bubble.hidden=false;clearTimeout(bubbleTimer);bubbleTimer=setTimeout(()=>bubble.hidden=true,7500)}if(activeCabinAudio){try{activeCabinAudio.pause()}catch{/* ignore */}}activeCabinAudio=new Audio(`data:audio/${d.format==='wav'?'wav':'mpeg'};base64,${d.audio}`);await activeCabinAudio.play().catch(()=>{/* ignore */})}catch{if(bubble){bubble.textContent='语音连接波动，稍后再试';bubble.hidden=false;clearTimeout(bubbleTimer);bubbleTimer=setTimeout(()=>bubble.hidden=true,3500)}}finally{if(btn){btn.disabled=false;btn.querySelector('b').textContent='听她说一句'}}}$('#voiceBtn')?.addEventListener('click',playCabinVoice);for(const img of document.querySelectorAll('.painted-character'))img.addEventListener('click',playCabinVoice);
