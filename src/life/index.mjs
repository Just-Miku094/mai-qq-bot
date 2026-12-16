import { DAY, HOUR, JAPAN } from '../foundation.mjs';
import { weatherAt } from './weather.mjs';
export { createEnoshimaWeather } from './weather.mjs';

const MINUTE = 60_000;
const STEP = 5 * MINUTE;
const SCALE = HOUR*10;
const MAX_TIME = 8_640_000_000_000_000 - 3*DAY;
const timestamp = t => Number.isSafeInteger(t) && t >= 0 && t <= MAX_TIME;
// An undated import has zero in every timestamp field.
const dated = p => timestamp(p?.at) && (p.at>0 || p.ends>0 || typeof p.phase==='string');
const clip = x => Math.min(100, Math.max(x,0));
const meter = (x,fallback) => Number.isFinite(x) ? clip(x) : fallback;
const outside = new Set(['walk','outside','balcony']);
const needs = ['energy','hunger','cleanliness'];

// Hourly changes, in tenths of a point. A lower hunger value means fuller.
// Meal preparation and eating are separate activities.
const rates = {
  sleep:[110,23,-6], rest:[200,48,-9], sofa:[28,55,-9],
  bath:[-20,60,1440], cook:[-53,78,-30], dinner:[23,-1440,-12],
  desk:[-51,67,-17], study:[-57,70,-17], read:[-39,61,-14],
  game:[-52,65,-15], music:[-34,60,-13], window:[-32,58,-14],
  walk:[-105,100,-44], outside:[-86,85,-40], balcony:[-45,63,-18]
};

// Stateless choices mean that extra reads never consume a random draw.
function pick(seed, label, count) {
  let hash = 2166136261;
  for (const char of seed + '/' + label) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return (hash >>> 0) % count;
}

function rhythm(at,seed) {
  const day = Math.floor((at+JAPAN)/DAY);
  const start = day*DAY-JAPAN;
  const weekend = [0,6].includes((day+4)%7);
  const shift = pick(seed,'rhythm',36) + (weekend ? 22 : 0);
  const time = minutes => start + minutes*MINUTE;
  const wake = time(390 + shift + pick(seed,'wake'+day,16));
  const bed = time(1360 + shift + pick(seed,'bed'+day,16));
  const phase = at<wake || at>=bed ? 'night' :
    at<time(720) ? 'morning' : at<time(1020) ? 'afternoon' : 'evening';
  const nextWake = at>=bed ? rhythm(start+DAY,seed).wake : wake;
  return {start,wake,bed,nextWake,phase,weekend,minute:(at-start)/MINUTE};
}

function surroundings(clock,weather) {
  // Approximate local light hours only when the provider has no fresh day flag.
  const daylight = weather.status==='fresh' ? weather.isDay : clock.minute>=360 && clock.minute<1080;
  const mild = daylight && weather.status==='fresh' && weather.code<=3 &&
    weather.wind<9 && weather.temperature>=5 && weather.temperature<=31;
  return {daylight,mild};
}

function plan(s,clock,mild,seed) {
  const {minute,phase,weekend,bed,nextWake} = clock;
  const draw = (key,n) => pick(seed, key + s.at, n);
  const choose = (activity,minutes) => [activity,Math.min(s.at+minutes*MINUTE,bed)];
  if (phase==='night') return ['sleep',nextWake];
  if (s.activity==='cook' || s.hunger>=76) return choose('dinner',19);
  const meal = minute<540 || (minute>=690 && minute<840) || (minute>=1050 && minute<1230);
  if (s.hunger>=57 || (meal && s.hunger>=32)) return choose('cook',10+draw('prep',8));
  if (s.energy<24) return choose('rest',40+draw('nap',15));
  if (s.cleanliness<38 || (minute>=1220 && s.cleanliness<75)) return choose('bath',21);
  const options = phase==='evening' ? ['read','music','sofa','game'] :
    weekend ? ['game','read','desk','music'] : ['study','desk','read','music'];
  if (mild && s.energy>=45) options.push('walk','balcony');
  else options.push('window');
  const choices = options.filter(x => x!==s.activity);
  const activity = choices[draw('task',choices.length)];
  const duration = outside.has(activity) ? 12+draw('air',25) : 28+draw('duration',47);
  return choose(activity,duration);
}

function integrate(s,until,weather) {
  // Keep increments integral in tenths of point-milliseconds even for a partial tick.
  const rate = rates[s.activity];
  for (const [i,key] of needs.entries()) {
    s[key] = clip((Math.round(s[key]*SCALE) + rate[i]*(until-s.at))/SCALE);
  }
  if (until%STEP===0) {
    const comfort = s.hunger>75 || s.energy<15 || s.cleanliness<25 ? -25 : 0;
    const leisure = ['walk','music','bath','game','dinner'].includes(s.activity) ? 9 : 0;
    const light = weather.status==='fresh' && weather.code<3 && weather.isDay ? 3 : 0;
    const target = 70 + comfort + leisure + light;
    s.mood = clip(Math.round((s.mood+(target-s.mood)/24)*1000)/1000);
  }
  s.at = until;
}

// Stop at an urgent threshold even if the next caller arrives much later.
function nextNeed(s) {
  const [energy,hunger] = rates[s.activity];
  const hungry = hunger>0 && s.hunger<80 ? Math.ceil((80*SCALE-Math.round(s.hunger*SCALE))/hunger) : Infinity;
  const tired = energy<0 && s.energy>12 ? Math.ceil((Math.round(s.energy*SCALE)-12*SCALE)/-energy) : Infinity;
  return s.at+Math.max(1,Math.min(hungry,tired));
}

function restore(previous,now) {
  const p = previous ?? {};
  const at = dated(p) ? p.at : now;
  const known = typeof p.activity==='string' && Object.hasOwn(rates,p.activity);
  const started = timestamp(p.started) && p.started<=at && at-p.started<=DAY ? p.started : at;
  const ends = known && timestamp(p.ends) && p.ends>=at && p.ends-started<=DAY ? p.ends : at;
  return {
    activity:known ? p.activity : 'desk', started, ends, at, paused:p.paused===true,
    events:Number.isSafeInteger(p.events) && p.events>0 ? p.events : 0,
    energy:meter(p.energy,75), mood:meter(p.mood,70),
    hunger:meter(p.hunger,35), cleanliness:meter(p.cleanliness,85)
  };
}

/** Advance a single cabin without I/O. Only the returned state is persistent. */
export function advanceCabin(previous,{now,weather,seed='cabin'}={}) {
  if (!timestamp(now)) throw new RangeError('Invalid cabin clock');
  if (!(typeof seed==='string' && seed.length<=256) && !Number.isSafeInteger(seed))
    throw new TypeError('Invalid cabin seed');
  const s = restore(previous,now);
  const elapsed = now-s.at;
  const unchanged = dated(previous) && elapsed<=0;
  const events = [];
  const incoming = unchanged ? null : weatherAt(weather,now);
  const old = weatherAt(previous?.weather,s.at);
  const change = incoming?.at===old.at && old.status!==incoming.status ? now : incoming?.at;
  const sample = at => incoming?.at!=null && change<=at && (old.at==null || incoming.at>=old.at)
    ? weatherAt(incoming,at) : weatherAt(old,at);
  const catchup = elapsed>DAY;
  const record = kind => events.push({kind,at:s.at,activity:s.activity});

  if (s.paused && elapsed>0) {
    s.started += elapsed;
    s.ends += elapsed;
    s.at = now;
  } else if (!s.paused && !unchanged) {
    // Replay a bounded slice after long absences, with no invented backlog.
    if (catchup) {
      s.at = s.started = s.ends = now-DAY;
      s.activity = 'desk';
    }
    for (;;) {
      const clock = rhythm(s.at,seed);
      const local = sample(s.at);
      const {mild} = surroundings(clock,local);
      const interrupted = (outside.has(s.activity) && !mild) ||
        (clock.phase==='night' && s.activity!=='sleep') ||
        (clock.phase!=='night' && s.activity==='sleep') ||
        (s.hunger>=80 && !['dinner','sleep'].includes(s.activity)) ||
        (s.energy<=12 && !['rest','sleep','cook','dinner'].includes(s.activity));
      if (s.ends<=s.at || interrupted) {
        const before = s.activity;
        [s.activity,s.ends] = plan(s,clock,mild,seed);
        s.started = s.at;
        if (!catchup && (before!==s.activity || !previous)) record('activity');
      }
      if (s.at===now) break;
      const until = Math.min(now,s.ends,nextNeed(s), (Math.floor(s.at/STEP)+1)*STEP,
        clock.phase==='night' ? clock.nextWake : clock.bed,
        change>s.at ? change : Infinity,
        local.status==='fresh' ? local.at+HOUR : Infinity);
      integrate(s,until,local);
    }
    if (catchup) record('catchup');
  }
  const clock = rhythm(s.at,seed);
  s.phase = clock.phase;
  s.weather = sample(s.at);
  s.daylight = surroundings(clock,s.weather).daylight;
  s.events = Math.min(Number.MAX_SAFE_INTEGER,s.events+events.length);
  return {state:s,events};
}
