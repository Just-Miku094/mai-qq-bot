import assert from 'node:assert/strict';import {createState,advance} from './simulation.mjs';
const t=Date.parse('2026-11-16T04:00:00Z');let s=createState(t);const a=advance(s,t+3600000);assert(a.updatedAt===t+3600000);assert(a.events.length>1);assert.deepEqual(advance(s,t+3600000),a);
s.paused=true;const b=advance(s,t+3600000);assert.equal(b.energy,s.energy);assert.equal(b.endsAt-s.endsAt,3600000);
const c=advance(createState(t),t+180*86400000);assert(c.events.length<=24);assert(c.energy>=0&&c.energy<=100);assert(c.hunger>=0&&c.hunger<=100);assert.equal(c.updatedAt,t+180*86400000);
console.log('PASS deterministic advancement, pause, offline bound, state limits');
