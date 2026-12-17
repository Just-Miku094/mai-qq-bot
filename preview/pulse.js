// Aggregate-only calculations shared by the web, tunnel and offline views.
(() => {
  'use strict';
  const minute=60_000;
  const offset=8*60*minute;
  const key=at=>new Date(at+offset).toISOString().slice(0,10);
  const dayOfWeek=date=>'日一二三四五六'[new Date(date+'T00:00:00Z').getUTCDay()];

  function freshness(at,now){
    const minutes=Math.floor((now-at)/minute);
    const current=key(at)===key(now);
    const ahead=at-now>minute;
    const age=ahead?'请核对时钟':minutes<1?'刚刚':minutes<60?minutes+' 分钟前':
      minutes<1440?Math.floor(minutes/60)+' 小时前':Math.floor(minutes/1440)+' 天前';
    // Keep the published day and today's date distinct, even at midnight.
    return {current,age,old:ahead||!current||minutes>=360,
      next:Math.min(minute-((now+offset)%minute),minute-((now-at)%minute))};
  }

  function range(days,period){
    if(period==='all'||!days.length)return [];
    if(period==='previous')return days.slice(-2,-1);
    if(period==='latest')return days.slice(-1);
    return days;
  }

  // These are net changes to the full visible archive. A rolling seven-day
  // total can fall overnight even if no old records were removed.
  function difference(before,after){
    const visible=t=>t.events-t.excluded;
    return [
      ['可见消息',visible(after)-visible(before)],
      ['记忆条目',after.notes-before.notes],
      ['表情目录',after.stickers-before.stickers]
    ];
  }

  function comparison(days,index){
    if(index<1||index>=days.length-1)return null;
    const prev=days[index-1],current=days[index];
    return current.inbound+current.outbound-prev.inbound-prev.outbound;
  }

  // Only explicit updates start a wait. Reading a published snapshot never
  // extends the deadline. The server enforces its own limit independently.
  function cooldown(clock){
    let until=0;
    return {
      start(seconds=60){
        const s=Number(seconds);
        until=Math.max(until,clock()+1000*(Number.isSafeInteger(s)&&s>0&&s<=300?s:60));
      },
      left(){return Math.max(0,Math.ceil((until-clock())/1000));}
    };
  }

  window.StardustPulse=Object.freeze({freshness,range,difference,comparison,cooldown,dayOfWeek});
})();
