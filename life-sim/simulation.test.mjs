import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activities, subActivities, createState, advance, LifeStore } from './simulation.mjs';

test('createState and zone invariants', () => {
  const s = createState(1794900000000);
  assert.ok(activities[s.activity]);
  assert.ok(subActivities[s.subActivity]);
  assert.equal(subActivities[s.subActivity].zone, s.activity);
});

test('legacy state migration without subActivity or lastWishAt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesim-test-'));
  const file = path.join(dir, 'state.json');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    activity: 'desk',
    startedAt: now - 600000,
    endsAt: now + 600000,
    updatedAt: now - 60000,
    energy: 70,
    mood: 80,
    hunger: 30,
    cleanliness: 85,
    paused: false,
    events: [{ at: now - 600000, label: '旧版记录' }]
  }));
  const store = new LifeStore(file);
  const snap = store.snapshot();
  assert.equal(snap.activity, 'desk');
  assert.equal(snap.subActivity, 'draw');
  assert.ok(snap.activityTitle.length > 0);
  assert.ok(snap.moodTag.length > 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('advance across hours and shift subActivity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesim-shift-'));
  const file = path.join(dir, 'state.json');
  const store = new LifeStore(file);
  const t0 = store.state.updatedAt;
  const advanced = advance(store.state, t0 + 6 * 3600000);
  assert.ok(['sleep', 'desk', 'rest'].includes(advanced.activity));
  assert.ok(subActivities[advanced.subActivity]);

  const snap = store.shift('honey_treat', '淋满蜂蜜', t0 + 60000, t0 + 50000);
  assert.equal(snap.subActivity, 'honey_treat');
  assert.equal(snap.activity, 'desk');
  assert.equal(store.state.lastWishAt, t0 + 50000);
  assert.ok(snap.events.at(-1).label.includes('淋满蜂蜜'));
  fs.rmSync(dir, { recursive: true, force: true });
});
