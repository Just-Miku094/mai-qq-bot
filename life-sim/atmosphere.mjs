import fs from 'node:fs';
import path from 'node:path';

const hourMs = 3600000;
const skies = new Map([
  ['clear', ['晴', 1]], ['cloudy', ['多云', 0.72]], ['overcast', ['阴', 0.48]],
  ['rain', ['雨', 0.36]], ['fog', ['雾', 0.45]], ['snow', ['雪', 0.68]]
]);
const topics = [
  [/音乐|听歌|旋律|唱歌/, '音乐'], [/番剧|动漫|动画/, '动画'], [/游戏|手柄/, '游戏'],
  [/猫|小狗|毛茸茸/, '小动物'], [/晚霞|落日|海边|天空/, '风景'], [/蛋糕|奶茶|吃饭/, '美食']
];

function recent(ts, now, hours) {
  return Number.isFinite(ts) && ts > now - hours * hourMs && ts <= now;
}

// 只输出固定标签和时间。原文、用户标识、会话键、关键词、地址都不传给小屋。
export function atmosphere({ now, weather, moments, chats, asleep }) {
  const hour = ((now / hourMs + 9) % 24 + 24) % 24;
  let daylight = Math.min(1, Math.max(0, (Math.sin((hour - 6) * Math.PI / 12) + 0.16) * 1.25));
  const sky = recent(weather?.observedAt, now, 2) ? skies.get(weather?.condition) : null;
  const light = sky?.[1] ?? 1;
  const forecast = sky && weather.source === 'Open-Meteo' ? weather : null;
  let solarHour = hour;
  const dayNumber = (ms) => Math.floor((ms + 9 * hourMs) / 86400000);
  const today = forecast?.sunrise && forecast.sunset && dayNumber(forecast.sunrise) === dayNumber(now);
  if (today) {
    // 将当天日出到日落映射到场景的 6 到 18 时，实际钟表保持日本时间。
    const rise = ((forecast.sunrise / hourMs + 9) % 24);
    const set = ((forecast.sunset / hourMs + 9) % 24);
    solarHour = hour < rise ? hour * 6 / rise
      : hour > set ? 18 + (hour - set) * 6 / (24 - set)
        : 6 + (hour - rise) * 12 / (set - rise);
    daylight = Math.max(0, Math.min(1, (Math.sin((solarHour - 6) * Math.PI / 12) + 0.12) * 1.25));
  }
  const focus = Object.values(chats?.chats || {}).filter((c) => recent(c?.updatedAt, now, 1)
    && Number.isFinite(c.focus) && c.focus >= 0 && c.focus <= 1).map((c) => c.focus);
  const average = focus.reduce((total, n) => total + n, 0) / Math.max(1, focus.length);
  const mood = !focus.length ? '' : average >= 0.7 ? '聊得投入' : average >= 0.38 ? '轻松自在' : '安静听着';
  const posts = (Array.isArray(moments?.records) ? moments.records : []).filter((r) =>
    r?.status === 'published' && recent(r.endedAt || r.startedAt, now, 24) && typeof r.content === 'string')
    .map((r) => ({ at: r.endedAt || r.startedAt, topic: topics.find(([re]) => re.test(r.content))?.[1] || '日常' }))
    .sort((a, b) => b.at - a.at).slice(0, 3);
  const reply = asleep ? '嘘，小屋已经熄灯啦。'
    : posts.length ? '刚在空间记下了一点关于' + posts[0].topic + '的小事，要一起翻翻吗？'
      : average >= 0.7 ? '刚才聊得好开心，坐这儿陪我吹会儿风吧。'
        : sky?.[0] === '雨' ? '下雨啦，坐近一点听雨吧。'
          : daylight < 0.2 ? '留了盏小灯，进来歇会儿吧。' : '窗边有个空位，给你留的。';
  return {
    hour, solarHour, daylight, light, weather: forecast?.description || sky?.[0] || '', mood, posts, reply,
    ...(forecast ? { forecast: {
      location: '神奈川 · 江之岛', temperature: forecast.temperature, at: forecast.observedAt,
      cached: forecast.cached, ...(today ? { sunrise: forecast.sunrise, sunset: forecast.sunset } : {})
    } } : {})
  };
}

export function cabinReader({ botDir, weatherFile, provider }) {
  const cache = new Map();
  function load(file) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null;
      const previous = cache.get(file);
      if (previous?.mtime === stat.mtimeMs && previous.size === stat.size) return previous.value;
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      cache.set(file, { mtime: stat.mtimeMs, size: stat.size, value });
      return value;
    } catch { return null; }
  }
  return (now, asleep) => {
    const local = weatherFile && load(weatherFile);
    const useLocal = recent(local?.observedAt, now, 2) && skies.has(local.condition);
    const remote = useLocal ? null : provider?.current();
    const weather = useLocal ? { observedAt: local.observedAt, condition: local.condition }
      : remote ? { ...remote, source: 'Open-Meteo' } : null;
    return atmosphere({
      now, asleep, weather,
      moments: load(path.join(botDir, 'daily-moments.json')),
      chats: load(path.join(botDir, 'maibot-heartflow.json'))
    });
  };
}
