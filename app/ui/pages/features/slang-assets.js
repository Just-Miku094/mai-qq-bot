import { SLANG_RESEARCH_STATUS } from '../../core/constants.js';
import { esc } from '../../core/dom.js';

function slangRowsHtml(data, { fmtTok }) {
  if (!data?.exists) {
    return '<div class="empty-hint">当前 Agent 没有黑话库</div>';
  }
  const entries = data.entries || [];
  if (!entries.length) return '<div class="empty-hint">黑话库为空</div>';
  const statusText = { candidate: '候选', confirmed: '已确认', rejected: '已拒绝' };
  return `<div class="asset-table-wrap"><table class="asset-table">
    <thead><tr><th>词条</th><th>含义</th><th>状态</th><th class="r">出现</th><th class="r">证据</th><th class="actions-col">操作</th></tr></thead>
    <tbody>${entries.map((entry) => `<tr>
      <td><strong>${esc(entry.content)}</strong>${entry.risk ? `<small>${esc(entry.risk)}</small>` : ''}</td>
      <td>${esc(entry.meaning || '-')}${entry.usage ? `<small>${esc(entry.usage)}</small>` : ''}</td>
      <td>${esc(statusText[entry.status] || entry.status)}<small>${entry.scope === 'chat-private' ? '仅来源群' : '全局'}</small></td>
      <td class="r">${fmtTok(entry.count)}</td>
      <td class="r">${fmtTok(entry.evidenceCount)}</td>
      <td><div class="asset-actions">
        <button type="button" class="btn btn-small asset-edit" data-asset-id="${esc(entry.id)}">编辑</button>
        <button type="button" class="btn btn-small btn-danger asset-delete" data-asset-id="${esc(entry.id)}">删除</button>
      </div></td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function researchRowsHtml(data, { chatNameOf, fmtTok, formatChatTitle }) {
  if (data?.disabled) {
    return '<div class="empty-hint">黑话研究实验功能当前关闭</div>';
  }
  const entries = data?.discoveries || [];
  if (!entries.length) return '<div class="empty-hint">当前没有黑话研究记录</div>';
  return `<div class="asset-table-wrap"><table class="asset-table">
    <thead><tr><th>词条</th><th>来源</th><th>证据</th><th>研究结论</th><th>状态</th><th class="actions-col">操作</th></tr></thead>
    <tbody>${entries.map((entry) => {
      const evidence = (entry.evidence || []).slice(-2)
        .map((item) => item.text).filter(Boolean).join('；');
      let commands = '';
      if (entry.state === 'pending_research') {
        commands = `
          <button type="button" class="btn btn-small slang-research-action" data-id="${esc(entry.id)}" data-action="research-approve">研究</button>
          <button type="button" class="btn btn-small btn-danger slang-research-action" data-id="${esc(entry.id)}" data-action="research-reject">拒绝</button>`;
      } else if (entry.state === 'pending_admission') {
        commands = `
          <button type="button" class="btn btn-small slang-research-action" data-id="${esc(entry.id)}" data-action="admission-review">查看并收录</button>
          <button type="button" class="btn btn-small btn-danger slang-research-action" data-id="${esc(entry.id)}" data-action="admission-reject">拒绝</button>`;
      } else if (['research_failed', 'research_interrupted'].includes(entry.state)) {
        commands = `<button type="button" class="btn btn-small slang-research-action" data-id="${esc(entry.id)}" data-action="research-retry">重试</button>`;
      }
      const actions = `<div class="asset-actions">
        <button type="button" class="btn btn-small slang-research-action" data-id="${esc(entry.id)}" data-action="detail">详情</button>
        ${commands}
      </div>`;
      return `<tr>
        <td><strong>${esc(entry.displayTerm)}</strong><small><code>${esc(entry.id)}</code></small></td>
        <td>${esc(formatChatTitle(entry.scopeChatKey, chatNameOf(entry.scopeChatKey)))}<small>${fmtTok(entry.occurrenceCount)} 次 · ${fmtTok(entry.speakerCount)} 人</small></td>
        <td title="${esc(evidence)}">${esc(evidence || '-')}</td>
        <td>${esc(entry.research?.meaning || '-')}${entry.researchError ? `<small>${esc(entry.researchError)}</small>` : ''}</td>
        <td>${esc(SLANG_RESEARCH_STATUS[entry.state] || entry.state)}</td>
        <td>${actions}</td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

export { slangRowsHtml, researchRowsHtml };
