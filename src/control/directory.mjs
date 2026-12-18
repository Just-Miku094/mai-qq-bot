import {id,compact,check} from '../foundation.mjs';
import {oneBotIdentity} from '../ports/index.mjs';
import {transport,credential} from '../ports/transport.mjs';

// Name lookups go to the already configured local protocol. No chat contents,
// directory exports or user-selected destinations are passed to the protocol.
export function directoryReader({selfId,onebot,fetchImpl}){
  const identify=oneBotIdentity(onebot,fetchImpl,selfId);
  const post=transport(fetchImpl);
  const token=credential(onebot.token,'onebot');
  const load=async path=>{
    const answer=await post('onebot',onebot.baseUrl.replace(/\/$/,'')+path,{authorization:'Bearer '+token},{},
      {timeout:3400,maxBytes:2*1024*1024});
    check(answer.status==='ok'&&answer.retcode===0&&Array.isArray(answer.data)&&answer.data.length<=12000,
      'Directory unavailable');
    return answer.data;
  };
  return async eligible=>{
    const health=await identify();
    check(health.online===true,'Account offline');
    const [groups,friends]=await Promise.all([load('/get_group_list'),load('/get_friend_list')]);
    const out={groups:new Map(),friends:new Map()};
    for(const g of groups){
      const number=id(g?.group_id);
      if(number&&eligible.has('group:'+number)&&typeof g.group_name==='string')
        out.groups.set(number,compact(g.group_name,64));
    }
    for(const f of friends){
      const number=id(f?.user_id);
      if(number&&eligible.has('private:'+number)){
        const name=[f.remark,f.nickname].find(x=>typeof x==='string'&&x.trim());
        if(name)out.friends.set(number,compact(name,64));
      }
    }
    return out;
  };
}
