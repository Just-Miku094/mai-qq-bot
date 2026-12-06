// 私密日记本与虚拟小窝联动插件 v2.0.0（基于统一 sdk.mjs）
import { PluginError, isMainEntry, startPluginServer } from './sdk.mjs';

export const KEY_INDEX = 'days';
export const KEY_WISH = 'dorm_wish';
export const MAX_DAYS = 180;
export const MAX_PER_DAY = 40;
export const SHORT_DEDUP_MIN_SUBSTR = 8;

export const ACTIVITY_LABELS = Object.freeze({
  honey_treat: '往松饼和红茶里倒满蜂蜜吃甜点',
  storybook: '靠在床边安静翻几页睡前故事书',
  draw: '坐在书桌前安静翻几页闲书、看看屏幕',
  morning_stretch: '坐在桌边揉着惺忪睡眼喝温牛奶',
  night_candy: '拆一根草莓棒棒糖边含着边发呆',
  cushion_nap: '抱着大靠垫半眯着眼小憩',
  anime_game: '盘腿窝在沙发里看番打游戏',
  window_gaze: '托着腮在窗边看流云与樱花瓣',
  music_hum: '戴着耳机轻轻哼歌晃脚丫',
  deep_sleep: '窝在被窝里熟睡'
});

export const VALID_ACTIVITIES = new Set(Object.keys(ACTIVITY_LABELS));

export function zonedDay(nowMs = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(nowMs));
}

export function normForDedup(s) {
  return String(s || '')
    .replace(/[\s，。！？、~～…,.!?;；:："'“”‘’]/g, '')
    .toLowerCase();
}

export function isSameDayDuplicate(list, incomingText) {
  const incomingNorm = normForDedup(incomingText);
  if (!incomingNorm) return false;
  return list.some((item) => {
    const prev = normForDedup(item?.text);
    if (!prev) return false;
    if (prev === incomingNorm) return true;
    // Adaptive containment: only trigger substring dedup when BOTH entries have >= 8 chars
    if (incomingNorm.length >= SHORT_DEDUP_MIN_SUBSTR && prev.length >= SHORT_DEDUP_MIN_SUBSTR) {
      return prev.includes(incomingNorm) || incomingNorm.includes(prev);
    }
    return false;
  });
}

export function createTools(host, { now = () => Date.now() } = {}) {
  async function readDays() {
    const days = await host.storageGet(KEY_INDEX);
    return Array.isArray(days) ? days.filter((d) => typeof d === 'string') : [];
  }

  async function readDay(day) {
    const list = await host.storageGet(`d:${day}`);
    return Array.isArray(list) ? list : [];
  }

  async function writeEntry(text, mood, tag) {
    const nowMs = now();
    const day = zonedDay(nowMs);
    const list = await readDay(day);
    if (isSameDayDuplicate(list, text)) {
      return { day, count: list.length, deduplicated: true };
    }
    const entry = {
      t: new Date(nowMs).toISOString(),
      text,
      mood: mood || '',
      ...(tag ? { tag } : {})
    };
    const next = list.concat(entry).slice(-MAX_PER_DAY);
    await host.storageSet(`d:${day}`, next);

    const days = await readDays();
    if (!days.includes(day)) {
      const merged = days.concat(day);
      await host.storageSet(KEY_INDEX, merged.slice(-MAX_DAYS));
      for (const stale of merged.slice(0, Math.max(0, merged.length - MAX_DAYS))) {
        await host.storageSet(`d:${stale}`, null);
      }
    }
    return { day, count: next.length, deduplicated: false };
  }

  async function readRecent({ limit = 5, query = '', dayFilter = '', tagFilter = '' } = {}) {
    const kw = String(query || '').trim().toLowerCase();
    const targetDay = String(dayFilter || '').trim();
    const targetTag = String(tagFilter || '').trim().toLowerCase();
    const days = targetDay ? [targetDay] : (await readDays()).slice().reverse();
    const out = [];
    for (const day of days) {
      const list = await readDay(day);
      for (let i = list.length - 1; i >= 0 && out.length < limit; i -= 1) {
        const item = list[i] || {};
        const row = {
          day,
          at: item.t || '',
          text: item.text || '',
          mood: item.mood || '',
          ...(item.tag ? { tag: item.tag } : {})
        };
        if (targetTag && String(row.tag || '').trim().toLowerCase() !== targetTag) {
          continue;
        }
        if (kw) {
          const hay = `${row.text} ${row.mood} ${row.tag || ''}`.toLowerCase();
          if (!hay.includes(kw)) continue;
        }
        out.push(row);
      }
      if (out.length >= limit) break;
    }
    return out;
  }

  return {
    diary_write: async (args) => {
      const text = String(args?.text ?? '').trim();
      if (!text) throw new PluginError('E_ARGS', 'text 不能为空');
      if (text.length > 400) throw new PluginError('E_TOO_LONG', '一条日记最多 400 字，挑最想记的那件事写');
      const mood = String(args?.mood ?? '').trim().slice(0, 20);
      const tag = String(args?.tag ?? '').trim().slice(0, 16);
      const r = await writeEntry(text, mood, tag);
      await host.log(
        'info',
        r.deduplicated
          ? `今日已有相似日记，跳过重复写入：${r.day}`
          : `写了日记：${r.day} 当天第 ${r.count} 条${mood ? ` [${mood}]` : ''}`
      );
      return { ok: true, deduplicated: r.deduplicated, day: r.day, todayCount: r.count };
    },
    diary_recent: async (args) => {
      const limit = Math.min(Math.max(Number(args?.limit) || 5, 1), 20);
      const query = String(args?.query ?? '').trim().slice(0, 40);
      const tagFilter = String(args?.tag ?? '').trim().slice(0, 16);
      const rawDay = String(args?.day ?? '').trim();
      const dayFilter = /^\d{4}-\d{2}-\d{2}$/.test(rawDay) ? rawDay : '';
      const today = zonedDay(now());
      const todayList = await readDay(today);
      const items = await readRecent({ limit, query, dayFilter, tagFilter });
      return { today, todayCount: todayList.length, count: items.length, items };
    },
    dorm_shift: async (args) => {
      const activity = String(args?.activity ?? '').trim();
      if (!VALID_ACTIVITIES.has(activity)) {
        throw new PluginError('E_ARGS', `activity 必须是以下之一：${[...VALID_ACTIVITIES].join(', ')}`);
      }
      const note = String(args?.note ?? '').trim().slice(0, 36);
      const wish = { activity, note, at: now() };
      await host.storageSet(KEY_WISH, wish);
      await host.log('info', `切换小房间状态意愿：${ACTIVITY_LABELS[activity]}${note ? `（${note}）` : ''}`);
      return { ok: true, activity, label: ACTIVITY_LABELS[activity] };
    }
  };
}

if (isMainEntry(import.meta.url)) {
  startPluginServer({ tools: (host) => createTools(host) });
}
