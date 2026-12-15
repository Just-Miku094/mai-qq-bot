// 日本神奈川县藤泽市江之岛附近网格。请求参数固定，不发送会话、小屋状态或用户位置。
const endpoint = 'https://api.open-meteo.com/v1/forecast?latitude=35.30&longitude=139.48&current=temperature_2m,weather_code&timeformat=unixtime&timezone=Asia%2FTokyo&daily=sunrise,sunset&forecast_days=1';
const minute = 60000;
const labels = new Map([
  [0, ['clear', '晴']], [1, ['clear', '晴间少云']], [2, ['cloudy', '多云']], [3, ['overcast', '阴']],
  [45, ['fog', '雾']], [48, ['fog', '雾凇']],
  [51, ['rain', '细雨']], [53, ['rain', '毛毛雨']], [55, ['rain', '强毛毛雨']],
  [56, ['rain', '冻毛毛雨']], [57, ['rain', '冻毛毛雨']],
  [61, ['rain', '小雨']], [63, ['rain', '中雨']], [65, ['rain', '大雨']],
  [66, ['rain', '冻雨']], [67, ['rain', '冻雨']],
  [71, ['snow', '小雪']], [73, ['snow', '中雪']], [75, ['snow', '大雪']], [77, ['snow', '米雪']],
  [80, ['rain', '阵雨']], [81, ['rain', '阵雨']], [82, ['rain', '强阵雨']],
  [85, ['snow', '阵雪']], [86, ['snow', '强阵雪']],
  [95, ['rain', '雷雨']], [96, ['rain', '雷雨伴冰雹']], [99, ['rain', '雷雨伴冰雹']]
]);

export function parseEnoshima(data, now) {
  const current = data?.current;
  const match = labels.get(current?.weather_code);
  const temp = current?.temperature_2m;
  const at = current?.time * 1000;
  if (!match || !Number.isFinite(temp) || temp < -80 || temp > 65 ||
      !Number.isSafeInteger(current.time) || at > now || now - at >= 120 * minute ||
      data.current_units?.temperature_2m !== '°C' || data.current_units?.time !== 'unixtime' ||
      data.timezone !== 'Asia/Tokyo' || !(Math.abs(data.latitude - 35.30) < 0.3) ||
      !(Math.abs(data.longitude - 139.48) < 0.3)) throw new Error('invalid weather');
  const [condition, description] = match;
  const result = { condition, observedAt: at, description, temperature: Math.round(temp * 10) / 10 };
  const rise = data.daily?.sunrise?.[0] * 1000;
  const set = data.daily?.sunset?.[0] * 1000;
  const midnight = Math.floor((now + 9 * 3600000) / 86400000) * 86400000 - 9 * 3600000;
  if (rise >= midnight + 4 * 3600000 && rise < midnight + 9 * 3600000 &&
      set >= midnight + 16 * 3600000 && set < midnight + 21 * 3600000) {
    result.sunrise = rise;
    result.sunset = set;
  }
  return result;
}

// 与已有 20 秒状态刷新共用调度。请求不阻塞页面，失败时仅保留两小时内的成功结果。
export function enoshimaProvider({ request = fetch, clock = Date.now } = {}) {
  let latest = null;
  let next = 0;
  let pending = null;
  let failures = 0;
  function refresh() {
    if (pending) return pending;
    if (clock() < next) return Promise.resolve();
    pending = (async () => {
      const res = await request(endpoint, { redirect: 'error', signal: AbortSignal.timeout(7500) });
      if (!res.ok) throw new Error('unavailable');
      const body = await res.text();
      if (body.length > 32768) throw new Error('oversized');
      const item = parseEnoshima(JSON.parse(body), clock());
      if (latest && item.observedAt < latest.observedAt) throw new Error('older');
      latest = item;
      failures = 0;
      next = clock() + 15 * minute;
    })().catch(() => {
      failures += 1;
      next = clock() + Math.min(15, 3 * 2 ** Math.min(failures - 1, 3)) * minute;
    }).finally(() => { pending = null; });
    return pending;
  }
  return {
    refresh,
    current() {
      void refresh();
      const age = latest && clock() - latest.observedAt;
      return latest && age >= 0 && age < 120 * minute ? { ...latest, cached: failures > 0 } : null;
    }
  };
}
