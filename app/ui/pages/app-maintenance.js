import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';

async function fetchBackupStatus({ askForConfirmation, fmtTime }) {
  const box = $('#control-backup-status');
  if (!box) return;
  box.className = 'control-result muted';
  box.textContent = '正在读取备份状态…';
  try {
    const data = await api('/api/backup/status');
    const files = Array.isArray(data.files) ? data.files : [];
    const mb = (bytes) => `${(Number(bytes || 0) / 1048576).toFixed(1)} MB`;
    box.className = 'control-result';
    box.innerHTML = `
      <div class="muted">目录：${esc(data.dir || '-')} · 密钥：${data.keyExists ? '已找到' : '未找到'}</div>
      <div class="table-wrap u-mt-8"><table class="usage-table">
        <thead><tr><th>备份文件</th><th>大小</th><th>时间</th><th></th></tr></thead>
        <tbody>${files.length ? files.map((file) => `<tr>
          <td>${esc(file.name)}</td>
          <td>${esc(mb(file.bytes))}</td>
          <td>${esc(fmtTime(file.mtime))}</td>
          <td><div class="settings-actions u-m-0">
            <button type="button" class="btn btn-small" data-backup-verify="${esc(file.name)}">校验</button>
            <button type="button" class="btn btn-small btn-danger" data-backup-restore="${esc(file.name)}">恢复</button>
          </div></td>
        </tr>`).join('') : '<tr><td colspan="4" class="muted">还没有备份文件</td></tr>'}</tbody>
      </table></div>
      ${data.restoreCli ? `<div class="hint u-mt-8">恢复（SSH）：<code>${esc(data.restoreCli)}</code></div>` : ''}`;
    box.querySelectorAll('[data-backup-verify]').forEach((button) => {
      button.addEventListener('click', async () => {
        button.disabled = true;
        const out = $('#control-backup-output');
        if (out) { out.className = 'control-result muted'; out.textContent = '正在校验备份（dry-run）…'; }
        try {
          const result = await api('/api/backup/verify', {
            method: 'POST', body: JSON.stringify({ file: button.dataset.backupVerify })
          });
          if (out) {
            out.className = `control-result ${result.ok ? 'success' : 'error'}`;
            out.textContent = String(result.output || (result.ok ? '校验通过' : '校验失败')).slice(0, 4000);
          }
        } catch (error) {
          if (out) { out.className = 'control-result error'; out.textContent = `校验失败：${error.message}`; }
        } finally {
          button.disabled = false;
        }
      });
    });
    box.querySelectorAll('[data-backup-restore]').forEach((button) => {
      button.addEventListener('click', async () => {
        const file = button.dataset.backupRestore;
        const out = $('#control-backup-output');
        if (!await askForConfirmation(`恢复会用「${file}」覆盖当前数据目录。\n\n恢复前数据会留档到 data.pre-restore-*；服务会短暂停止并重启，控制台可能断开几秒。继续？`)) return;
        if (!await askForConfirmation('最后确认：真的执行恢复？恢复期间机器人离线，完成后刷新控制台。')) return;
        button.disabled = true;
        if (out) { out.className = 'control-result muted'; out.textContent = '恢复已排队，等待服务重启…'; }
        try {
          const result = await api('/api/backup/restore', {
            method: 'POST', body: JSON.stringify({ confirm: true, file })
          });
          if (out) { out.className = 'control-result success'; out.textContent = result.note || '恢复已排队'; }
        } catch (error) {
          if (out) {
            out.className = 'control-result error';
            out.textContent = `恢复请求中断（可能已开始）：${error.message}。完成后刷新页面确认服务状态。`;
          }
        } finally {
          button.disabled = false;
        }
      });
    });
  } catch (error) {
    box.className = 'control-result error';
    box.textContent = `备份状态读取失败：${error.message}`;
  }
}

async function requestBackupNow({ askForConfirmation }) {
  const btn = $('#control-backup-run');
  const out = $('#control-backup-output');
  if (!btn) return;
  if (!await askForConfirmation('立即执行一次加密备份？\n\n备份会短暂停止服务再重新拉起，控制台可能断开几秒；大实例需要几分钟。')) return;
  btn.disabled = true;
  if (out) { out.className = 'control-result muted'; out.textContent = '正在提交备份任务…'; }
  try {
    const result = await api('/api/backup/run', { method: 'POST', body: JSON.stringify({ confirm: true }) });
    if (out) {
      out.className = `control-result ${result.ok ? 'success' : 'error'}`;
      out.textContent = String(result.note || (result.ok ? '备份已排队' : '备份失败')).slice(0, 4000);
    }
  } catch (error) {
    if (out) { out.className = 'control-result error'; out.textContent = `备份请求中断（可能已开始）：${error.message}`; }
  } finally {
    btn.disabled = false;
  }
}

async function runStorageCompress() {
  const btn = $('#control-storage-compress');
  const out = $('#control-storage-output');
  if (!btn) return;
  btn.disabled = true;
  if (out) { out.className = 'control-result muted'; out.textContent = '正在压缩…'; }
  try {
    const result = await api('/api/storage/compress', { method: 'POST', body: '{}' });
    const saved = Math.max(0, Number(result.bytesBefore) - Number(result.bytesAfter));
    if (out) {
      out.className = 'control-result success';
      out.textContent = `本次压缩 ${Number(result.compressed) || 0} 个留档，省 ${(saved / 1024 / 1024).toFixed(1)} MB；当前共 ${Number(result.storage?.files) || 0} 个文件。`;
    }
  } catch (error) {
    if (out) { out.className = 'control-result error'; out.textContent = `压缩失败：${error.message}`; }
  } finally {
    btn.disabled = false;
  }
}

async function loadGroupPolicy() {
  const box = $('#control-group-policy');
  if (!box) return;
  box.innerHTML = '<div class="muted u-p-8">正在读取群策略…</div>';
  try {
    const data = await api('/api/group-policy');
    const rows = Array.isArray(data.rows) ? data.rows : [];
    box.innerHTML = rows.length
      ? `<table class="usage-table"><thead><tr><th>群</th><th>白名单</th><th>响应概率</th><th>会话模式</th><th>时间控制</th><th>群游戏</th><th>说说</th></tr></thead><tbody>
        ${rows.map((row) => `<tr>
          <td>${esc(row.chatKey)}</td>
          <td>${row.allowed ? '是' : '否'}</td>
          <td>${Number(row.randomPercent) || 0}%</td>
          <td>${esc(row.conversationMode || 'legacy')}</td>
          <td>${row.timeControl?.enabled ? (row.timeControl.active ? '活跃中' : '非活跃') : '未启用'}</td>
          <td>${row.groupGame ? '开' : '关'}</td>
          <td>${row.dailyMoments ? '开' : '关'}</td>
        </tr>`).join('')}
      </tbody></table>`
      : '<div class="muted u-p-8">还没有已入库的群。</div>';
  } catch (error) {
    box.innerHTML = `<div class="control-result error">群策略读取失败：${esc(error.message)}</div>`;
  }
}

export { fetchBackupStatus, requestBackupNow, runStorageCompress, loadGroupPolicy };
