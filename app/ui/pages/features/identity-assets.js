import { esc } from '../../core/dom.js';

function identityRowsHtml(data, { fmtTok }) {
  if (!data?.exists) {
    return '<div class="empty-hint">尚未建立统一身份索引</div>';
  }
  const people = data?.entries || [];
  if (!people.length) return '<div class="empty-hint">统一身份库为空</div>';
  return `<div class="asset-table-wrap"><table class="asset-table">
    <thead><tr><th>QQ</th><th>首选名称</th><th>别名</th><th class="r">会话</th><th class="r">消息</th><th>好友</th><th>画像备注</th><th class="actions-col">操作</th></tr></thead>
    <tbody>${people.map((person) => {
      const aliases = [...new Set((person.aliases || []).map((item) =>
        typeof item === 'string' ? item : item?.alias).filter(Boolean))];
      return `<tr>
        <td><code>${esc(person.userId)}</code></td>
        <td>${esc(person.primaryName || '-')}</td>
        <td title="${esc(aliases.join(' / '))}">${esc(aliases.slice(0, 3).join(' / ') || '-')}</td>
        <td class="r">${fmtTok(person.chatCount)}</td>
        <td class="r">${fmtTok(person.messageCount)}</td>
        <td>${person.isFriend ? '是' : '否'}</td>
        <td>${esc(person.profileNote || '-')}${person.manuallyManaged ? '<small>人工维护</small>' : ''}</td>
        <td><div class="asset-actions">
          <button type="button" class="btn btn-small asset-edit" data-asset-id="${esc(person.userId)}">编辑</button>
          <button type="button" class="btn btn-small btn-danger asset-delete" data-asset-id="${esc(person.userId)}">删除</button>
        </div></td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

function memoryRowsHtml(data, { chatNameOf, fmtTime, formatChatTitle }) {
  const entries = data?.entries || [];
  if (!entries.length) return '<div class="empty-hint">当前没有会话记忆</div>';
  // 接口带 limit（默认 500，按最近更新截断）：截过就要说出来，否则用户以为"就这么多"
  // （2026-10-08 审查：limit 加了但界面没说）
  const total = Number(data?.total) || entries.length;
  const capped = total > entries.length
    ? `<div class="hint">共 ${total} 条，按最近更新只列前 ${entries.length} 条。</div>` : '';
  return `${capped}<div class="asset-table-wrap"><table class="asset-table">
    <thead><tr><th>会话</th><th>人物</th><th>印象</th><th>最近更新</th><th class="actions-col">操作</th></tr></thead>
    <tbody>${entries.map((entry, index) => `<tr>
      <td>${esc(formatChatTitle(entry.chatKey, chatNameOf(entry.chatKey)))}</td>
      <td><strong>${esc(entry.name || entry.userId)}</strong><small><code>${esc(entry.userId)}</code></small></td>
      <td>${esc((entry.impressions || []).map((item) => item.content).join('；') || '-')}</td>
      <td>${entry.updatedAt ? esc(fmtTime(entry.updatedAt)) : '-'}</td>
      <td><div class="asset-actions">
        <button type="button" class="btn btn-small asset-edit" data-asset-index="${index}">编辑</button>
        <button type="button" class="btn btn-small btn-danger asset-delete" data-asset-index="${index}">删除</button>
      </div></td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function assetChatOptionsHtml(selected, { chatNameOf, formatChatTitle, state }) {
  const keys = new Set([
    ...(state.chats || []).map((chat) => chat.key),
    ...((state.assetOverview?.memory?.items || []).map((chat) => chat.chatKey)),
    selected
  ].filter(Boolean));
  return [...keys].map((chatKey) =>
    `<option value="${esc(chatKey)}">${esc(formatChatTitle(chatKey, chatNameOf(chatKey)))}</option>`
  ).join('');
}

export { identityRowsHtml, memoryRowsHtml, assetChatOptionsHtml };
