import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceCabin, createEnoshimaWeather } from '../src/life/index.mjs';

const MINUTE=60_000, HOUR=60*MINUTE, DAY=24*HOUR;
const noon=Date.parse('2026-05-21T12:00:00+09:00');
const synthetic=(at=noon,updates={})=>({
  at, started:at-10*MINUTE, ends:at+30*MINUTE, activity:'read', energy:70, hunger:23,
  cleanliness:87, mood:63, paused:false, events:8, ...updates
});
const sunny=(at=noon,updates={})=>({
  at, status:'fresh', code:1, temperature:20, wind:2.7, isDay:true, ...updates
});
const apiData=(at=noon,updates={})=>({
  current:{time:Math.floor(at/1000),temperature_2m:20,weather_code:1,wind_speed_10m:2.7,is_day:1,...updates},
  current_units:{temperature_2m:'°C',wind_speed_10m:'m/s'}
});

test('cabin migrates the four meters and active schedule without touching the input',()=>{
  const prior=Object.freeze(synthetic());
  const options=Object.freeze({now:noon+10*MINUTE,seed:12,weather:Object.freeze(sunny())});
  const {state,events}=advanceCabin(prior,options);
  assert.equal(state.activity,'read');
  assert.equal(state.started,prior.started);
  assert.equal(state.ends,prior.ends);
  assert.equal(state.events,prior.events);
  assert.deepEqual(events,[]);
  assert.ok(state.energy<prior.energy && state.hunger>prior.hunger);
  assert.ok(state.cleanliness<prior.cleanliness && state.mood>prior.mood);
  assert.deepEqual(state.weather,options.weather);
  assert.deepEqual(advanceCabin(prior,options),{state,events});
});

test('cabin rejects backward clock movement and same-instant event replays',()=>{
  const {state}=advanceCabin(null,{now:noon,weather:sunny()});
  for (const now of [noon,noon-HOUR]) {
    assert.deepEqual(advanceCabin(state,{now,weather:sunny(now,{code:95})}),{state,events:[]});
  }
  const first=advanceCabin(null,{now:0});
  assert.deepEqual(advanceCabin(first.state,{now:0}),{state:first.state,events:[]});
});

test('paused cabin does not accumulate missed meals or spend energy',()=>{
  const prior=synthetic(noon,{paused:true});
  const {state,events}=advanceCabin(prior,{now:noon+45*DAY});
  assert.deepEqual(events,[]);
  for (const k of ['energy','hunger','mood','cleanliness','activity','events']) assert.equal(state[k],prior[k]);
  assert.equal(state.ends-state.at,prior.ends-prior.at);
  const resumed=advanceCabin({...state,paused:false},{now:state.at+MINUTE});
  assert.equal(resumed.events.length,0);
  assert.ok(resumed.state.energy<state.energy);
});

test('Tokyo clock controls sleep and daylight regardless of the process timezone',()=>{
  const night=Date.parse('2026-05-21T14:59:00Z');
  const start=advanceCabin(null,{now:night}).state;
  assert.equal(start.phase,'night');
  assert.equal(start.daylight,false);
  assert.equal(start.activity,'sleep');
  const sleep=advanceCabin(start,{now:night+HOUR}).state;
  assert.ok(sleep.energy>start.energy && sleep.hunger>start.hunger);
  const morning=advanceCabin(sleep,{now:night+9*HOUR}).state;
  assert.equal(morning.phase,'morning');
  assert.notEqual(morning.activity,'sleep');
  assert.equal(morning.daylight,true);
  assert.equal(advanceCabin(null,{now:noon}).state.phase,'afternoon');
  assert.equal(advanceCabin(null,{now:noon+6*HOUR}).state.phase,'evening');
});

test('cooking takes time, eating reduces hunger, washing and resting restore distinct meters',()=>{
  const prior=synthetic(noon,{ends:noon,hunger:64});
  const cooking=advanceCabin(prior,{now:noon+MINUTE}).state;
  assert.equal(cooking.activity,'cook');
  assert.ok(cooking.hunger>prior.hunger);
  const meal=advanceCabin(cooking,{now:cooking.ends}).state;
  assert.equal(meal.activity,'dinner');
  const after=advanceCabin(meal,{now:meal.ends}).state;
  assert.ok(after.hunger<prior.hunger-30);
  for (const [key,activity] of [['cleanliness','bath'],['energy','rest']]) {
    const low=synthetic(noon,{ends:noon,[key]:7});
    const s=advanceCabin(low,{now:noon+15*MINUTE}).state;
    assert.equal(s.activity,activity);
    assert.ok(s[key]>low[key]);
  }
});

test('hunger and fatigue interrupt even an imported long activity',()=>{
  for (const [key,value,activity] of [['hunger',95,'dinner'],['energy',2,'rest']]) {
    const old=synthetic(noon,{ends:noon+9*HOUR,[key]:value});
    const s=advanceCabin(old,{now:noon+MINUTE}).state;
    assert.equal(s.activity,activity);
    assert.equal(s.started,noon);
  }
});

test('critical thresholds are independent of polling time, even between five-minute ticks',()=>{
  for (const update of [{energy:12.08},{hunger:79.77}]) {
    const old=synthetic(noon,update);
    const expected=advanceCabin(old,{now:noon+10*MINUTE});
    const read=advanceCabin(old,{now:noon+3*MINUTE+1200});
    const actual=advanceCabin(read.state,{now:noon+10*MINUTE});
    assert.deepEqual(expected.state,actual.state);
    assert.deepEqual(expected.events,[...read.events,...actual.events]);
    assert.equal(read.events.length,1);
  }
});

test('meteorological inputs interrupt a walk at their own timestamp, never beforehand',()=>{
  const old=synthetic(noon,{weather:sunny(),activity:'walk'});
  const now=noon+10*MINUTE;
  const clear=advanceCabin(old,{now});
  assert.equal(clear.state.activity,'walk');
  for (const change of [{code:61},{code:95},{wind:15},{temperature:36},{isDay:false},{status:'stale'}]) {
    const weather=sunny(noon+7*MINUTE,change);
    const {state,events}=advanceCabin(old,{now,weather});
    assert.ok(!['walk','outside','balcony'].includes(state.activity));
    assert.equal(events[0].at,weather.at);
    assert.equal(state.started,weather.at);
  }
});

test('weather cannot pass arbitrary data through to the cabin or be treated as fresh forever',()=>{
  const prior=synthetic(noon,{weather:sunny(noon,{extra:'discard'})});
  const fresh=advanceCabin(prior,{now:noon+MINUTE}).state;
  assert.deepEqual(fresh.weather,sunny());
  const stale=advanceCabin(fresh,{now:noon+HOUR}).state;
  assert.equal(stale.weather.status,'stale');
  const expired=advanceCabin(stale,{now:noon+3*HOUR}).state;
  assert.equal(expired.weather.status,'unavailable');
  assert.equal(expired.weather.temperature,null);
  const future=advanceCabin(null,{now:noon,weather:sunny(noon+HOUR)}).state;
  assert.equal(future.weather.status,'unavailable');
});

test('a failed refresh never rewrites the timeline of the original sample',()=>{
  const prior=synthetic(noon,{weather:sunny(),activity:'walk'});
  const now=noon+5*MINUTE;
  const {state,events}=advanceCabin(prior,{now,weather:sunny(noon,{status:'stale'})});
  assert.equal(state.weather.status,'stale');
  assert.equal(events[0].at,now);
  assert.equal(state.started,now);
});

test('seeded daily rhythms are reproducible through uneven reads and JSON checkpoints',()=>{
  const wake=new Set();
  for (const seed of [1,2,3,4,'blue']) {
    const start=advanceCabin(null,{now:noon-12*HOUR,seed}).state;
    wake.add(start.ends);
    const now=start.at+DAY;
    const expected=advanceCabin(start,{now,seed});
    let current=start;
    const timeline=[];
    while (current.at<now) {
      const t=Math.min(now,current.at+19*MINUTE+1234);
      const result=advanceCabin(JSON.parse(JSON.stringify(current)),{now:t,seed});
      timeline.push(...result.events);
      current=result.state;
    }
    assert.deepEqual(current,expected.state);
    assert.deepEqual(timeline,expected.events);
    assert.equal(current.events,start.events+timeline.length);
    assert.ok(timeline.filter(e=>e.activity==='dinner').length>=2);
  }
  assert.ok(wake.size>1);
});

test('years offline produce just one summary and bounded healthy meters',()=>{
  const old=synthetic(noon,{energy:-20,hunger:180,cleanliness:NaN,mood:Infinity});
  const now=noon+10*365*DAY;
  const {state,events}=advanceCabin(old,{now});
  assert.deepEqual(events,[{at:now,kind:'catchup',activity:state.activity}]);
  assert.equal(state.events,old.events+1);
  assert.ok(state.started>=now-DAY && state.started<=now && state.ends>now);
  for (const key of ['energy','mood','hunger','cleanliness']) assert.ok(state[key]>=0 && state[key]<=100);
  assert.deepEqual(advanceCabin(state,{now}),{state,events:[]});
});

test('malformed legacy state is sanitized, invalid time or seed rejected',()=>{
  const old=synthetic(noon,{activity:'__proto__',hunger:-40,mood:101,ends:Infinity,events:-1});
  const {state}=advanceCabin(old,{now:noon});
  assert.equal(state.activity,'desk');
  assert.equal(state.hunger,0);
  assert.equal(state.mood,100);
  assert.equal(state.events,0);
  for (const now of [NaN,-1,0.5,Infinity,undefined]) assert.throws(()=>advanceCabin(old,{now}),RangeError);
  assert.throws(()=>advanceCabin(old,{now:noon,seed:{}}),TypeError);
});

test('weather is opt-in and uses a fixed Enoshima request with 30-minute single-flight cache',async()=>{
  assert.equal((await createEnoshimaWeather()()).status,'unavailable');
  const calls=[];
  let at=noon;
  const get=createEnoshimaWeather({now:()=>at,fetchImpl:async (url,options)=>{
    calls.push({url:new URL(url),options});
    return Response.json(apiData(at));
  }});
  assert.equal(calls.length,0);
  const values=await Promise.all([get(),get(),get()]);
  assert.equal(calls.length,1);
  assert.deepEqual(values,[sunny(),sunny(),sunny()]);
  assert.ok(Object.isFrozen(values[0]));
  const {url,options}=calls[0];
  assert.equal(url.origin+url.pathname,'https://api.open-meteo.com/v1/forecast');
  assert.equal(url.searchParams.get('timezone'),'Asia/Tokyo');
  assert.equal(url.searchParams.get('latitude'),'35.30');
  assert.equal(url.searchParams.get('longitude'),'139.48');
  assert.equal(url.searchParams.get('wind_speed_unit'),'ms');
  assert.equal(url.searchParams.get('timeformat'),'unixtime');
  assert.equal(options.redirect,'error');
  assert.equal(options.credentials,'omit');
  at+=29*MINUTE;
  assert.deepEqual(await get(),sunny());
  assert.equal(calls.length,1);
  at+=MINUTE;
  assert.deepEqual(await get(),sunny(at));
  assert.equal(calls.length,2);
});

test('weather failure degrades a previous sample, respects retry-after and then expires it',async()=>{
  let at=noon,calls=0;
  const get=createEnoshimaWeather({now:()=>at,fetchImpl:async ()=>{
    calls++;
    if (calls===1) return Response.json(apiData());
    if (calls===2) return new Response(null,{status:429,headers:{'retry-after':'7200'}});
    throw new Error('network diagnostic that should never be persisted');
  }});
  assert.equal((await get()).status,'fresh');
  at+=30*MINUTE;
  assert.deepEqual(await get(),sunny(noon,{status:'stale'}));
  at+=HOUR;
  assert.equal((await get()).status,'stale');
  assert.equal(calls,2);
  at+=90*MINUTE;
  assert.equal((await get()).status,'unavailable');
  assert.equal(calls,3);
  assert.equal((await get()).temperature,null);
  assert.equal(calls,3);
});

test('weather aborts an unresponsive request without retrying or retaining diagnostics',async()=>{
  let signal, calls=0;
  const get=createEnoshimaWeather({now:()=>noon,timeoutMs:10,fetchImpl:(_url,opts)=>{
    calls++;
    signal=opts.signal;
    return new Promise(()=>{});
  }});
  assert.equal((await get()).status,'unavailable');
  assert.ok(signal.aborted);
  await get();
  assert.equal(calls,1);
});

test('weather rejects wrong units, malformed, oversized, future, old and out-of-range data',async()=>{
  const responses=[
    Response.json({...apiData(),current_units:{}}), Response.json(apiData(noon+HOUR)),
    Response.json(apiData(noon-5*HOUR)),Response.json(apiData(noon,{weather_code:28})),
    Response.json(apiData(noon,{temperature_2m:null})),Response.json(apiData(noon,{is_day:5})),
    Response.json(apiData(noon,{wind_speed_10m:-1})), Response.json({...apiData(),other:'x'.repeat(20_000)}),
    new Response('not JSON',{headers:{'content-type':'application/json'}}), new Response('html'),
    new Response(null,{status:302})
  ];
  for (const response of responses) {
    const get=createEnoshimaWeather({now:()=>noon,fetchImpl:async()=>response});
    assert.equal((await get()).status,'unavailable');
  }
});
