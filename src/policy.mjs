import { id, bounded, list, object, scope, fingerprint, masked } from './foundation.mjs';

export const defaults = Object.freeze({
  name:'QQ Bot', owner:'', alias:'某人', wake:32, cooldown:90_000, carry:120_000,
  speechHour:80, speechRoom:24, collectHour:3, collectRoom:1, collectDay:6, minSightings:2,
  speech:false, collect:false, merge:false,poke:true, groupAllow:[], privateAllow:[], groupDeny:[], privateDeny:[],
  blocked:[], openGroups:false, openPrivate:false, proactive:false
});
export function policy(raw) {
  const x=object(raw);
  const p={...defaults};
  for (const k of ['blocked','groupAllow','privateAllow','groupDeny','privateDeny']) {
    p[k]=[...new Set(list(x[k]).map(id).filter(Boolean))];
  }
  for (const k of ['openGroups','openPrivate','speech','collect','proactive','merge']) p[k]=x[k]===true;
  p.poke=x.poke!==false;
  for (const k of ['wake','cooldown','speechHour','speechRoom','collectHour','collectRoom','collectDay','carry','minSightings']) {
    p[k]=Math.floor(bounded(x[k],0,k==='wake'?100:86_400_000,p[k]));
  }
  p.owner=id(x.owner);
  if(typeof x.name==='string' && x.name.trim()) p.name=x.name.trim().slice(0,48);
  return p;
}
export function permitted(p,room,person) {
  const s=scope(room);
  if(!s || typeof person!=='string' || !id(person) || p.blocked.includes(person) || p.privateDeny.includes(person)) return false;
  if(s.kind==='group') return !p.groupDeny.includes(s.id) &&
    (p.groupAllow.includes(s.id) || (p.openGroups && !p.groupAllow.length));
  return person===s.id && (p.owner===person || p.privateAllow.includes(person) || (p.openPrivate && !p.privateAllow.length));
}
export const roll = seed => parseInt(fingerprint(seed).slice(0,8),16) / 2**32;
export function decide(p, event, {periods=[],previous=null,quiet=false,random=roll(event.key)}={}) {
  const yes=reason=>({reply:true,reason});
  const no=reason=>({reply:false,reason});
  if(event.mine) return no('self');
  if(!permitted(p,event.room,event.sender))return no('access');
  if(masked(event.at,periods)||event.hidden) return no('excluded');
  if(quiet || !['message','poke'].includes(event.kind))return no('quiet');
  if(event.kind==='poke'&&!p.poke)return no('poke-off');
  if(event.direct) return yes('private');
  if(event.mention || event.repliesToMe) return yes('addressed');
  if(previous && previous.person===event.sender && previous.room===event.room
    && event.at>=previous.at && event.at-previous.at<=p.carry) return yes('follow-up');
  return random*100<p.wake?yes('sample'):no('listen');
}
