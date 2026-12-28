import {
  toggleWriteSwitch, decidePendingApproval, resolveUnknownWriteOp, startQrLogin, pollQrOnce,
  stopQrPoll, setSettingsStatus, probePlugin, clearPluginSecretField, savePluginSettings
} from './plugin-settings.js';
import { browsePluginCatalog } from './plugin-browse.js';
import { $ } from '../core/dom.js';
import { safeRenderIndex } from './plugin-refresh.js';
import { askForConfirmation } from '../core/dom-util.js';
import { post, postPluginInstall, fileToBase64 } from './plugin-requests.js';
import { setStatus } from './plugin-status.js';

// 整个点击只使用一个异步处理器，保留确认、提交、按钮复位与刷新的顺序。
function createPluginClickHandler(model, refreshPlugins, setPickedFile) {
  const { pluginFilter } = model;
  return async (event) => {
    // ⚠️ **动作按钮要先判**：data-plugin-open 挂在整张卡上（点说明也能进详情），
    // 先判 open 的话，点卡里的「安装」会被当成"打开详情"（按钮永远装不上去）。
    const button = event.target?.closest?.('[data-plugin-action]');
    const opener = event.target?.closest?.('[data-plugin-open]');
    const closer = event.target?.closest?.('[data-plugin-close]');
    const tagChip = event.target?.closest?.('[data-plugin-tag]');
    if (!button) {
      const writeSwitch = event.target?.closest?.('[data-pd-write-switch]');
      if (writeSwitch) {
        event.preventDefault();
        const block = writeSwitch.closest?.('[data-pd-settings]');
        // checkbox 的 checked 在点击后已翻转：以翻转后的值为准
        await toggleWriteSwitch(
          block?.getAttribute?.('data-pd-settings') || '',
          writeSwitch.getAttribute('data-pd-write-switch') || '',
          writeSwitch.checked === true
        );
        return;
      }
      const pendingBtn = event.target?.closest?.('[data-pd-approve-pending]');
      if (pendingBtn) {
        event.preventDefault();
        const block = pendingBtn.closest?.('[data-pd-settings]');
        await decidePendingApproval(
          block?.getAttribute?.('data-pd-settings') || '',
          pendingBtn.getAttribute('data-pd-approve-pending') || '',
          pendingBtn.getAttribute('data-pd-decision') === 'reject' ? 'reject' : 'approve',
          Number(pendingBtn.getAttribute('data-pd-uses')) || 1
        );
        return;
      }
      const resolveOp = event.target?.closest?.('[data-pd-resolve-op]');
      if (resolveOp) {
        event.preventDefault();
        const block = resolveOp.closest?.('[data-pd-settings]');
        await resolveUnknownWriteOp(
          block?.getAttribute?.('data-pd-settings') || '',
          resolveOp.getAttribute('data-pd-resolve-op') || '',
          resolveOp.getAttribute('data-pd-executed') === '1'
        );
        return;
      }
      const qrLogin = event.target?.closest?.('[data-pd-qr-login]');
      if (qrLogin) {
        event.preventDefault();
        await startQrLogin(qrLogin.getAttribute('data-pd-qr-login') || '');
        return;
      }
      const qrPoll = event.target?.closest?.('[data-pd-qr-poll]');
      if (qrPoll) {
        event.preventDefault();
        await pollQrOnce(qrPoll.getAttribute('data-pd-qr-poll') || '');
        return;
      }
      const qrStop = event.target?.closest?.('[data-pd-qr-stop]');
      if (qrStop) {
        event.preventDefault();
        stopQrPoll();
        const block = qrStop.closest?.('[data-pd-settings]');
        const id = block?.getAttribute?.('data-pd-settings') || '';
        if (id) setSettingsStatus(id, '已取消等待扫码', '');
        return;
      }
      const probeBtn = event.target?.closest?.('[data-pd-probe]');
      if (probeBtn) {
        event.preventDefault();
        await probePlugin(probeBtn.dataset.pdProbe || '');
        return;
      }
      const secretClear = event.target?.closest?.('[data-pd-secret-clear]');
      if (secretClear) {
        event.preventDefault();
        const block = secretClear.closest?.('[data-pd-settings]');
        await clearPluginSecretField(block?.getAttribute?.('data-pd-settings') || '', secretClear.getAttribute('data-pd-secret-clear') || '');
        return;
      }
      const saveSettings = event.target?.closest?.('[data-pd-settings-save]');
      if (saveSettings) {
        event.preventDefault();
        await savePluginSettings(saveSettings.dataset.pdSettingsSave || '');
        return;
      }
      browsePluginCatalog(model, event, opener, closer, tagChip);
      return;
    }
    if (!$('#plugins-page')) return;   // 只在插件页生效
    if (button.dataset.pluginPage) {
      const value = button.dataset.pluginPage;
      const totalPages = Math.max(1, Number(button.closest('.plugin-pagination')?.dataset.pages) || 1);
      if (value === 'prev') pluginFilter.page = Math.max(1, (pluginFilter.page || 1) - 1);
      else if (value === 'next') pluginFilter.page = Math.min(totalPages, (pluginFilter.page || 1) + 1);
      else pluginFilter.page = Math.max(1, Number(value) || 1);
      safeRenderIndex(model);
      return;
    }
    const action = button.dataset.pluginAction;
    const id = button.dataset.pluginId || '';
    if (action === 'uninstall') {
      const ok = await askForConfirmation(`确定卸载插件「${id}」？代码会被移走。`);
      if (!ok) return;
      // 第二次问数据：默认保留（重装后还在），只有明确点「确定」才连凭据一起删
      const purge = await askForConfirmation(
        '同时删除这个插件的数据与凭据吗？\n\n'
        + '「确定」= 一并删除（重装后不会恢复）；「取消」= 只卸载代码，数据保留。'
      );
      button.disabled = true;
      try {
        await post('/api/plugins/uninstall', { id, confirm: true, purgeData: purge });
        setStatus(model, purge ? `已卸载 ${id}（代码与数据都已删除）` : `已卸载 ${id}（代码已移走，数据保留）`,
          { tone: 'success' });
      } catch (error) { setStatus(model, `卸载失败：${error?.message || error}`, { tone: 'error' }); }
      await refreshPlugins();
      return;
    }
    button.disabled = true;
    try {
      if (action === 'install' || action === 'upgrade') {
        if (action === 'upgrade') {
          // 先预览权限 diff：升级后权限面一变，旧授权就不能继续用了。
          setStatus(model, `正在检查 ${id} 的权限差异…`, { busy: true });
          const preview = await post('/api/plugins/upgrade-preview', { id });
          const diff = preview.diff;
          if (diff?.permissionChanged) {
            const lines = (diff.summary || []).join('\n') || '（权限面有变化）';
            const ok = await askForConfirmation(
              `升级 ${id} 会改变插件权限：\n\n${lines}\n\n`
              + '升级后相关写开关会自动关闭、对象级批准与待批会清空，需要重新授权。确认升级？'
            );
            if (!ok) {
              setStatus(model, '已取消升级', { tone: 'info' });
              button.disabled = false;
              return;
            }
            setStatus(model, `正在升级 ${id}…`, { busy: true });
            await post('/api/plugins/install', { id, expectedDiffHash: diff.diffHash });
          } else {
            setStatus(model, `正在升级 ${id}…`, { busy: true });
            await post('/api/plugins/install', { id });
          }
        } else {
          setStatus(model, `正在安装 ${id}…`, { busy: true });
          await postPluginInstall('/api/plugins/install', { id });
        }
        setStatus(model, action === 'upgrade'
          ? `已升级 ${id}（旧版留在 plugins/.backup-* 里，确认没问题可以删）`
          : `已安装 ${id} —— 还要点「启用」才会跑（装上 ≠ 授权）`, { tone: 'success' });
      } else if (action === 'install-file') {
        const file = model.pendingPluginFile;
        if (!file) { setStatus(model, '先选一个包文件', { tone: 'error' }); button.disabled = false; return; }
        if (Number(file.size || 0) > 5 * 1024 * 1024) { setStatus(model, '文件超过 5MB 上限', { tone: 'error' }); button.disabled = false; return; }
        setStatus(model, `正在读取 ${file.name}…`, { busy: true });
        const base64 = await fileToBase64(file);
        setStatus(model, '正在校验并换入…', { busy: true });
        const result = await postPluginInstall('/api/plugins/install-file', { fileName: file.name, base64 });
        setStatus(model, `已装 ${result.id} v${result.version}（来源：本地文件：${result.fileName}）`
          + `｜包内容 sha256 ${String(result.sha256 || '').slice(0, 16)}…`, { tone: 'success' });
        // 装完直接问要不要启用：小白最容易卡在"装完了以为就好了"
        if (await askForConfirmation(`「${result.id}」已经装上了。现在就启用它吗？（启用后模型才能用它的工具）`)) {
          await post('/api/plugins/toggle', { id: result.id, enabled: true });
          setStatus(model, `已启用 ${result.id}`, { tone: 'success' });
        }
        setPickedFile(null);
      } else if (action === 'install-url') {
        // 手动填地址：地址与 sha256 两项都要，且当场校验形状 —— 让用户在点之前就知道缺东西，
        // 而不是等服务端报"必须提供 sha256"
        const url = String($('#plugins-manual-url')?.value || '').trim();
        const sha256 = String($('#plugins-manual-sha')?.value || '').trim().toLowerCase();
        if (!/^https?:\/\//i.test(url)) { setStatus(model, '地址要以 http:// 或 https:// 开头', { tone: 'error' }); button.disabled = false; return; }
        if (!/^[0-9a-f]{64}$/.test(sha256)) { setStatus(model, 'sha256 要填 64 位十六进制（打包脚本会打印）', { tone: 'error' }); button.disabled = false; return; }
        setStatus(model, '正在下载并校验…', { busy: true });
        const result = await postPluginInstall('/api/plugins/install', { url, sha256 });
        setStatus(model, `已安装 ${result?.id || ''} —— 还要点「启用」才会跑（装上 ≠ 授权）`, { tone: 'success' });
      } else if (action === 'enable' || action === 'disable') {
        await post('/api/plugins/toggle', { id, enabled: action === 'enable' });
        setStatus(model, `${action === 'enable' ? '已启用' : '已停用'} ${id}`, { tone: 'success' });
      } else if (action === 'rollback') {
        const ok = await askForConfirmation(`把「${id}」回退到上一次升级前的版本？当前版本会被挪到 plugins/.removed-* 里（不删）。`);
        if (!ok) { button.disabled = false; return; }
        const result = await post('/api/plugins/rollback', { id });
        setStatus(model, `已回退 ${id} 到 ${result.rolledBackTo}${result.version ? `（v${result.version}）` : ''}`, { tone: 'success' });
      } else if (action === 'reload') {
        await post('/api/plugins/reload', { id });
        setStatus(model, `已重载 ${id}`, { tone: 'success' });
      }
    } catch (error) {
      setStatus(model, error?.cancelled ? '已取消升级' : `操作失败：${error?.message || error}`,
        { tone: error?.cancelled ? 'info' : 'error' });
    } finally {
      // 「安装 / 装这个文件」是**静态骨架**里的按钮，不会被 refreshPlugins 重画 ——
      // 不复位的话，装完一次（或失败一次）就永久变灰，连重试都点不了。
      // 文件那个按钮的语义是"选了文件才能点"，所以跟着 pendingPluginFile 走。
      if (action === 'install-url') button.disabled = false;
      else if (action === 'install-file') button.disabled = !model.pendingPluginFile;
    }
    await refreshPlugins();
  };
}

export { createPluginClickHandler };
