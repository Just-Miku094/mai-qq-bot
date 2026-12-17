import {check} from '../foundation.mjs';

// Only the composition root may supply extra names. Never learn them from
// a group message, a model answer or the contents of another conversation.
const gap=/^[\s._·・。‐‑‒–—―−-]$/u;
const word=/^[\p{Script=Latin}\p{N}]$/u;
const letter=/^[\p{L}\p{N}]$/u;
const hidden=/^[\p{Cf}\u034f\ufe00-\ufe0f]$/u;
const fold=s=>[...s.normalize('NFKC').toLowerCase()].filter(c=>!hidden.test(c)&&!gap.test(c));

export function ownerNames(input=[]) {
  const valid=Array.isArray(input)&&input.length<=32;
  check(valid,'Invalid local address list');
  const result=[];
  for(const value of input){
    check(typeof value==='string'&&value.length<=96&&!/[\p{Cc}\p{Cf}]/u.test(value),'Invalid local address');
    const name=value.normalize('NFKC').trim();
    const key=fold(name);
    check(key.length>=2&&[...name].length<=48&&key.some(c=>/\p{L}/u.test(c))&&
      !/[〔〕<>@:/\\]|\d{5}/u.test(name),'Invalid local address');
    result.push(name);
  }
  return Object.freeze([...new Set(result)]);
}

// Match bounded keys over folded characters, then replace whole spans in the
// original line. Nested alternatives in user-generated regexes are avoided.
export function addressMask(names,alias) {
  const root=new Map();
  for(const name of names){
    const key=fold(name);
    if(!key.length||key.length>50)continue;
    let node=root;
    for(const c of key){
      if(!node.has(c))node.set(c,new Map());
      node=node.get(c);
    }
    node.end=true;
  }
  function mask(line){
    if(!root.size)return line;
    const chars=[...line],keys=chars.map(c=>c.normalize('NFKC').toLowerCase());
    let out='',from=0;
    for(let start=0;start<keys.length;start++){
      if(!root.has(keys[start]))continue;
      let node=root,last=-1,count=0;
      for(let j=start;j<keys.length;j++){
        const c=keys[j];
        if(hidden.test(c)||gap.test(c))continue;
        node=node.get(c);
        if(!node)break;
        count++;
        if(!node.end)continue;
        const left=keys[start-1]??'',right=keys[j+1]??'';
        if(count===1&&(letter.test(left)||letter.test(right)))continue;
        if((word.test(keys[start])&&word.test(left))||(word.test(c)&&word.test(right)))continue;
        last=j;
      }
      if(last<0)continue;
      out+=chars.slice(from,start).join('')+alias;
      start=last;
      from=last+1;
    }
    return from?out+chars.slice(from).join(''):line;
  }
  return line=>mask(line)
    .replace(/(?:ご主人様|小?主人(?:大人)?|饲主|マスター|ダーリン|\bdarling\b)/giu,alias)
    .replace(/(^|[\s,，。!！?？~～、：:「“"'（(【『])(?:妈妈|妈咪|麻麻|親愛的|亲爱的|ママ)(?=[,，。!！?？~～、\s」”"'）)】』]|[你您听来看说呀啊]|$)/gu,'$1'+alias)
    .replace(/(?:某人){2,}/gu,alias);
}
