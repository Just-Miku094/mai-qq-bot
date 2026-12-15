// 复用会话记忆的选择器，所有请求都绑定到当前详情节点。
import { api } from '../core/api.js';
import { esc } from '../core/dom.js';
import { fmtTime } from '../core/format.js';
import { askForConfirmation } from '../core/dom-util.js';

const hubSources = { people: '人物印象', identity: '身份台账', living: '长期记忆', messages: '会话归档', social: '空间足迹' };
const hubNames = (keys) => keys.map((key) => hubSources[key]).join('、');

function hubCoverage(report) {
  const notes = [];
  if (report.limited?.length) notes.push(hubNames(report.limited) + '仅查看最近一批');
  if (report.unavailable?.length) notes.push(hubNames(report.unavailable) + '未启用或暂不可用');
  return notes.length ? '<p class="hint">' + esc(notes.join('。')) + '</p>' : '';
}

function hubHealthView(report) {
  const pending = report.conflicts.filter((c) => !c.selected).length;
  return `<div class="mh-stats">
    <div><strong>${report.total}</strong>可检索条目</div>
    <div><strong>${report.duplicates}</strong>重复已折叠</div>
    <div><strong>${pending}</strong>冲突待确认</div>
  </div>
  <div class="mh-sources">${Object.entries(report.counts).map(([key, n]) =>
    `<span>${esc(hubSources[key])} <b>${n}</b></span>`).join('')}</div>
  ${hubCoverage(report)}
  ${report.conflicts.map((c, i) => `<article class="mh-item">
    <h4>${esc(c.target)} · ${esc(c.slot)}</h4>
    ${c.variants.map((v, j) => `<div class="mh-option">
      <div>${c.selected === v.id ? '<b class="mh-selected">已采用</b> ' : ''}${esc(v.content)}<small>${esc(v.value)} · ${v.at ? esc(fmtTime(v.at)) : '时间未知'}</small></div>
      ${c.selected === v.id
        ? `<button class="btn btn-small" type="button" data-mh-group="${i}" data-mh-choice="-1">撤销合并</button>`
        : `<button class="btn btn-small" type="button" data-mh-group="${i}" data-mh-choice="${j}">采用此条</button>`}
    </div>`).join('')}
  </article>`).join('')}`;
}

function hubHitsView(report) {
  const mode = report.mode === 'fts5' ? 'FTS5 · BM25' : '词项覆盖';
  return `<p class="hint">${mode} · 命中 ${report.total} 条，展示 ${report.results.length} 条</p>
  ${hubCoverage(report)}
  ${report.results.map((item) => {
    const f = item.factors;
    const label = item.target || item.userId;
    const match = item.relation === 'same' ? '与检索说法一致' : item.relation === 'different' ? '与检索说法不同' : '';
    return `<article class="mh-item">
      <div class="mh-line"><b>${esc(hubSources[item.source])}${label ? ' · ' + esc(label) : ''}</b>
        <span>${item.score.toFixed(3)} 分</span></div>
      <p>${esc(item.content)}</p>
      <small>${match ? match + ' · ' : ''}${item.at ? esc(fmtTime(item.at)) : '时间未知'}${item.copies > 1 ? ' · 合并 ' + item.copies + ' 条' : ''}</small>
      <details><summary>排序依据</summary>
        <small>文本 ${f.lexical} × 时效 ${f.freshness} × 关系 ${f.affinity} × 来源 ${f.channel} × 情绪 ${f.sentiment}</small>
      </details>
    </article>`;
  }).join('')}`;
}

function timelineTime(at) {
  return at ? new Date(at).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  }) : '时间未知';
}

function hubTimelineView(report, filters) {
  const rows = report.results.map((row, i) => {
    const change = row.change;
    const note = change ? (change.kind === 'explicit' ? '原文提到变化' : '前后记录不同') : '';
    return `<li class="mh-milestone">
      <div class="mh-line"><small>${esc(timelineTime(row.at))} · ${esc(hubSources[row.source])}</small>
        ${row.userId && !filters.userId
          ? `<button type="button" class="btn btn-small" data-mh-person="${i}" title="只看此人">${esc(row.target || row.userId)}</button>`
          : `<b>${esc(row.target || row.userId || '会话记忆')}</b>`}
      </div>
      ${change ? `<div class="mh-change"><b>${note}</b> · ${esc(change.topic)} · ${esc(change.from)} → ${esc(change.to)}</div>` : ''}
      <p>${esc(row.content)}</p>
      ${row.firstAt ? `<small>首次记录于 ${esc(timelineTime(row.firstAt))}</small>` : ''}
      ${change?.earlierAt ? `<small>对照记录于 ${esc(timelineTime(change.earlierAt))}，待核实</small>` : ''}
      ${row.related?.length ? `<details><summary>同一人的相关记录 · ${esc(row.related[0].topic)}</summary>
        ${row.related.map((entry) => `<blockquote><small>${esc(timelineTime(entry.at))} · ${esc(hubSources[entry.source])}</small>
          <p>${esc(entry.content)}</p></blockquote>`).join('')}</details>` : ''}
    </li>`;
  }).join('');
  return `<section class="mh-item" data-mh-history>
    <div class="mh-line"><h4>记忆时间线 · ${report.total} 条</h4>
      <button type="button" class="btn btn-small" data-mh-history-action="filter">${filters.changesOnly ? '全部记录' : '只看偏好变化'}</button>
      ${filters.userId ? '<button type="button" class="btn btn-small" data-mh-history-action="reset">取消人物筛选</button>' : ''}
    </div>
    <p class="hint">仅含来源明确属于本会话的记录。按最近观察倒序，相邻记录不能说明因果。</p>
    ${hubCoverage(report)}
    ${rows ? `<ol class="mh-track">${rows}</ol>` : '<p class="hint">暂无符合条件的记录</p>'}
    <div class="mh-line">
      ${report.offset ? '<button type="button" class="btn btn-small" data-mh-history-action="prev">较新记录</button>' : ''}
      ${report.hasMore ? '<button type="button" class="btn btn-small" data-mh-history-action="next">更早记录</button>' : ''}
    </div>
  </section>`;
}

function mountMemoryHub(root, chatKey) {
  if (!root) return;
  root.innerHTML = `
    <div class="mh-line"><h3>记忆中枢</h3><button type="button" class="btn btn-small" data-mh-check>记忆体检</button></div>
    <p class="hint">仅在此会话内合并人物印象。原文保留，可随时撤销。</p>
    <div data-mh-health></div>
    <form class="mh-search">
      <label for="mh-query">检索命中模拟器</label>
      <div class="mh-line">
        <input type="search" id="mh-query" maxlength="120" placeholder="输入人名、关键词或短句" required />
        <select aria-label="检索范围" name="scope">
          <option value="model">模型 · 人物印象</option>
          <option value="all">控制台 · 全部来源</option>
        </select>
        <button class="btn btn-primary btn-small" type="submit">模拟检索</button>
        <button type="button" class="btn btn-small" data-mh-timeline title="关键词可留空">记忆时间线</button>
      </div>
    </form>
    <div class="hint" data-mh-message role="status"></div>
    <div data-mh-hits></div>`;
  const find = (selector) => root.querySelector(selector);
  const status = find('[data-mh-message]');
  const check = find('[data-mh-check]');
  const health = find('[data-mh-health]');
  const hits = find('[data-mh-hits]');
  const form = find('form');
  const post = (action, data = {}) => api('/api/memory-hub/' + action, {
    method: 'POST', body: JSON.stringify({ chatKey, ...data })
  });
  let conflicts = [];
  let pending = false;
  async function run(work) {
    if (pending || !root.isConnected) return;
    pending = true;
    status.textContent = '正在核对…';
    root.setAttribute('aria-busy', 'true');
    root.querySelectorAll('button, input, select').forEach((b) => { b.disabled = true; });
    try { status.textContent = await work(); }
    catch (err) { status.textContent = err.message || '操作失败，请重新体检'; }
    finally {
      pending = false;
      root.removeAttribute('aria-busy');
      root.querySelectorAll('button, input, select').forEach((b) => { b.disabled = false; });
    }
  }
  async function inspect() {
    const report = await post('health');
    conflicts = report.conflicts;
    health.innerHTML = hubHealthView(report);
    return '体检完成';
  }
  check.addEventListener('click', () => run(inspect));
  health.addEventListener('click', (event) => {
    const button = event.target.closest('[data-mh-group]');
    if (!button) return;
    const group = conflicts[Number(button.dataset.mhGroup)];
    const variant = group?.variants[Number(button.dataset.mhChoice)];
    if (!group) return;
    void run(async () => {
      const prompt = variant ? '此会话将优先采用“' + variant.content + '”，相同结论仍参与检索，冲突说法会隐藏，原文全部保留。确认合并？' : '撤销后，这组印象将重新分别参与检索。确认撤销？';
      if (!await askForConfirmation(prompt) || !root.isConnected) return '已取消';
      await post('choose', { confirm: true, id: group.id, selected: variant?.id || '', previous: group.selected });
      hits.replaceChildren();
      await inspect();
      return variant ? '选择已保存，请重新检索' : '已撤销合并';
    });
  });
  let historyPage = null;
  async function showTimeline(filters) {
    hits.replaceChildren();
    const report = await post('timeline', filters);
    if (!root.isConnected) return '';
    historyPage = { filters, report };
    hits.innerHTML = hubTimelineView(report, filters);
    return '';
  }
  find('[data-mh-timeline]').addEventListener('click', () => run(() => showTimeline({
    query: find('#mh-query').value.trim(), scope: find('select').value, offset: 0, userId: '', changesOnly: false
  })));
  hits.addEventListener('click', (event) => {
    const button = event.target.closest('[data-mh-history-action], [data-mh-person]');
    if (!button || !historyPage) return;
    const { filters, report } = historyPage;
    const next = { ...filters, offset: 0 };
    const action = button.dataset.mhHistoryAction;
    if (action === 'filter') next.changesOnly = !filters.changesOnly;
    if (action === 'reset') next.userId = '';
    if (action === 'prev') next.offset = Math.max(0, report.offset - report.limit);
    if (action === 'next') next.offset = report.offset + report.limit;
    if (button.hasAttribute('data-mh-person')) next.userId = report.results[Number(button.dataset.mhPerson)].userId;
    void run(async () => {
      await showTimeline(next);
      hits.scrollIntoView({ block: 'nearest' });
      return '';
    });
  });
  form.addEventListener('input', () => {
    if (historyPage) { historyPage = null; hits.replaceChildren(); }
  });
  form.addEventListener('submit', (event) => {
    historyPage = null;
    event.preventDefault();
    void run(async () => {
      const query = find('#mh-query').value.trim();
      if (!query) return '请输入关键词';
      hits.replaceChildren();
      const report = await post('search', { query, scope: find('select').value });
      hits.innerHTML = hubHitsView(report);
      return report.results.length ? '' : '没有匹配项，试试更短的关键词';
    });
  });
}

export { mountMemoryHub };
