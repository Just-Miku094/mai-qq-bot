import { api } from '../../core/api.js';
import { esc } from '../../core/dom.js';

function editStickerAsset(entry, {
  closeModelModal, modelModalShell, readAssetImage, withAssetWrite, finishAssetMutation
}) {
  const editing = Boolean(entry);
  const overlay = modelModalShell({
    head: editing ? '编辑表情包' : '新增表情包',
    body: `
      ${editing ? '' : `
      <div class="field"><label>图片文件</label><input type="file" id="asset-sticker-file" accept="image/png,image/jpeg,image/gif,image/webp" /></div>
      <div class="field"><label>图片 URL</label><input type="text" id="asset-sticker-url" placeholder="未选择文件时使用" /></div>`}
      <div class="field"><label>名称</label><input type="text" id="asset-sticker-desc" maxlength="80" value="${esc(entry?.desc || '')}" /></div>
      <div class="field"><label>自动备注</label><textarea id="asset-sticker-note">${esc(entry?.localNote || '')}</textarea></div>
      <div class="field"><label>标签</label><input type="text" id="asset-sticker-tags" value="${esc((entry?.tags || []).join(', '))}" /></div>
      <div class="field"><label>使用场景</label><textarea id="asset-sticker-usage">${esc(entry?.usage || '')}</textarea></div>`,
    foot: '<button class="btn" id="asset-editor-cancel">取消</button><button class="btn btn-primary" id="asset-editor-save">保存</button>'
  });
  overlay.querySelector('#asset-editor-cancel').addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#asset-editor-save').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const body = {
        desc: overlay.querySelector('#asset-sticker-desc').value,
        localNote: overlay.querySelector('#asset-sticker-note').value,
        tags: overlay.querySelector('#asset-sticker-tags').value
          .split(/[,，\s]+/).map((tag) => tag.trim()).filter(Boolean),
        usage: overlay.querySelector('#asset-sticker-usage').value
      };
      if (!editing) {
        body.imageUrl = overlay.querySelector('#asset-sticker-url').value.trim();
        body.imageDataUrl = await readAssetImage(
          overlay.querySelector('#asset-sticker-file').files?.[0]
        );
      }
      await withAssetWrite(async () => {
        await api(
          editing
            ? `/api/assets/stickers/${encodeURIComponent(entry.id)}`
            : '/api/assets/stickers',
          { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) }
        );
        await finishAssetMutation(overlay);
      });
    } catch (error) {
      alert(`保存失败：${error.message}`);
      button.disabled = false;
    }
  });
}

function editSlangAsset(entry, {
  closeModelModal, modelModalShell, assetChatOptions, withAssetWrite, finishAssetMutation
}) {
  const editing = Boolean(entry);
  const overlay = modelModalShell({
    head: editing ? '编辑黑话' : '新增黑话',
    body: `
      <div class="field-row">
        <div class="field"><label>词条</label><input type="text" id="asset-slang-content" maxlength="80" value="${esc(entry?.content || '')}" /></div>
        <div class="field"><label>状态</label><select id="asset-slang-state">
          <option value="candidate" ${entry?.status === 'candidate' || !entry ? 'selected' : ''}>候选</option>
          <option value="confirmed" ${entry?.status === 'confirmed' ? 'selected' : ''}>已确认</option>
          <option value="rejected" ${entry?.status === 'rejected' ? 'selected' : ''}>已拒绝</option>
        </select></div>
      </div>
      <div class="field"><label>含义</label><textarea id="asset-slang-meaning">${esc(entry?.meaning || '')}</textarea></div>
      <div class="field"><label>使用方式</label><textarea id="asset-slang-usage">${esc(entry?.usage || '')}</textarea></div>
      <div class="field"><label>例句</label><textarea id="asset-slang-example">${esc(entry?.example || '')}</textarea></div>
      <div class="field"><label>误用风险</label><textarea id="asset-slang-risk">${esc(entry?.risk || '')}</textarea></div>
      <div class="field-row">
        <div class="field"><label>使用范围</label><select id="asset-slang-scope">
          <option value="global-safe" ${entry?.scope === 'chat-private' ? '' : 'selected'}>全局可用</option>
          <option value="chat-private" ${entry?.scope === 'chat-private' ? 'selected' : ''}>仅来源会话</option>
        </select></div>
        <div class="field"><label>来源会话</label><input type="text" id="asset-slang-chat" list="asset-slang-chat-options" value="${esc(entry?.scopeChatKey || '')}" placeholder="group:群号" /><datalist id="asset-slang-chat-options">${assetChatOptions(entry?.scopeChatKey)}</datalist></div>
      </div>`,
    foot: '<button class="btn" id="asset-editor-cancel">取消</button><button class="btn btn-primary" id="asset-editor-save">保存</button>'
  });
  overlay.querySelector('#asset-editor-cancel').addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#asset-editor-save').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const body = {
        content: overlay.querySelector('#asset-slang-content').value,
        status: overlay.querySelector('#asset-slang-state').value,
        meaning: overlay.querySelector('#asset-slang-meaning').value,
        usage: overlay.querySelector('#asset-slang-usage').value,
        example: overlay.querySelector('#asset-slang-example').value,
        risk: overlay.querySelector('#asset-slang-risk').value,
        scope: overlay.querySelector('#asset-slang-scope').value,
        scopeChatKey: overlay.querySelector('#asset-slang-chat').value.trim()
      };
      await withAssetWrite(async () => {
        await api(
          editing
            ? `/api/assets/slang/${encodeURIComponent(entry.id)}`
            : '/api/assets/slang',
          { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) }
        );
        await finishAssetMutation(overlay);
      });
    } catch (error) {
      alert(`保存失败：${error.message}`);
      button.disabled = false;
    }
  });
}

export { editStickerAsset, editSlangAsset };
