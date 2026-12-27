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
  const bars = valid ? samples.map((n, i) => {
    const label = i === bounds.length ? '&gt; ' + diagMs(bounds.at(-1))
      : (i ? diagMs(bounds[i - 1]) + ' 至 ' : '≤ ') + diagMs(bounds[i]);
    return `<li><span>${label}</span><progress aria-hidden="true" max="${count}" value="${n}"></progress><b>${n}</b></li>`;
  }).join('') : '';
  return `<details class="rt-stage" data-rt="${key}"><summary>${runtimeStages[key]} · P95 <b>${tail}</b></summary>
    <p>${count} 次 · 失败 ${diagCount(stage?.failed)} 次 · 最长 ${longest} · ${diagMib(stage?.bytes)} MiB</p>
    ${bars ? `<ul aria-label="${runtimeStages[key]}耗时分布">${bars}</ul>` : '<p>暂无分布数据</p>'}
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

export { loadRuntimeDiagnostics, renderRuntimeDiagnostics };
