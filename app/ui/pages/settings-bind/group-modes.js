'use strict';

function bindConversationOverrides(c, { api, $, esc, groupTools }) {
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
    if (!groupTools) return;
    const editor = groupTools.editor($, 'conversation', groupTools);
    const initial = editor.read();
    if (!initial) return;
    const allowIds = (c.allow?.groups || []).map(String);
    const extraIds = Object.keys(initial).filter((id) => !allowIds.includes(id));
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
      const map = editor.read();
      if (!map) return;
      modeSelect.value = Object.hasOwn(map, gid) ? map[gid] : defaultMode?.value || 'legacy';
    };
    conversationGroup.addEventListener('change', loadConversationGroup);
    modeSelect.addEventListener('change', () => {
      const gid = conversationGroup.value;
      if (!gid) return;
      editor.set(gid, modeSelect.value);
    });
    defaultMode?.addEventListener('change', () => {
      const gid = conversationGroup.value;
      const map = editor.read();
      if (gid && map && !Object.hasOwn(map, gid)) loadConversationGroup();
    });
    $('#conversation-group-clear-btn')?.addEventListener('click', () => {
      const gid = conversationGroup.value;
      if (!gid) return;
      if (editor.clear(gid)) loadConversationGroup();
    });
    loadConversationGroup();
  }
}

export { bindConversationOverrides };
