import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { previewFiles, sharedFiles } from '../preview/catalog.mjs';

const window={};
const source=readFileSync(new URL('../preview/pulse.js',import.meta.url),'utf8');
runInNewContext(source,{window});
const {freshness,range,difference,comparison,cooldown,dayOfWeek}=window.StardustPulse;
const stamp=Date.parse('2025-12-31T15:59:45Z');
const plain=value=>JSON.parse(JSON.stringify(value));

test('the aggregate view helper is isolated from the lab and requires no browser APIs',()=>{
  assert.equal(previewFiles['pulse.js'],'text/javascript; charset=utf-8');
  assert.equal(sharedFiles['pulse.js'],undefined);
  assert(Object.isFrozen(window.StardustPulse));
  assert.deepEqual(Object.keys(window),['StardustPulse']);
});
test('a just-published snapshot can cross Beijing midnight before it is a minute old',()=>{
  const initial=freshness(stamp,stamp);
  assert.equal(initial.current,true);
  assert.equal(initial.old,false);
  assert.equal(initial.next,15000);
  const next=freshness(stamp,stamp+15000);
  assert.equal(next.current,false);
  assert.equal(next.old,true);
  assert.equal(next.age,'刚刚');
  assert.equal(next.next,45000);
  assert.equal(dayOfWeek('2026-01-01'),'四');
  assert.equal(dayOfWeek('2024-02-29'),'四');
});
test('elapsed time is independent of the device time zone and flags substantial clock skew',()=>{
  const morning=stamp+15000;
  const age=delta=>freshness(morning,morning+delta);
  assert.equal(age(59_999).age,'刚刚');
  assert.equal(age(60_000).age,'1 分钟前');
  assert.equal(age(60*60_000).age,'1 小时前');
  assert.equal(age(6*3600_000-1).old,false);
  assert.equal(age(6*3600_000).old,true);
  assert.equal(age(2*24*3600_000).age,'2 天前');
  assert.equal(age(-90_000).age,'请核对时钟');
  assert.equal(age(-90_000).old,true);
  assert(age(-90_000).next>0&&age(-90_000).next<=60_000);
});
test('summary ranges and daily comparisons skip incomplete or missing days',()=>{
  const days=[{inbound:25,outbound:0},{inbound:3,outbound:1},{inbound:3,outbound:1},{inbound:13,outbound:2},{inbound:2,outbound:0}];
  assert.deepEqual(plain(range(days,'all')),[]);
  assert.deepEqual(plain(range(days,'week')),days);
  assert.deepEqual(plain(range(days,'latest')),days.slice(-1));
  assert.deepEqual(plain(range(days,'previous')),days.slice(-2,-1));
  assert.deepEqual(plain(range([],'latest')),[]);
  assert.equal(comparison(days,0),null);
  assert.equal(comparison(days,1),-21);
  assert.equal(comparison(days,2),0);
  assert.equal(comparison(days,3),11);
  assert.equal(comparison(days,4),null);
  assert.equal(comparison(days,5),null);
});
test('archive deltas include newly hidden events and do not use rolling totals',()=>{
  const prev={events:100,excluded:2,notes:10,stickers:9};
  const after={events:110,excluded:17,notes:10,stickers:11};
  assert.deepEqual(plain(difference(prev,after)),[['可见消息',-5],['记忆条目',0],['表情目录',2]]);
  assert.deepEqual(plain(difference(after,prev)),[['可见消息',5],['记忆条目',0],['表情目录',-2]]);
});
test('the publish button uses bounded waits and can resume after the page sleeps',()=>{
  let t=0;
  const wait=cooldown(()=>t);
  assert.equal(wait.left(),0);
  wait.start('10');
  t=1001;
  assert.equal(wait.left(),9);
  wait.start(1);
  assert.equal(wait.left(),9);
  t=10000;
  assert.equal(wait.left(),0);
  for(const bad of [null,'',0,-1,0.5,'wrong',10000]){
    wait.start(bad);
    assert.equal(wait.left(),60);
    t+=60000;
    assert.equal(wait.left(),0);
  }
  wait.start();
  t+=3600_000;
  assert.equal(wait.left(),0);
});
