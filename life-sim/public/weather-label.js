export function showWeather(label, air) {
  if (!air?.weather) return;
  const f = air.forecast;
  if (!f) {
    label.append(' · ' + air.weather);
    return;
  }
  const link = document.createElement('a');
  link.href = 'https://open-meteo.com/';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'Open-Meteo';
  link.style.color = 'inherit';
  const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' });
  const info = document.createElement('span');
  info.style.display = 'block';
  info.style.fontSize = '12px';
  info.append(f.location + ' · ' + air.weather + ' ' + f.temperature + ' °C · ', link,
    ' ' + time.format(f.at) + ' JST' + (f.cached ? ' 缓存' : ' 估算'));
  label.append(info);
}
