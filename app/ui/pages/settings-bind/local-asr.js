'use strict';

function bindLocalTranscriptionActions({ loadSettings, renderSettings, api, askForConfirmation, $, esc }) {
  // 「安装本机转写」：POST 起安装，然后轮询状态把进度写到那块 hint 里
  const installBtn = $('#asr-install-btn');
  if (installBtn) installBtn.addEventListener('click', async () => {
    const box = $('#asr-install-progress');
    const hint = $('#asr-install-hint');
    const paint = (st) => {
      if (!box) return;
      box.hidden = false;
      if (st.running) {
        const pct = st.percent != null ? ` ${st.percent}%` : '';
        box.textContent = `安装中：${st.phase || '准备中'}${pct}…（日志在下面，装完自动生效）`;
      }
    };
    installBtn.disabled = true;
    if (hint) hint.textContent = '正在启动安装…';
    try {
      await api('/api/asr/install', { method: 'POST' });
      // 轮询到结束（最多 35 分钟；构建 + 466MB 下载都算上）
      const deadline = Date.now() + 35 * 60 * 1000;
      for (;;) {
        const st = await api('/api/asr/install-status');
        paint(st);
        if (!st.running) {
          if (st.ok) {
            const msg = `安装完成 ✓ 已生效。<br><span class="muted">${esc((st.log || []).slice(-3).join(' / '))}</span>`;
            if (hint) hint.textContent = '';
            await loadSettings().catch(() => {});   // 重新拉配置：装完的路径要立刻显示出来
            renderSettings();
            // 重画会把上面那块提示连同节点一起换掉 —— 重画后再写一次（同「保存设置」提示的处理）
            const after = $('#asr-install-progress');
            if (after) { after.hidden = false; after.innerHTML = msg; }
          } else if (box) {
            box.innerHTML = `安装失败：${esc(st.error || '看上面的输出')}<br><span class="muted">${esc((st.log || []).slice(-4).join(' / '))}</span>`;
          }
          break;
        }
        if (Date.now() > deadline) { if (box) box.textContent = '等待超时，可刷新页面看最新状态。'; break; }
        await new Promise((r) => setTimeout(r, 2000));
      }
    } catch (error) {
      if (box) { box.hidden = false; box.textContent = `启动失败：${String(error?.message ?? error)}`; }
    } finally {
      installBtn.disabled = false;
    }
  });

  // 「删除本机转写」：删的是托管目录（模型 + 构建产物），删前先确认
  const uninstallBtn = $('#asr-uninstall-btn');
  if (uninstallBtn) uninstallBtn.addEventListener('click', async () => {
    const box = $('#asr-install-progress');
    const ok = await askForConfirmation(`删除本机转写会移除已下载的模型与构建产物（约 500MB），配置里的路径也会清空。
之后语音消息会退回「听不了语音」，随时可以重新安装。

注意：只有安装脚本放在 <数据目录>/asr 里的文件会被删；你自己另外装的 whisper.cpp 或模型不会被碰。`
    );
    if (!ok) return;
    uninstallBtn.disabled = true;
    if (box) { box.hidden = false; box.textContent = '正在删除…'; }
    try {
      const res = await api('/api/asr/uninstall', { method: 'POST', body: JSON.stringify({ confirm: true }) });
      const mb = res?.freedBytes ? `，释放 ${(res.freedBytes / 1048576).toFixed(0)}MB` : '';
      const kept = (res?.keptOutside || []).length
        ? `<br><span class="muted">这些不在托管目录里，没有删除：${esc((res.keptOutside || []).join(' / '))}</span>`
        : '';
      const msg = `已完整卸载本机转写${mb}。${kept}`;
      await loadSettings().catch(() => {});
      renderSettings();
      const after = $('#asr-install-progress');
      if (after) { after.hidden = false; after.innerHTML = msg; }
    } catch (error) {
      if (box) box.textContent = `删除失败：${String(error?.message ?? error)}`;
    } finally {
      uninstallBtn.disabled = false;
    }
  });
}

export { bindLocalTranscriptionActions };
