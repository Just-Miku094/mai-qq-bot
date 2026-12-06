import fs from 'node:fs';
import path from 'node:path';

const DAY = 86400000;
const clamp = (x) => Math.max(0, Math.min(100, x));

// Keep top-level `activities` keys ('sleep' | 'desk' | 'rest') 100% compatible with 2D PNGs and 3D room navigation.
export const activities = {
  sleep: { label: '窝在被窝里熟睡', minutes: 90 },
  desk: { label: '坐在书桌前安静翻几页闲书、看看屏幕', minutes: 35 },
  rest: { label: '抱着大靠垫休息', minutes: 35 }
};

// Zero Two (02) rich daily sub-activities mapped onto the 3 physical room zones.
export const subActivities = {
  deep_sleep: {
    zone: 'sleep',
    label: '窝在被窝里熟睡',
    title: '把时间睡得柔软',
    subtitle: '淡粉色长发散在枕边，呼吸轻浅而安稳。',
    moodTag: '安睡',
    minutes: 90,
    dEnergy: 18,
    dHunger: 2,
    dMood: 1
  },
  storybook: {
    zone: 'sleep',
    label: '靠在床边安静翻几页睡前故事书',
    title: '睡前的安静书页',
    subtitle: '靠在松软的枕边随手翻两页故事书，眼皮慢慢发沉。',
    moodTag: '柔和',
    minutes: 30,
    dEnergy: 3,
    dHunger: 3,
    dMood: 4
  },
  draw: {
    zone: 'desk',
    label: '坐在书桌前安静翻几页闲书、看看屏幕',
    title: '安静的桌前时光',
    subtitle: '撑着下巴坐在书桌前，慢悠悠看看屏幕与手边的书页。',
    moodTag: '闲适',
    minutes: 35,
    dEnergy: -4,
    dHunger: 4,
    dMood: 3
  },
  morning_stretch: {
    zone: 'desk',
    label: '坐在桌边揉着惺忪睡眼喝温牛奶',
    title: '晨间的慵懒苏醒',
    subtitle: '睡眼惺忪地捧着温热的杯子小口啜饮，慢吞吞攒精神。',
    moodTag: '慵懒',
    minutes: 25,
    dEnergy: -2,
    dHunger: -8,
    dMood: 4
  },
  honey_treat: {
    zone: 'desk',
    label: '往松饼和红茶里倒满蜂蜜吃甜点',
    title: '偏爱的甜蜜时刻',
    subtitle: '毫不客气地淋上一大圈金黄蜂蜜，眼睛弯成月牙。',
    moodTag: '满足',
    minutes: 25,
    dEnergy: 6,
    dHunger: -35,
    dMood: 8
  },
  night_candy: {
    zone: 'desk',
    label: '拆一根草莓棒棒糖边含着边发呆',
    title: '偷偷拆糖时刻',
    subtitle: '嘎嘣咬碎甜甜的硬糖，晃着腿看窗外夜色。',
    moodTag: '俏皮',
    minutes: 25,
    dEnergy: 2,
    dHunger: -18,
    dMood: 6
  },
  cushion_nap: {
    zone: 'rest',
    label: '抱着大靠垫半眯着眼小憩',
    title: '在自己的小世界里',
    subtitle: '下巴埋进软乎乎的靠垫里，懒洋洋不想动弹。',
    moodTag: '松弛',
    minutes: 35,
    dEnergy: 8,
    dHunger: 3,
    dMood: 3
  },
  anime_game: {
    zone: 'rest',
    label: '盘腿窝在沙发里看番打游戏',
    title: '闲暇娱乐时光',
    subtitle: '抱紧手柄紧盯屏幕，偶尔小声吐槽一句剧情。',
    moodTag: '兴致勃勃',
    minutes: 45,
    dEnergy: -5,
    dHunger: 5,
    dMood: 6
  },
  window_gaze: {
    zone: 'rest',
    label: '托着腮在窗边看流云与樱花瓣',
    title: '安静望向窗外',
    subtitle: '微风拂起一缕粉发，安安静静看着远处的天空发呆。',
    moodTag: '澄澈',
    minutes: 30,
    dEnergy: 3,
    dHunger: 3,
    dMood: 4
  },
  music_hum: {
    zone: 'rest',
    label: '戴着耳机轻轻哼歌晃脚丫',
    title: '微哑轻柔的哼唱',
    subtitle: '顺着耳机里的旋律轻轻点着脚尖，心情很轻快。',
    moodTag: '愉悦',
    minutes: 30,
    dEnergy: 2,
    dHunger: 4,
    dMood: 5
  }
};

const DEFAULT_SUB_BY_ZONE = {
  sleep: 'deep_sleep',
  desk: 'draw',
  rest: 'cushion_nap'
};

const MEAL_EVENTS = [
  '把蜂蜜淋在热乎乎的烤肉上美美吃了一顿，收拾好桌面',
  '泡了一杯超甜的蜂蜜红茶配小蛋糕，心满意足地舔了舔嘴角',
  '拆了两颗草莓味硬糖垫垫肚子，把糖纸折成小星星收好',
  '吃完了带甜酱的午餐，拍拍手把桌面擦干净'
];

export function hourAt(t) {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    hour12: false
  }).format(t)) % 24;
}

function deterministicPick(list, seedNum, exclude) {
  const pool = list.filter((k) => k !== exclude);
  const arr = pool.length ? pool : list;
  const idx = Math.abs(Math.floor(seedNum)) % arr.length;
  return arr[idx];
}

function resolveSub(s) {
  if (s.subActivity === 'horn_care') return 'morning_stretch';
  if (s.subActivity && subActivities[s.subActivity]) return s.subActivity;
  return DEFAULT_SUB_BY_ZONE[s.activity] || 'cushion_nap';
}

export function createState(now = Date.now()) {
  return {
    version: 1,
    activity: 'rest',
    subActivity: 'cushion_nap',
    startedAt: now,
    endsAt: now + 35 * 60000,
    updatedAt: now,
    lastWishAt: 0,
    energy: 78,
    mood: 85,
    hunger: 20,
    cleanliness: 88,
    paused: false,
    events: [{ at: now, label: '搬进了属于自己的温馨小窝' }]
  };
}

function chooseNextSub(s, t) {
  const h = hourAt(t);
  const cur = resolveSub(s);
  if (h >= 0 && h < 7) return 'deep_sleep';
  if (h === 23 && s.energy < 55) return 'deep_sleep';
  if (s.energy < 22) return h >= 21 ? 'deep_sleep' : 'cushion_nap';
  if (s.hunger >= 68) return h >= 21 ? 'night_candy' : 'honey_treat';
  if (h >= 7 && h < 10) {
    return deterministicPick(['morning_stretch', 'honey_treat', 'window_gaze'], t / 60000, cur);
  }
  if (h >= 10 && h < 14) {
    return deterministicPick(['window_gaze', 'music_hum', 'honey_treat', 'cushion_nap', 'draw'], t / 60000, cur);
  }
  if (h >= 14 && h < 19) {
    return deterministicPick(['anime_game', 'cushion_nap', 'window_gaze', 'music_hum', 'draw'], t / 60000, cur);
  }
  return deterministicPick(['anime_game', 'music_hum', 'cushion_nap', 'night_candy', 'storybook'], t / 60000, cur);
}

function applyDelta(s, ms) {
  const h = ms / 3600000;
  const meta = subActivities[resolveSub(s)] || subActivities.cushion_nap;
  s.energy = clamp(s.energy + h * meta.dEnergy);
  s.hunger = clamp(s.hunger + h * meta.dHunger);
  s.mood = clamp(s.mood + h * meta.dMood);
  s.cleanliness = clamp(s.cleanliness - h * 0.25);
  if (s.cleanliness < 55 && s.activity !== 'sleep') {
    s.cleanliness = 90;
  }
}

export function advance(state, now = Date.now()) {
  const s = structuredClone(state);
  s.subActivity = resolveSub(s);
  s.activity = subActivities[s.subActivity].zone;
  if (!Number.isFinite(s.lastWishAt)) s.lastWishAt = 0;
  if (now <= s.updatedAt) return s;
  if (s.paused) {
    const delta = now - s.updatedAt;
    s.startedAt += delta;
    s.endsAt += delta;
    s.updatedAt = now;
    return s;
  }
  let t = Math.max(s.updatedAt, now - 2 * DAY);
  if (t > s.updatedAt) {
    const meta = subActivities[s.subActivity];
    s.startedAt = t;
    s.endsAt = t + meta.minutes * 60000;
    s.events.push({ at: t, label: '安静度过了一段独处时光，继续当下的小日子' });
  }
  for (let i = 0; t < now && i < 200; i += 1) {
    const end = Math.min(now, Math.max(t, s.endsAt));
    applyDelta(s, end - t);
    t = end;
    if (t >= s.endsAt) {
      if (s.hunger >= 72) {
        s.hunger = 22;
        s.mood = clamp(s.mood + 5);
        const meal = MEAL_EVENTS[Math.abs(Math.floor(t / 60000)) % MEAL_EVENTS.length];
        s.events.push({ at: t, label: meal });
      }
      const nextSub = chooseNextSub(s, t);
      const meta = subActivities[nextSub];
      s.subActivity = nextSub;
      s.activity = meta.zone;
      s.startedAt = t;
      s.endsAt = t + meta.minutes * 60000;
      s.events.push({ at: t, label: meta.label });
    }
  }
  s.updatedAt = now;
  s.events = (Array.isArray(s.events) ? s.events : []).slice(-24);
  return s;
}

export class LifeStore {
  constructor(file) {
    this.file = file;
    try {
      this.state = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (this.state.version !== 1 || !activities[this.state.activity] || !Number.isFinite(this.state.updatedAt)) {
        throw new Error('invalid life state');
      }
      if (!this.state.subActivity || !subActivities[this.state.subActivity]) {
        this.state.subActivity = DEFAULT_SUB_BY_ZONE[this.state.activity] || 'cushion_nap';
      }
      if (!Number.isFinite(this.state.lastWishAt)) this.state.lastWishAt = 0;
    } catch (e) {
      if (e.code !== 'ENOENT') {
        try {
          if (fs.existsSync(file)) fs.renameSync(file, `${file}.broken-${Date.now()}`);
        } catch { /* ignore backup error */ }
        console.error('[life-sim] corrupt state.json backed up, reinitializing:', e?.message || e);
      }
      this.state = createState();
    }
    this.refresh();
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const t = `${this.file}.tmp`;
    fs.writeFileSync(t, JSON.stringify(this.state), { mode: 0o600 });
    fs.renameSync(t, this.file);
  }

  refresh(now = Date.now()) {
    this.state = advance(this.state, now);
    this.save();
    return this.snapshot();
  }

  shift(subKey, note = '', now = Date.now(), wishAt = 0) {
    const meta = subActivities[subKey];
    if (!meta) throw new Error(`unknown subActivity: ${subKey}`);
    this.state = advance(this.state, now);
    this.state.subActivity = subKey;
    this.state.activity = meta.zone;
    this.state.startedAt = now;
    this.state.endsAt = now + meta.minutes * 60000;
    if (wishAt > 0) this.state.lastWishAt = wishAt;
    if (subKey === 'honey_treat' || subKey === 'night_candy') {
      this.state.hunger = clamp(this.state.hunger - 25);
      this.state.mood = clamp(this.state.mood + 6);
    }
    const cleanNote = String(note || '').trim().slice(0, 36);
    const eventText = cleanNote ? `${meta.label}（${cleanNote}）` : meta.label;
    this.state.events.push({ at: now, label: eventText });
    this.state.events = this.state.events.slice(-24);
    this.state.updatedAt = now;
    this.save();
    return this.snapshot();
  }

  snapshot() {
    const s = this.state;
    const subKey = resolveSub(s);
    const meta = subActivities[subKey] || subActivities.cushion_nap;
    const h = hourAt(s.updatedAt);
    return {
      ...s,
      subActivity: subKey,
      activity: meta.zone,
      activityLabel: meta.label,
      activityTitle: meta.title,
      activitySubtitle: meta.subtitle,
      moodTag: meta.moodTag,
      remainingMs: Math.max(0, s.endsAt - s.updatedAt),
      period: h >= 7 && h < 19 ? 'day' : 'night',
      energy: Math.round(s.energy),
      mood: Math.round(s.mood),
      hunger: Math.round(s.hunger),
      cleanliness: Math.round(s.cleanliness)
    };
  }

  pause(value) {
    this.refresh();
    this.state.paused = value;
    this.save();
    return this.snapshot();
  }
}
