// 每个柱子覆盖一个连续小时，空档保留。手动拖动和键盘都可以逐小时查看。
function st6Timeline(root, engine) {
  const range = root.querySelector('input');
  const output = root.querySelector('output');
  const play = root.querySelector('[data-play]');
  const live = root.querySelector('[data-live]');
  const ctx = root.querySelector('canvas').getContext('2d');
  let start;
  let hours;
  let timer;
  let cursor = -1;
  const fmt = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  function pause() {
    clearInterval(timer);
    timer = null;
    play.textContent = cursor >= 0 && cursor < 167 ? '继续' : '回放';
  }
  function seek(i) {
    cursor = i;
    range.value = String(i < 0 ? 167 : i);
    live.disabled = i < 0;
    const entries = hours[i];
    const count = (rows) => rows.reduce((v, r) => v + r.count, 0);
    const total = count(hours.flat());
    output.textContent = i < 0 ? (total ? '实时 · 共 ' + total + ' 条' : '此通道暂无可回放记录')
      : fmt.format(start + i * 3600000) + ' 起 · ' + count(entries) + ' 条';
    range.setAttribute('aria-valuetext', output.textContent);
    engine.replayHour?.(entries ? entries.map((r) => r.uin) : null);
    if (ctx) {
      ctx.clearRect(0, 0, 672, 40);
      const peak = Math.max(1, ...hours.map(count));
      hours.forEach((rows, j) => {
        const height = 2 + 36 * Math.sqrt(count(rows) / peak);
        ctx.fillStyle = j === i ? '#fb7185' : rows.length ? '#0ea5e9' : '#94a3b866';
        ctx.fillRect(j * 4, j === i ? 0 : 40 - height, 3, j === i ? 40 : height);
      });
    }
    if (i === 167 || !timer) pause();
  }
  range.oninput = () => { pause(); seek(Number(range.value)); };
  live.onclick = () => { pause(); seek(-1); };
  play.onclick = () => {
    if (timer) return pause();
    play.textContent = '暂停';
    timer = setInterval(() => {
      if (!root.isConnected || document.hidden || !root.getClientRects().length) return pause();
      seek(cursor + 1);
    }, 180);
    seek(cursor < 0 || cursor === 167 ? 0 : cursor);
  };
  return {
    update(data, channel) {
      start = data?.start;
      hours = Array.from({ length: 168 }, () => []);
      for (const row of data?.events || []) {
        if (channel === 'all' || channel === row.channel) hours[row.hour]?.push(row);
      }
      play.disabled = range.disabled = !hours.some((rows) => rows.length);
      if (play.disabled) pause();
      seek(play.disabled ? -1 : cursor);
    },
    destroy() {
      pause();
      range.oninput = play.onclick = live.onclick = null;
    }
  };
}

export { st6Timeline };
