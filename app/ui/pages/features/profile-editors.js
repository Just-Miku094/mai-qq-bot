import { api } from '../../core/api.js';
import { esc } from '../../core/dom.js';

function editIdentityAsset(entry, {
  closeModelModal, modelModalShell, assetChatOptions, withAssetWrite, finishAssetMutation
}) {
  const editing = Boolean(entry);
  const overlay = modelModalShell({
    head: editing ? '编辑人物' : '新增人物',
    body: `
      <div class="field-row">
        <div class="field"><label>QQ 号</label><input type="text" id="asset-person-uin" inputmode="numeric" value="${esc(entry?.userId || '')}" ${editing ? 'readonly' : ''} /></div>
        <div class="field"><label>首选名称</label><input type="text" id="asset-person-name" maxlength="60" value="${esc(entry?.primaryName || '')}" /></div>
      </div>
      <div class="field"><label>来源会话</label><input type="text" id="asset-person-chat" list="asset-chat-options" value="${esc(entry?.sourceChatKey || '')}" placeholder="group:群号 或 private:QQ号" /><datalist id="asset-chat-options">${assetChatOptions(entry?.sourceChatKey)}</datalist></div>
      <div class="field"><label>画像备注</label><textarea id="asset-person-note">${esc(entry?.profileNote || '')}</textarea></div>
      <div class="checkbox-row"><input type="checkbox" id="asset-person-friend" ${entry?.isFriend ? 'checked' : ''} /><label for="asset-person-friend">标记为好友</label></div>`,
    foot: '<button class="btn" id="asset-editor-cancel">取消</button><button class="btn btn-primary" id="asset-editor-save">保存</button>'
  });
  overlay.querySelector('#asset-editor-cancel').addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#asset-editor-save').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const userId = overlay.querySelector('#asset-person-uin').value.trim();
      const body = {
        userId,
        primaryName: overlay.querySelector('#asset-person-name').value,
        chatKey: overlay.querySelector('#asset-person-chat').value.trim(),
        profileNote: overlay.querySelector('#asset-person-note').value,
        isFriend: overlay.querySelector('#asset-person-friend').checked
      };
      await withAssetWrite(async () => {
        await api(
          editing
            ? `/api/assets/identities/${encodeURIComponent(entry.userId)}`
            : '/api/assets/identities',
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

function editMemoryAsset(entry, {
  closeModelModal, modelModalShell, assetChatOptions, withAssetWrite, finishAssetMutation
}) {
  const editing = Boolean(entry);
  const overlay = modelModalShell({
    head: editing ? '编辑人物记忆' : '新增人物记忆',
    body: `
      <div class="field"><label>会话</label><input type="text" id="asset-memory-chat" list="asset-memory-chat-options" value="${esc(entry?.chatKey || '')}" ${editing ? 'readonly' : ''} placeholder="group:群号 或 private:QQ号" /><datalist id="asset-memory-chat-options">${assetChatOptions(entry?.chatKey)}</datalist></div>
      <div class="field-row">
        <div class="field"><label>QQ 号</label><input type="text" id="asset-memory-uin" inputmode="numeric" value="${esc(entry?.userId || '')}" ${editing ? 'readonly' : ''} /></div>
        <div class="field"><label>名称</label><input type="text" id="asset-memory-name" maxlength="60" value="${esc(entry?.name || '')}" /></div>
      </div>
      <div class="field"><label>${editing ? '印象内容（一行一条）' : '记忆内容'}</label><textarea id="asset-memory-content" class="feature-long-text">${esc(editing ? (entry?.impressions || []).map((item) => item.content).join('\n') : '')}</textarea></div>`,
    foot: '<button class="btn" id="asset-editor-cancel">取消</button><button class="btn btn-primary" id="asset-editor-save">保存</button>'
  });
  overlay.querySelector('#asset-editor-cancel').addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#asset-editor-save').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const content = overlay.querySelector('#asset-memory-content').value;
      const body = {
        chatKey: overlay.querySelector('#asset-memory-chat').value.trim(),
        userId: overlay.querySelector('#asset-memory-uin').value.trim(),
        name: overlay.querySelector('#asset-memory-name').value
      };
      if (editing) body.impressions = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      else body.content = content;
      await withAssetWrite(async () => {
        await api('/api/assets/memory', {
          method: editing ? 'PUT' : 'POST',
          body: JSON.stringify(body)
        });
        await finishAssetMutation(overlay);
      });
    } catch (error) {
      alert(`保存失败：${error.message}`);
      button.disabled = false;
    }
  });
}

export { editIdentityAsset, editMemoryAsset };
