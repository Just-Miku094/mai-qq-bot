'use strict';

function bindModelSelectors({
  bindModelReplacementControls, bindKeyToggles, $, openMemoryModelPicker, openModelPicker
}) {
  // ── 记忆整理区块事件 ──
  const memUseChat = $('#cfg-mem-usechat');
  if (memUseChat) memUseChat.addEventListener('change', () => {
    const box = $('#mem-model-box');
    if (box) box.hidden = memUseChat.checked;
  });
  const memModelPick = $('#cfg-mem-model-pick');
  if (memModelPick) memModelPick.addEventListener('click', () => openMemoryModelPicker());
  // ── 模型 API 区块事件 ──
  // 密钥输入框的「显示 / 隐藏」已抽到 ui/pages/key-toggles.js（该文件顶到 max-lines 上限）：
  // 表在那边，新增一处密钥只要往 KEY_TOGGLES 里加一行 + 接一条受守卫的回读端点。
  bindKeyToggles();
  // 点击文本框弹出选择模态框（无“选择”按钮）
  bindModelReplacementControls();
  const modelPickInput = $('#cfg-model-pick');
  if (modelPickInput) modelPickInput.addEventListener('click', () => openModelPicker());
}

export { bindModelSelectors };
