'use strict';

function bindConversationOverrides(c, { api, $, esc }) {
  // ── 对话机制：全局默认 + 分群覆盖 ──
  const conversationUnified = $('#cfg-conversation-unified');
  if (conversationUnified) conversationUnified.addEventListener('change', () => {
    const wrap = $('#conversation-pergroup-wrap');
    if (wrap) wrap.hidden = conversationUnified.checked;
  });
  const conversationGroup = $('#conversation-group-select');
  if (conversationGroup) {
    const modeSelect = $('#conversation-group-mode');
    const defaultMode = $('#cfg-conversation-mode');
    const jsonEl = $('#conversation-group-json');
    const readMap = () => { try { return JSON.parse(jsonEl.value || '{}'); } catch { return {}; } };
    const writeMap = (map) => { jsonEl.value = JSON.stringify(map); };
    const allowIds = (c.allow?.groups || []).map(String);
    const extraIds = Object.keys(readMap()).filter((id) => !allowIds.includes(id));
    const ids = [...allowIds, ...extraIds];
    conversationGroup.innerHTML = ids.length
      ? ids.map((id) => `<option value="${esc(id)}">${esc(id)}${extraIds.includes(id) ? '（已不在白名单）' : ''}</option>`).join('')
      : '<option value="">（白名单为空，先去「白名单」页签加群）</option>';
    api('/api/onebot/groups').then((data) => {
      const names = new Map((data.groups || []).map((group) => [String(group.id), group.name]));
      conversationGroup.querySelectorAll('option').forEach((option) => {
        const name = names.get(option.value);
        if (name) option.textContent = `${name}（${option.value}）${extraIds.includes(option.value) ? ' · 已不在白名单' : ''}`;
      });
    }).catch(() => {});
    const loadConversationGroup = () => {
      const gid = conversationGroup.value;
      const map = readMap();
      modeSelect.value = map[gid] || defaultMode?.value || 'legacy';
    };
    conversationGroup.addEventListener('change', loadConversationGroup);
    modeSelect.addEventListener('change', () => {
      const gid = conversationGroup.value;
      if (!gid) return;
      const map = readMap();
      map[gid] = modeSelect.value;
      writeMap(map);
    });
    defaultMode?.addEventListener('change', () => {
      const gid = conversationGroup.value;
      if (gid && readMap()[gid] === undefined) loadConversationGroup();
    });
    $('#conversation-group-clear-btn')?.addEventListener('click', () => {
      const gid = conversationGroup.value;
      if (!gid) return;
      const map = readMap();
      delete map[gid];
      writeMap(map);
      loadConversationGroup();
    });
    loadConversationGroup();
  }
}

export { bindConversationOverrides };
