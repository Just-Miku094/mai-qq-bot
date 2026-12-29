import { api } from '../../core/api.js';
import { SLANG_RESEARCH_STATUS } from '../../core/constants.js';
import { esc } from '../../core/dom.js';

async function applyResearchDecision(entry, action, {
  askForConfirmation, state, openSlangResearchDetail, openSlangAdmissionEditor,
  loadAssetObservatory
}) {
  if (action === 'detail') return openSlangResearchDetail(entry.id);
  if (action === 'admission-review') return openSlangAdmissionEditor(entry);
  const reject = action.endsWith('reject');
  const retry = action === 'research-retry';
  if (
    !retry
    && !await askForConfirmation(reject ? '拒绝这条黑话记录？' : '批准消耗模型 Token 研究这个词条？')
  ) {
    return;
  }
  const path = retry
    ? `/api/slang-pilot/discoveries/${encodeURIComponent(entry.id)}/retry`
    : action.startsWith('research-')
      ? `/api/slang-pilot/discoveries/${encodeURIComponent(entry.id)}/research-decision`
      : `/api/slang-pilot/discoveries/${encodeURIComponent(entry.id)}/admission-decision`;
  await api(path, {
    method: 'POST',
    body: JSON.stringify(retry ? {} : {
      decision: reject ? 'reject' : 'approve'
    })
  });
  state.assetOverview = null;
  state.assetDetail = null;
  await loadAssetObservatory();
}

async function showResearchDetail(id, {
  closeModelModal, modelModalShell, chatNameOf, fmtTime, fmtTok, formatChatTitle
}) {
  const data = await api(`/api/slang-pilot/discoveries/${encodeURIComponent(id)}`);
  const entry = data.discovery;
  const research = entry.research || {};
  const evidence = (entry.evidence || []).map((item) => `
    <tr><td>${esc(fmtTime(item.at))}</td><td>${esc(item.senderName || item.senderId || '-')}</td><td>${esc(item.text || '-')}</td></tr>
  `).join('');
  const events = (entry.events || []).map((item) => `
    <tr><td>${esc(fmtTime(item.createdAt))}</td><td>${esc(item.stage)}</td><td>${esc(item.decision)}</td><td>${esc(item.decidedBy || '-')}</td></tr>
  `).join('');
  const overlay = modelModalShell({
    head: `黑话研究 · ${entry.displayTerm}`,
    body: `
      <div class="field-row">
        <div class="field"><label>状态</label><div>${esc(SLANG_RESEARCH_STATUS[entry.state] || entry.state)}</div></div>
        <div class="field"><label>来源</label><div>${esc(formatChatTitle(entry.scopeChatKey, chatNameOf(entry.scopeChatKey)))}</div></div>
        <div class="field"><label>统计</label><div>${fmtTok(entry.occurrenceCount)} 次 · ${fmtTok(entry.speakerCount)} 人</div></div>
      </div>
      ${research.meaning ? `<div class="field"><label>研究结论</label><div>${esc(research.meaning)}</div></div>` : ''}
      ${research.usage ? `<div class="field"><label>使用方式</label><div>${esc(research.usage)}</div></div>` : ''}
      ${research.risk ? `<div class="field"><label>误用风险</label><div>${esc(research.risk)}</div></div>` : ''}
      <div class="field"><label>证据</label><div class="asset-table-wrap"><table class="asset-table">
        <thead><tr><th>时间</th><th>发言人</th><th>原文</th></tr></thead>
        <tbody>${evidence || '<tr><td colspan="3">无</td></tr>'}</tbody>
      </table></div></div>
      <div class="field"><label>来源链接</label><div>${(entry.researchSources || []).map((url) => `<div><code>${esc(url)}</code></div>`).join('') || '-'}</div></div>
      <div class="field"><label>Token</label><div>${fmtTok(entry.researchUsage?.totalTokens || 0)}</div></div>
      <div class="field"><label>审批记录</label><div class="asset-table-wrap"><table class="asset-table">
        <thead><tr><th>时间</th><th>阶段</th><th>决定</th><th>操作者</th></tr></thead>
        <tbody>${events || '<tr><td colspan="4">无</td></tr>'}</tbody>
      </table></div></div>`,
    foot: '<button class="btn btn-primary" id="slang-detail-close">关闭</button>'
  });
  overlay.querySelector('#slang-detail-close').addEventListener('click', () =>
    closeModelModal(overlay));
}

function editSlangAdmission(entry, { closeModelModal, modelModalShell, withAssetWrite, finishAssetMutation }) {
  const research = entry.research || {};
  const overlay = modelModalShell({
    head: '审核黑话研究结果',
    body: `
      <div class="field"><label>词条</label><input type="text" id="slang-admit-content" maxlength="80" value="${esc(research.canonical || entry.displayTerm)}" /></div>
      <div class="field"><label>含义</label><textarea id="slang-admit-meaning">${esc(research.meaning || '')}</textarea></div>
      <div class="field"><label>使用方式</label><textarea id="slang-admit-usage">${esc(research.usage || '')}</textarea></div>
      <div class="field"><label>例句</label><textarea id="slang-admit-example">${esc(research.example || '')}</textarea></div>
      <div class="field"><label>误用风险</label><textarea id="slang-admit-risk">${esc(research.risk || '')}</textarea></div>
      <div class="field"><label>使用范围</label><select id="slang-admit-scope">
        <option value="chat-private" ${research.recommendedScope === 'global-safe' ? '' : 'selected'}>仅来源群</option>
        <option value="global-safe" ${research.recommendedScope === 'global-safe' ? 'selected' : ''}>全局可用</option>
      </select></div>`,
    foot: '<button class="btn" id="slang-admit-cancel">取消</button><button class="btn btn-primary" id="slang-admit-save">加入候选库</button>'
  });
  overlay.querySelector('#slang-admit-cancel').addEventListener('click', () =>
    closeModelModal(overlay));
  overlay.querySelector('#slang-admit-save').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await withAssetWrite(async () => {
        await api(
          `/api/slang-pilot/discoveries/${encodeURIComponent(entry.id)}/admission-decision`,
          {
            method: 'POST',
            body: JSON.stringify({
              decision: 'approve',
              edits: {
                content: overlay.querySelector('#slang-admit-content').value,
                meaning: overlay.querySelector('#slang-admit-meaning').value,
                usage: overlay.querySelector('#slang-admit-usage').value,
                example: overlay.querySelector('#slang-admit-example').value,
                risk: overlay.querySelector('#slang-admit-risk').value,
                scope: overlay.querySelector('#slang-admit-scope').value
              }
            })
          }
        );
        await finishAssetMutation(overlay);
      });
    } catch (error) {
      alert(`收录失败：${error.message}`);
      button.disabled = false;
    }
  });
}

export { applyResearchDecision, showResearchDetail, editSlangAdmission };
