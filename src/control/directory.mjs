import {id,compact,check,scope} from '../foundation.mjs';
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
  const names=async eligible=>{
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
  // Explicit, read-only lookup for a currently permitted group. Never accept
  // protocol paths, user IDs, membership claims or cache flags from the web.
  names.roster=async (room,permitted,signal)=>{
    const group=scope(room),number=Number(group?.id);
    check(group?.kind==='group'&&Number.isSafeInteger(number)&&String(number)===group.id&&
      typeof permitted==='function'&&permitted(),'No group access');
    const online=async()=>{
      const state=await identify(signal);
      check(state.online&&state.good===true&&permitted(),'Account unavailable');
    };
    await online();
    const result=await post('onebot',onebot.baseUrl.replace(/\/$/,'')+'/get_group_member_list',
      {authorization:'Bearer '+token},{group_id:number},{signal,timeout:4200,maxBytes:4*1024*1024});
    const data=result.data;
    check(result.status==='ok'&&result.retcode===0&&Array.isArray(data)&&data.length>0&&data.length<=12000,
      'Roster unavailable');
    const members=new Map();
    const label=x=>typeof x==='string'&&x.length<=160?x:'';
    for(const item of data){
      const person=id(item?.user_id);
      check(person&&id(item.group_id)===group.id&&!members.has(person),'Unverified membership');
      const role=['owner','admin','member'].includes(item.role)?item.role:'unknown';
      members.set(person,{person,card:label(item.card),nickname:label(item.nickname),role});
    }
    check(members.delete(id(selfId))&&permitted(),'Missing account');
    await online();
    return [...members.values()];
  };
  return names;
}
