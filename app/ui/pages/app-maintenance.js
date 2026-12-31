import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';

// Results belong to the currently displayed list. Never present an older
// controller's listing-only check as the full restore preflight.
let backupViewMap;
function backupViews() {
  return backupViewMap ??= new WeakMap();
}
function backupNotice(type, text) {
  const out = $('#control-backup-output');
  if (!out) return;
  out.className = 'control-result ' + type;
  out.textContent = text;
}
function backupErrorText(code) {
  const labels = {
    changed: '归档已变化，请刷新列表后重试。', key: '请检查备份密钥或归档完整性。',
    keyFile: '排队需要受保护的密钥文件，请迁移环境密钥或使用 SSH 执行。',
    root: '数据目录不唯一或不完整。', config: '配置文件无效。', archive: '归档格式或内容不安全。',
    database: '数据库完整性检查失败。', schema: '业务表或约束不完整。', legacy: '历史记录不兼容。',
    limit: '归档超过安全上限。', space: '可用空间不足。', cancelled: '已取消。', timeout: '校验超时。',
    queue: '排队结果未确认，请先检查任务状态。', missing: '备份不存在，请刷新列表。', busy: '已有维护任务，请稍后重试。'
  };
  return Object.hasOwn(labels, code) ? labels[code] : '请刷新并核对任务状态，勿重复提交。';
}

async function backupAction(view, button, kind, file, askForConfirmation) {
  const current = () => view && backupViews().get($('#control-backup-status')) === view;
  if (!current() || !view.ready) return backupNotice('error', '请等待支持完整校验的服务就绪后刷新。');
  if (view.busy || !button || button.disabled) return;
  const verify = kind === 'verify';
  if (!verify && view.keyFileRequired && (!file || file.name.endsWith('.enc'))) {
    return backupNotice('error', backupErrorText('keyFile'));
  }
  if (file && !/^[a-f0-9]{64}$/.test(file.sourceToken)) return backupNotice('error', backupErrorText('changed'));
  view.busy = true;
  button.disabled = true;
  try {
    if (kind === 'restore') {
      if (!await askForConfirmation('恢复会用「' + file.name + '」覆盖当前数据目录。执行时将重新校验，旧数据会留档。继续？') || !current()) return;
      if (!await askForConfirmation('最后确认执行恢复？校验通过后，服务会短暂停止并重启。') || !current()) return;
    } else if (kind === 'run') {
      if (!await askForConfirmation('立即执行加密备份？服务会短暂停止，完成后请刷新确认。') || !current()) return;
    }
    backupNotice('muted', verify ? '正在私有临时目录完整校验，目标目录保持不动…' : '正在提交任务…');
    const body = file ? { file: file.name, sourceToken: file.sourceToken } : {};
    if (!verify) body.confirm = true;
    const result = await api('/api/backup/' + kind, { method: 'POST', body: JSON.stringify(body) });
    if (!current()) return;
    if (verify && result.ok === true && result.verification === 'full-v1'
      && [result.count, result.entries].every(n => Number.isSafeInteger(n) && n > 0 && n <= 100000)
      && result.count <= result.entries) {
      backupNotice('success', '完整校验通过，已核验 ' + result.entries + ' 个条目和 ' + result.count + ' 个数据库。');
    } else if (!verify && result.ok === true && result.status === 'queued') {
      backupNotice('success', (file ? '恢复已排队，执行时将重新校验。' : '备份已排队。') + '完成后请刷新确认结果。');
    } else backupNotice('error', '结果未确认，请刷新检查。');
  } catch (error) {
    if (current()) backupNotice('error', (verify ? '校验未通过。' : '任务未确认。') + backupErrorText(error.code));
  } finally {
    view.busy = false;
    button.disabled = false;
  }
}

async function fetchBackupStatus({ askForConfirmation, fmtTime }) {
  const box = $('#control-backup-status');
  if (!box) return;
  const view = { ready: false, busy: false };
  backupViews().set(box, view);
  const current = () => $('#control-backup-status') === box && backupViews().get(box) === view;
  backupNotice('muted', '');
  box.className = 'control-result muted';
  box.textContent = '正在读取备份状态…';
  try {
    const data = await api('/api/backup/status');
    if (!current()) return;
    view.ready = data.verification === 'full-v1';
    view.keyFileRequired = data.keyFileRequired === true;
    if (!view.ready) {
      box.className = 'control-result muted';
      box.textContent = '目录：等待服务支持完整校验。请在服务更新后刷新。';
      return;
    }
    const files = Array.isArray(data.files) ? data.files : [];
    const mb = (bytes) => `${(Number(bytes || 0) / 1048576).toFixed(1)} MB`;
    box.className = 'control-result';
    box.innerHTML = `
      <div class="muted">目录：${esc(data.dir || '-')} · 密钥：${data.keyExists ? '已找到' : '未找到'}</div>
      ${view.keyFileRequired ? '<div class="hint">当前使用环境密钥。可在此校验，需密钥的任务请用 SSH 执行。</div>' : ''}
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
    for (const kind of ['verify', 'restore']) {
      box.querySelectorAll('[data-backup-' + kind + ']').forEach((button, index) => {
        button.addEventListener('click', () => backupAction(view, button, kind, files[index], askForConfirmation));
      });
    }
  } catch {
    if (!current()) return;
    view.ready = false;
    box.className = 'control-result error';
    box.textContent = '备份状态读取失败，请刷新重试。';
  }
}

async function requestBackupNow({ askForConfirmation }) {
  const view = backupViews().get($('#control-backup-status'));
  return backupAction(view, $('#control-backup-run'), 'run', null, askForConfirmation);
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
