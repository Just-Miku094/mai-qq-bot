'use strict';

function bindConversationOptions({ $ }) {
  // ── 对话模式：分段切换器只展示当前模式相关参数 ──
  const conversationModeInput = $('#cfg-conversation-mode');
  const conversationModeShell = $('#conversation-mode-shell');
  const conversationModeHint = $('#conversation-trigger-hint');
  const triggerHints = {
    legacy: '每批消息都依据以下档位决定是否启动。',
    threaded: '没有有效续接线程时使用以下档位；续接对象直接进入运行。',
    lifecycle: '没有活动生命周期时使用以下档位；生命周期内消息不再受档位拦截。'
  };
  const syncConversationMode = (mode) => {
    const next = ['legacy', 'threaded', 'lifecycle'].includes(mode) ? mode : 'legacy';
    if (conversationModeInput) conversationModeInput.value = next;
    if (conversationModeShell) {
      conversationModeShell.dataset.mode = next;
      conversationModeShell.className = `conversation-mode-shell mode-${next}`;
    }
    document.querySelectorAll('[data-conversation-mode]').forEach((button) => {
      const active = button.dataset.conversationMode === next;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-conversation-panel]').forEach((panel) => {
      const active = panel.dataset.conversationPanel === next;
      panel.classList.toggle('hidden', !active);
      panel.setAttribute('aria-hidden', active ? 'false' : 'true');
    });
    if (conversationModeHint) conversationModeHint.textContent = triggerHints[next];
  };
  document.querySelectorAll('[data-conversation-mode]').forEach((button) => {
    button.addEventListener('click', () => {
      syncConversationMode(button.dataset.conversationMode);
      conversationModeInput?.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
  syncConversationMode(conversationModeInput?.value);

  const ioProfile = $('#cfg-store-ioprofile'), ioCustom = $('#cfg-store-iocustom');
  const syncIo = () => { if (ioCustom) ioCustom.hidden = ioProfile?.value !== 'custom'; };
  ioProfile?.addEventListener('change', syncIo); syncIo();
}

export { bindConversationOptions };
