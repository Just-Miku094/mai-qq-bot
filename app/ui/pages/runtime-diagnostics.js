import { api } from '../core/api.js';
import { $ } from '../core/dom.js';

const runtimeDbLabels = {
  messages: '消息', incident: '事件', identity: '身份', relationship: '关系',
  search: '检索', living: '长期记忆', fish: 'Fish 语音'
};
const runtimeStates = {
  ok: '正常', busy: '读锁等待', empty: '空文件', missing: '未创建',
  invalid: '检查失败', unavailable: '不可读', unknown: '待巡检'
};
const runtimeReasons = {
  timeout: '超时', queue_full: '队列已满', capacity: '容量不足', disk_space: '磁盘保护拒绝', cancelled: '已取消', recalled: '撤回',
  input: '输入超限', pixels: '像素超限', output: '输出超限', download: '下载失败', probe: '探测失败',
  transcode: '转码失败', decode: '解码失败', unavailable: '工具不可用', other: '其他'
};
const runtimeStages = { queue: '排队', download: '下载', probe: '探测', transcode: '转码' };

const diagCount = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const diagMib = value => (diagCount(value) / 1048576).toFixed(1);
const diagMs = value => value >= 1000 ? Number((value / 1000).toFixed(2)) + ' 秒' : Math.ceil(value) + ' ms';
const diagLabel = (labels, value, fallback = '未知') =>
  typeof value === 'string' && Object.hasOwn(labels, value) ? labels[value] : fallback;

function diagAge(ms) {
  const minutes = Math.floor(diagCount(ms) / 60000);
  if (minutes < 1) return '不足 1 分钟';
  if (minutes < 60) return minutes + ' 分钟';
  return Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分钟';
}

function diagMetric(label, value, hint = '', tone = '') {
  return `<div class="rt-metric"><span>${label}</span><strong class="${tone}">${value}</strong>${hint ? `<small>${hint}</small>` : ''}</div>`;
}

function diagModel(value = {}) {
  const channel = diagLabel({ acp: 'ACP', api: 'API' }, value.channel);
  const model = diagLabel({ neon: 'Neon', hydrogen: 'Hydrogen', helium: 'Helium', other: '其他' }, value.model);
  const grade = diagLabel({ low: 'Low', medium: 'Medium', high: 'High', other: '其他档位' }, value.thinking);
  return `${channel} · ${model} ${grade}`;
}

function diagDatabaseRows(summary) {
  const items = Array.isArray(summary.items) ? summary.items : [];
  return Object.entries(runtimeDbLabels).map(([key, label]) => {
    const row = items.find(item => item?.key === key);
    const state = diagLabel(runtimeStates, row?.state, '待巡检');
    const omitted = !row || ['unknown', 'missing', 'empty'].includes(row.state);
    const tone = omitted ? '' : row.state !== 'ok' ? 'rt-fail' : summary.stale ? 'rt-caution' : 'rt-ok';
    return diagMetric(label, state, omitted ? '未计入' : diagMs(diagCount(row.ms)), tone);
  }).join('');
}

function diagBars(samples, bounds, count, title) {
  const bars = samples.map((n, i) => {
    const label = i === bounds.length ? '&gt; ' + diagMs(bounds.at(-1))
      : (i ? diagMs(bounds[i - 1]) + ' 至 ' : '≤ ') + diagMs(bounds[i]);
    return `<li><span>${label}</span><progress aria-hidden="true" max="${count}" value="${n}"></progress><b>${n}</b></li>`;
  }).join('');
  return `<ul aria-label="${title}耗时分布">${bars}</ul>`;
}

// The browser repeats the allowlist check. A raw response must never be
// serialized to disk, even if the server learns new fields in a later release.
const diagCommunicationLabels = {
  preview: {
    active: '试听中', ok: '已返回音频', disconnected: '取消或断网', shutdown: '停服中止',
    timeout: '试听超时', limited: '请求受限', failed: '其他失败'
  },
  fish: {
    count: '已结束', active: '处理中', peak: '并发峰值', dispatched: '发起合成',
    success: '合成成功', releaseErrors: '租约释放异常'
  },
  failures: {
    cancelled: '取消', timeout: '超时', window: '本地窗口拒绝', busy: '租约占用', backoff: '退避中',
    database: '计数库异常', upstream429: '上游 429', http: '其他 HTTP 错误', oversized: '音频超限',
    empty: '音频为空', transport: '传输失败', invalid: '请求异常'
  },
  voice: {
    started: '发起动作', joined: '共用回执', blocked: '拒绝合并', active: '执行中',
    peakActive: '并发峰值', dispatched: '发起合成', cancelled: '已取消', recalled: '撤回中止',
    synthesisFailed: '合成失败', sent: '语音已发送', sendFailed: '语音发送失败', textFallback: '改发文字',
    fallbackFailed: '文字发送失败', handedBack: '交回模型处理', followIncomplete: '后续动作未完成'
  },
  llm: {
    started: '模型请求', ok: '请求成功', failed: '请求失败', cancelled: '已取消', deadline: '超出总时限',
    attemptsExhausted: '次数用尽', auth: '鉴权失败', limited: '触发限流', depleted: '额度耗尽',
    temporary: '上游暂时异常', deferred: '进入退避', blockedReplay: '阻止重放', attempts: '实际尝试',
    retry: '常规重试', replacement: '替换通道', fallback: '临时兜底', parameter: '参数兼容',
    resume: '恢复会话', moderation: '内容审核重试'
  }
};

const diagCommunicationGroups = ['preview', 'fish', 'voice', 'llm'];
const diagBucketBounds = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2000, 4000, 8000, 15000, 30000, 60000];
const diagIsCount = n => Number.isSafeInteger(n) && n >= 0;

function diagProjectGroup(group, source) {
  const row = {};
  for (const key of Object.keys(diagCommunicationLabels[group])) {
    if (!source || !Object.hasOwn(source, key) || !diagIsCount(source[key])) return null;
    row[key] = source[key];
  }
  if (group !== 'fish') return row;
  const bounds = diagBucketBounds, incoming = source.boundsMs;
  const buckets = source.latency?.buckets;
  if (!Array.isArray(incoming) || incoming.length !== bounds.length ||
      bounds.some((ms, i) => incoming[i] !== ms) || !Array.isArray(buckets) ||
      buckets.length !== bounds.length + 1) return null;
  const samples = Array.from({ length: bounds.length + 1 }, (_, i) => buckets[i]);
  if (!samples.every(diagIsCount) || samples.reduce((a, b) => a + b) !== row.count) return null;
  let rank = Math.ceil(row.count * 0.95), i = 0;
  while (rank > samples[i]) rank -= samples[i++];
  const overflow = i === bounds.length;
  const p95Ms = !row.count || overflow ? null : bounds[i];
  if (source.latency.overflow !== overflow || source.latency.p95Ms !== p95Ms) return null;
  row.failures = diagProjectGroup('failures', source.failures);
  if (!row.failures) return null;
  row.boundsMs = bounds.slice();
  row.latency = { buckets: samples, p95Ms, overflow };
  return row;
}

function diagProjectCommunication(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const view = { pendingSettlements: diagIsCount(raw.pendingSettlements) ? raw.pendingSettlements : null };
  for (const group of diagCommunicationGroups) view[group] = diagProjectGroup(group, raw[group]);
  return view;
}

function diagFishDistribution(fish) {
  if (!fish.count) return '<p>合成请求耗时 P95 暂无样本</p>';
  const { buckets, overflow, p95Ms } = fish.latency;
  const tail = overflow ? '&gt; ' + diagMs(fish.boundsMs.at(-1)) : '≤ ' + diagMs(p95Ms);
  return `<details class="rt-stage" data-rt="fish-latency">
    <summary>请求耗时 · P95 <b>${tail}</b></summary>
    <p>按 ${fish.count} 次已结束的请求统计，包含本地拒绝和失败。每段包含上界。</p>
    ${diagBars(buckets, fish.boundsMs, fish.count, 'Fish 请求')}
  </details>`;
}

function diagCommunications(view) {
  if (!view) return '';
  const { preview, fish, voice, llm, pendingSettlements } = view;
  const info = {
    preview: ['控制台试听', preview && '返回音频 ' + preview.ok + ' · 取消或断网 ' + preview.disconnected,
      '返回音频只代表服务端已响应，浏览器可能尚未播放。'],
    fish: ['Fish 合成', fish && '已结束 ' + fish.count + ' · 上游 429 ' + fish.failures.upstream429,
      '包含试听和聊天等来源。可区分本地限额、租约占用和上游拒绝。'],
    voice: ['聊天语音', voice && '发送 ' + voice.sent + ' · 改发文字 ' + voice.textFallback,
      '同一动作可以共用回执。合成成功后，语音仍可能发送失败。'],
    llm: ['模型请求', llm && '请求 ' + llm.started + ' · 尝试 ' + llm.attempts,
      '一次请求可能有多次出站尝试。进入退避后仍可能取消，不一定重试。']
  };
  const cells = (group, row) => Object.entries(diagCommunicationLabels[group])
    .map(([key, label]) => `<div><dt>${label}</dt><dd>${row[key]}</dd></div>`).join('');
  const groups = diagCommunicationGroups.map(group => {
    const [label, summary, hint] = info[group];
    const row = view[group];
    return `<details class="rt-stage rt-comm-group" data-rt="comm-${group}">
      <summary>${label} <small>${summary || '暂不可用'}</small></summary>
      ${row ? `<p>${hint}</p>
        <dl>${cells(group, row)}${group === 'fish' ? cells('failures', row.failures) : ''}</dl>
        ${group === 'fish' ? diagFishDistribution(row) : ''}` : '<p>未取得有效计数，请稍后刷新。</p>'}
    </details>`;
  }).join('');
  const pending = pendingSettlements ?? '暂不可用';
  const enabled = pendingSettlements !== null || diagCommunicationGroups.some(key => view[key]);
  return `<details class="rt-section" data-rt="communications">
    <summary>语音与模型请求 <small class="${pendingSettlements ? 'rt-caution' : ''}">日账待结算 ${pending}</small></summary>
    <p>四组按不同环节统计，同一请求可能计入多组。失败原因可重叠，不能直接相加或用于推算扣费。</p>
    <div class="rt-stages">${groups}</div>
    <p>待结算显示当前需要核对的凭据份数，重启后仍可保留。其余通信计数从本次启动开始累计。</p>
    <div class="rt-comm-export">
      <button type="button" class="btn btn-small" id="runtime-export"${enabled ? '' : ' disabled'}>导出通信统计</button>
      <small role="status">仅导出上述匿名计数和耗时分布，JSON 格式。</small>
    </div>
  </details>`;
}

function diagBindExport(panel, raw) {
  const button = panel.querySelector('#runtime-export');
  if (!button) return;
  const safe = JSON.stringify({ communications: diagProjectCommunication(raw) }, null, 2);
  button.addEventListener('click', () => {
    const link = document.createElement('a');
    let url;
    try {
      url = URL.createObjectURL(new Blob([safe], { type: 'application/json' }));
      link.href = url;
      link.download = 'communications.json';
      panel.append(link);
      link.click();
    } catch {
      button.nextElementSibling.textContent = '导出失败，请检查浏览器下载权限。';
    } finally {
      link.remove();
      if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  });
}

const diagVideoRows = {
  outcomes: {
    ok: '识别成功', busy: '任务忙', denied: '策略拒绝', policyChanged: '策略变化',
    duplicate: '重复请求', cooldown: '会话冷却', budget: '额度用尽', ticketUnavailable: '票库不可用',
    tooLong: '时长超限', tooLarge: '体积超限', downloadTimeout: '下载超时', downloadFailed: '下载失败',
    recognitionTimeout: '识别超时', unsupported: '能力不符', upstream: '上游不可用', accounting: '记账失败',
    recognitionFailed: '识别失败', recalled: '已撤回', sourceInvalid: '来源失效', cancelled: '主动取消',
    draining: '停服排空', deadline: '总时限到达', failed: '其他失败'
  },
  interruptions: { entry: '入口', ticket: '领票', download: '下载', recognition: '识别' },
  tickets: { ok: '已领票', duplicate: '重复请求', cooldown: '会话冷却', budget: '额度用尽', unavailable: '票库不可用' },
  download: { ok: '已下载', tooLong: '时长超限', tooLarge: '体积超限', timeout: '超时', failed: '其他失败', interrupted: '中断' },
  recognition: { ok: '已识别', timeout: '超时', unsupported: '能力不符', upstream: '上游不可用',
    accounting: '记账失败', failed: '其他失败', interrupted: '中断' }
};
const diagVideoStages = { total: '全程', ticket: '领票', download: '下载', recognition: '识别' };
const diagVideoRecord = row => row && typeof row === 'object' && !Array.isArray(row);

function diagVideoLatency(row) {
  if (!diagVideoRecord(row) || !Object.hasOwn(row, 'count')) return null;
  const { count, buckets } = row;
  if (!diagIsCount(count) || !Array.isArray(buckets) || buckets.length !== diagBucketBounds.length + 1) return null;
  const samples = Array.from({ length: buckets.length }, (_, i) => Object.hasOwn(buckets, i) ? buckets[i] : null);
  if (!samples.every(diagIsCount) || samples.reduce((a, b) => a + b) !== count) return null;
  let rank = Math.ceil(count * 0.95), i = 0;
  while (i < diagBucketBounds.length && rank > samples[i]) rank -= samples[i++];
  const overflow = i === diagBucketBounds.length;
  const p95Ms = !count || overflow ? null : diagBucketBounds[i];
  if (row.overflow !== overflow || row.p95Ms !== p95Ms) return null;
  return { count, buckets: samples, p95Ms, overflow };
}

function diagVideoProcess(raw) {
  if (!diagVideoRecord(raw)) return null;
  const view = {};
  for (const key of ['entered', 'active', 'ended', 'usageUnknown']) {
    const n = raw[key];
    if (!Object.hasOwn(raw, key) || !diagIsCount(n)) return null;
    view[key] = n;
  }
  if (view.entered !== view.active + view.ended || view.usageUnknown > view.entered) return null;
  for (const [group, labels] of Object.entries(diagVideoRows)) {
    const row = raw[group];
    if (!diagVideoRecord(row)) return null;
    view[group] = {};
    for (const key of Object.keys(labels)) {
      const n = row[key];
      if (!Object.hasOwn(row, key) || !diagIsCount(n)) return null;
      view[group][key] = n;
    }
  }
  const sum = group => Object.values(view[group]).reduce((a, b) => a + b, 0);
  const interruptions = ['recalled', 'sourceInvalid', 'cancelled', 'draining', 'deadline']
    .reduce((n, key) => n + view.outcomes[key], 0);
  if (sum('outcomes') !== view.ended || sum('interruptions') !== interruptions) return null;
  view.latency = {};
  for (const key of ['total', 'ticket', 'download', 'recognition']) {
    const sample = diagVideoLatency(raw.latency?.[key]);
    const expected = key === 'total' ? view.ended : sum(key === 'ticket' ? 'tickets' : key);
    if (!sample || sample.count !== expected || expected > view.entered) return null;
    view.latency[key] = sample;
  }
  return view;
}

// Quota is durable, but the process view starts at zero on every restart.
// A malformed field must not be interpreted as an empty ledger or a free ticket.
function diagProjectVideo(raw) {
  if (!diagVideoRecord(raw)) return null;
  let quota = { state: 'unknown' }, counters = null;
  try {
    const ledger = raw.quota;
    const { state, used, remaining } = diagVideoRecord(ledger) ? ledger : {};
    if (state === 'missing') quota = { state };
    if (state === 'ready' && Object.hasOwn(ledger, 'used') && Object.hasOwn(ledger, 'remaining')
        && diagIsCount(used) && diagIsCount(remaining) && used + remaining === 12)
      quota = { state, used, remaining };
  } catch { /* Keep the independent process counters. */ }
  try { counters = diagVideoProcess(raw.process); } catch { /* Keep the quota. */ }
  return { quota, process: counters };
}

function diagVideoDetails(row) {
  const cells = group => Object.entries(diagVideoRows[group])
    .map(([key, label]) => `<div><dt>${label}</dt><dd>${row[group][key]}</dd></div>`).join('');
  const stages = Object.entries(row.latency).map(([key, sample]) => {
    const { count, buckets, p95Ms, overflow } = sample;
    const tail = !count ? '—' : overflow ? '&gt; 60 秒' : '≤ ' + diagMs(p95Ms);
    const title = diagVideoStages[key];
    const counters = key === 'total' ? 'outcomes' : key === 'ticket' ? 'tickets' : key;
    return `<details class="rt-stage rt-comm-group" data-rt="video-${key}">
      <summary>${title} · P95 <b>${tail}</b><small>已结束 ${count} 次</small></summary>
      <dl>${cells(counters)}</dl>
      ${key === 'total' ? '<p>中止发生的阶段</p><dl>' + cells('interruptions') + '</dl>' : ''}
      ${count ? diagBars(buckets, diagBucketBounds, count, '视频' + title) : '<p>暂无耗时样本</p>'}
    </details>`;
  }).join('');
  return `<p>本次启动以来，识别成功表示已取得观察结果，消息发送另计。用量未知时无法确认费用。</p>
    <div class="rt-grid">
      ${diagMetric('进入点播', row.entered, '在途 ' + row.active + ' · 已结束 ' + row.ended)}
      ${diagMetric('已领票', row.tickets.ok, '失败或中止也计入')}
      ${diagMetric('识别成功', row.outcomes.ok, '用量未知 ' + row.usageUnknown)}
    </div>
    <p>展开全程查看最终结果。各阶段独立计时，次数不能相加。P95 显示所在区间的上界。</p>
    <div class="rt-stages">${stages}</div>`;
}

function diagVideo(snapshot) {
  let view;
  try { view = diagProjectVideo(snapshot.video); } catch { return ''; }
  if (!view) return '';
  const { quota, process: row } = view;
  const status = quota.state === 'ready' ? '剩余 ' + quota.remaining + ' / 12 票'
    : quota.state === 'missing' ? '尚无票库' : '额度未知';
  const caution = quota.state === 'unknown' || quota.remaining === 0;
  return `<details class="rt-section" data-rt="video">
    <summary>视频点播 <small class="${caution ? 'rt-caution' : ''}">${status}</small></summary>
    <p>全局滚动 24 小时限 12 票，重启保留。同一会话冷却 30 秒，领票后不退票。</p>
    ${row ? diagVideoDetails(row) : '<p>本次启动的点播统计暂不可用。</p>'}
  </details>`;
}

function diagStage(key, stage, bounds) {
  const count = diagCount(stage?.count);
  const maxMs = stage?.maxMs;
  const longest = count && Number.isFinite(maxMs) && maxMs >= 0 ? diagMs(maxMs) : '—';
  const samples = Array.isArray(stage?.buckets) ? stage.buckets.map(diagCount) : [];
  const valid = count && bounds.length && samples.length === bounds.length + 1
    && samples.reduce((a, b) => a + b, 0) === count;
  let tail = '—';
  if (valid && stage.overflow === true) tail = '&gt; ' + diagMs(bounds.at(-1));
  else if (valid && bounds.includes(stage.p95Ms)) tail = '≤ ' + diagMs(stage.p95Ms);
  return `<details class="rt-stage" data-rt="${key}"><summary>${runtimeStages[key]} · P95 <b>${tail}</b></summary>
    <p>${count} 次 · 失败 ${diagCount(stage?.failed)} 次 · 最长 ${longest} · ${diagMib(stage?.bytes)} MiB</p>
    ${valid ? diagBars(samples, bounds, count, runtimeStages[key]) : '<p>暂无分布数据</p>'}
    </details>`;
}

function renderRuntimeDiagnostics(snapshot) {
  const { databases: db, media, memory, models, reconnect: link } = snapshot;
  if (!db || !media?.limits || !memory || !models?.daily || !link) throw new Error('未取得完整快照');
  const { limits, failures = {}, spool = {} } = media;
  const busy = link.running ? (link.pending ? '补拉中 · 有待合并任务' : '正在补拉') : (link.pending ? '等待补拉' : '补拉空闲');
  const workspace = snapshot.workspace || {};
  const resultText = diagLabel({ ok: '全部成功', partial_failed: '部分成功', failed: '补拉失败' },
    link.lastResult, '暂无结果');
  const resultTone = link.lastResult === 'partial_failed' ? 'rt-caution' : link.lastResult === 'failed' ? 'rt-fail' : '';
  const outcome = link.lastResult === 'ok' && !diagCount(link.succeededChats) ? '无可补拉会话' : resultText;
  const historyReasons = Object.entries({
    uid_unresolved: '私聊身份未解析', timeout: '请求超时', transport: '连接异常', protocol: '协议拒绝',
    invalid_response: '响应格式异常', ingest: '入库处理异常', other: '其他错误'
  }).filter(([key]) => diagCount(link.reasons?.[key]) > 0)
    .map(([key, reason]) => `<span>${reason} <b>${diagCount(link.reasons[key])}</b></span>`).join('');
  const fresh = db.ageMs !== null && db.stale === false;
  const checked = diagCount(db.checked);
  const passed = diagCount(db.ok);
  const dbText = db.ageMs === null ? '待巡检' : !checked ? '无可检库' : `${passed} / ${checked} 通过`;
  const dbHint = db.ageMs === null ? '等候后台首次巡检' : `${diagAge(db.ageMs)}前${fresh ? '' : ' · 已过期'}`;
  const dbTone = checked > passed ? 'rt-fail' : !fresh || passed !== 7 ? 'rt-caution' : 'rt-ok';
  const reasons = Object.entries(runtimeReasons).filter(([key]) => diagCount(failures[key]) > 0)
    .map(([key, reason]) => `<span>${reason} <b>${diagCount(failures[key])}</b></span>`).join('');
  const bounds = Array.isArray(media.boundsMs) && media.boundsMs.length <= 32
    && media.boundsMs.every((n, i, arr) => diagCount(n) > (arr[i - 1] || 0)) ? media.boundsMs : [];
  const dailyMode = diagLabel({ auto: '自动选择', follow: '跟随聊天', fixed: '独立配置', invalid: '配置无效' }, models.daily.mode);
  const drops = diagCount(failures.capacity) + diagCount(failures.queue_full) + diagCount(failures.disk_space);
  const counters = (labels, source) => Object.entries(labels).map(([k, label]) => diagMetric(label, diagCount(source[k]))).join('');
  return `<div class="rt-grid rt-strip">
    ${diagMetric('OneBot', link.connected ? '已连接' : '未连接', busy, link.connected ? 'rt-ok' : 'rt-fail')}
    ${diagMetric('数据库', dbText, dbHint, dbTone)}
    ${diagMetric('媒体槽位', diagCount(media.active) + ' / ' + diagCount(limits.slots), '峰值 ' + diagCount(media.peakActive))}
    ${diagMetric('等待队列', diagCount(media.queued) + ' / ' + diagCount(limits.queue), '峰值 ' + diagCount(media.peakQueued))}
    ${diagMetric('源文件占用', diagMib(media.reservedBytes) + ' MiB', '峰值 ' + diagMib(media.peakReservedBytes) + ' / ' + diagMib(limits.bytes) + ' MiB')}
    ${diagMetric('超时 / 拒绝', diagCount(failures.timeout) + ' / ' + drops, '容量、队列或磁盘限制', drops || failures.timeout ? 'rt-caution' : '')}
  </div>
  ${diagCommunications(diagProjectCommunication(snapshot.communications))}
  ${diagVideo(snapshot)}
  <details class="rt-section" data-rt="media"><summary>媒体耗时与失败原因 <small>完成 ${diagCount(media.completed)} · 失败 ${diagCount(media.failed)}</small></summary>
    <div class="rt-reasons">${reasons || '暂无失败记录'}</div>
    <p>点开阶段查看分布。P95 表示第 95 百分位所在区间，区间包含上界。排队最多 ${diagMs(diagCount(limits.waitMs))}，字节数按阶段单独统计。</p>
    <div class="rt-stages">${Object.keys(runtimeStages).map(k => diagStage(k, media.stages?.[k], bounds)).join('')}</div>
  </details>
  <details class="rt-section" data-rt="workspace"><summary>媒体临时目录 <small>${workspace.active === true ? '专属目录已启用' : '未启用'} · 已清理 ${diagCount(workspace.removed)}</small></summary>
    <div class="rt-grid">
      ${diagMetric('在途输入', diagCount(spool.active), '当前持有临时文件')}
      ${diagMetric('磁盘预留', diagMib(spool.reservedBytes) + ' MiB', '峰值 ' + diagMib(spool.peakReservedBytes) + ' MiB')}
      ${diagMetric('磁盘保护拒绝', diagCount(spool.lowSpace), '余量不足或无法确认', diagCount(spool.lowSpace) ? 'rt-caution' : '')}
      ${diagMetric('流式落盘', diagCount(spool.streamed) + ' 件', diagMib(spool.streamedBytes) + ' MiB 已完成')}
      ${diagMetric('源文件写入', diagMib(spool.writtenBytes) + ' MiB', '含中断前已写入的部分')}
      ${diagMetric('未完成写入', diagCount(spool.failed))}
    </div>
    <p>写入量从本次启动开始累计。磁盘预留随任务释放，写入时至少保留 512 MiB 余量。</p>
    <div class="rt-grid">${counters({ scanned: '已检查', eligible: '可清理', removed: '已清理', live: '运行中保留', recent: '未过期保留', unknown: '未确认保留', errors: '检查或清理失败' }, workspace)}</div>
    <p>最近一次检查按实例目录计数。仅清理可确认已退出且过期的实例。刷新只读取统计。</p>
  </details>
  <details class="rt-section" data-rt="db"><summary>七库最近巡检 <small>${dbHint}</small></summary>
    <div class="rt-grid">${diagDatabaseRows(db)}</div>
    <p>读取后台巡检结果。空文件和未创建的库不计入通过数，超过 15 分钟未更新会标记过期。</p>
  </details>
  <details class="rt-section" data-rt="link"><summary>断线补拉 <small class="${resultTone}">上轮${outcome} · 去重 ${diagCount(link.duplicates)}</small></summary>
    <div class="rt-grid">
      ${diagMetric('上轮结果', outcome, '最近一次未取消的补拉', resultTone)}
      ${diagMetric('成功会话', diagCount(link.succeededChats))}
      ${diagMetric('失败会话', diagCount(link.failedChats), '', resultTone)}
    </div>
    <div class="rt-reasons">${historyReasons || '暂无失败分类'}</div>
    <p>上轮按会话统计。取消的补拉保留上次结果。以下是本次启动后的累计值。</p>
    <div class="rt-grid">${counters({ started: '启动轮数', completed: '成功轮数', partialFailed: '部分成功轮数', failed: '失败轮数', cancelled: '取消轮数', merged: '合并请求', duplicates: '重复消息', stale: '过期项' }, link)}</div>
  </details>
  <details class="rt-section" data-rt="memory"><summary>记忆检索与模型来源 <small>检索 ${diagCount(memory.searches)} 次</small></summary>
    <div class="rt-grid">${counters({ searches: '检索轮数', candidates: '候选卡片', selected: '入选卡片', excerpts: '安全摘录轮数', verified: '数字证据轮数' }, memory)}</div>
    <div class="rt-grid rt-models">
      ${diagMetric('主聊天', diagModel(models.chat), '聊天配置')}
      ${diagMetric('每日动态', diagModel(models.daily), dailyMode + (models.daily.enabled ? ' · 已启用' : ' · 未启用'))}
    </div>
  </details>`;
}

async function loadRuntimeDiagnostics() {
  const panel = $('#runtime-panel');
  const button = $('#runtime-refresh');
  const status = $('#runtime-state');
  if (!panel || !button || !status || button.disabled) return;
  button.disabled = true;
  status.textContent = '正在读取快照…';
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const timeout = setTimeout(() => ac?.abort(), 10000);
  try {
    const report = await api('/api/runtime-diagnostics', { signal: ac?.signal, cache: 'no-store' });
    const open = new Set([...panel.querySelectorAll('details[open]')].map(el => el.dataset.rt));
    panel.innerHTML = renderRuntimeDiagnostics(report);
    diagBindExport(panel, report.communications);
    panel.querySelectorAll('details').forEach(el => { el.open = open.has(el.dataset.rt); });
    status.textContent = '只读快照 · ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + ' · 进程已运行 ' + diagAge(report.uptimeMs) + ' · 计数随重启重置';
  } catch {
    panel.textContent = '';
    status.textContent = '快照暂时不可用，请稍后刷新';
  } finally {
    clearTimeout(timeout);
    button.disabled = false;
  }
}

export { loadRuntimeDiagnostics, renderRuntimeDiagnostics, diagProjectCommunication, diagProjectVideo };
