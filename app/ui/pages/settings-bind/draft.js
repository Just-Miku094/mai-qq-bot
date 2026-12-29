'use strict';

function bindPersonaDraftInputs({ $, $$, state, applyPersonaDraft, syncPersonaButtons }) {
  // 模型目录“支持图片输入/不支持图片输入”徽标开关
  function applyShowVision() {
    const show = state.config?.ui?.showVision !== false;
    $$('.vbadge').forEach((el) => { el.hidden = !show; });
  }
  applyShowVision();

  // ── 人设区块事件 ──
  // 附加规则/交流策略：变化很便宜（卡库有指纹、解析有缓存），即时同步
  for (const selector of ['#cfg-customrules', '#cfg-behavior-profile']) {
    $(selector)?.addEventListener('input', syncPersonaButtons);
    $(selector)?.addEventListener('change', syncPersonaButtons);
  }
  // 用户手动改交流策略后，点卡只换正文、不把刚选的档位吞掉（applyPersonaDraft 会消费并清掉）
  $('#cfg-behavior-profile')?.addEventListener('change', () => { state.personaProfileTouched = true; });
  // 角色正文：整段正文每敲一键都要重画分节视图（约 10ms），打字时按 140ms 合并成一次；
  // 失焦/提交立刻同步，不会留下过期视图。
  $('#cfg-roletext')?.addEventListener('input', () => {
    if (state.personaViewTimer) clearTimeout(state.personaViewTimer);
    state.personaViewTimer = setTimeout(() => { state.personaViewTimer = null; syncPersonaButtons(); }, 140);
  });
  $('#cfg-roletext')?.addEventListener('change', () => {
    if (state.personaViewTimer) { clearTimeout(state.personaViewTimer); state.personaViewTimer = null; }
    syncPersonaButtons();
  });
  // 卡库：点一张卡（或回车/空格）就把它的正文填进草稿。事件挂在容器上 ——
  // syncPersonaButtons 会重画卡库，挂在卡片上会被重画冲掉。
  const personaGrid = $('#persona-grid');
  if (personaGrid) {
    const pickCard = (target) => {
      const card = target?.closest?.('.persona-card');
      const id = card?.dataset?.personaId;
      const tpl = id ? state.personaTemplates[id] : null;
      if (tpl) applyPersonaDraft(tpl, id);
    };
    personaGrid.addEventListener('click', (event) => pickCard(event.target));
    personaGrid.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pickCard(event.target); }
    });
  }
}

export { bindPersonaDraftInputs };
