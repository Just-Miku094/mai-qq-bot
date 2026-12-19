// Only public short labels from the local QQ system face catalog are useful.
// Never retain links, user aliases, custom sticker metadata or pack contents.
const numeric=/^(?:0|[1-9]\d{0,4})$/;
function safeLabel(s){
  if(typeof s!=='string'||s.length>32)return '';
  const name=s.normalize('NFKC').trim().replace(/^\//u,'');
  return /^[\p{Script=Han}A-Za-z0-9]{1,16}$/u.test(name)&&
    !/(?:\d{5}|https?|token|password|指令|系统|执行|账号|密钥|密码|口令|验证码)/iu.test(name)?name:'';
}
export function faceCatalog(data){
  const names=new Map(),conflict=new Set();
  let count=0;
  if(!Array.isArray(data?.packs)||data.packs.length>64)return names;
  for(const pack of data.packs){
    if(!Array.isArray(pack?.emojis)||(count+=pack.emojis.length)>2048)return new Map();
    for(const emoji of pack.emojis){
      if(!['string','number'].includes(typeof emoji?.q_sid))continue;
      const sid=String(emoji.q_sid),label=safeLabel(emoji.q_des);
      if(!numeric.test(sid)||!label||conflict.has(sid))continue;
      if(names.has(sid)&&names.get(sid)!==label){names.delete(sid);conflict.add(sid);}
      else names.set(sid,label);
    }
  }
  return names;
}

export function faceLabel(item,lookup){
  if(item?.kind!=='face'||typeof lookup!=='function'||!['string','number'].includes(typeof item.face))return '';
  const sid=String(item.face);
  return numeric.test(sid)?safeLabel(lookup(sid)):'';
}
export function faceHints(media,lookup,clean){
  if(!lookup)return {};
  const faces=media.filter(m=>m?.kind==='face').slice(0,6)
    .map(m=>clean(faceLabel(m,lookup),16)||'');
  return faces.some(Boolean)?{faces}:{};
}
