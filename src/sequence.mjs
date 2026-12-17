// Only short adjacent text by the same person can be combined. The original
// rows remain the authority; no copy of their body is stored on the final row.
const standalone=/(?:记住|记下|忘记|忘掉|更正|纠正|删除|更新|修改|翻译|译成|听不懂|语音|声音|撒娇|发声|提醒|别再|取消|以后|今后|总是|一直|开关|设置|^\s*[/.!！]|[「」“”])/u;
export function canMerge(next,previous=null){
  if(next.kind!=='message'||next.replyTo||next.media.length||!next.body||next.body.length>240||
     next.hidden||standalone.test(next.body))return false;
  return !previous || (previous.connection===next.connection&&previous.room===next.room&&previous.sender===next.sender&&next.seq===previous.seq+1&&
    next.at>=previous.at&&next.at-previous.at<=1800&&!next.mention);
}
export function combine(rows){
  return {...rows.at(-1),mention:rows.some(r=>r.mention),joined:rows.slice(0,-1).map(r=>r.seq)};
}
