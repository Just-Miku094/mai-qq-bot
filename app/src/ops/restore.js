import path from 'node:path';
import { exists, hasFlag, ngLine, okLine, optValue, say } from './shared.js';
import { createSignalGuard } from '../core/maintenance.js';
import { withCheckedBackup } from './restore-check.js';
import { installCheckedBackup, restoreTarget } from './restore-install.js';
import { reject } from './restore-files.js';

const errors = Object.freeze({
  key: '密钥不可用或备份认证失败',
  changed: '归档或校验副本已变化，请重新检查',
  archive: '压缩包损坏、路径不安全或含不允许的条目类型',
  limit: '归档超过安全上限',
  root: '需要唯一且有效的数据目录',
  config: '配置内容或格式无效',
  database: '缺少消息库，或数据库完整性检查失败',
  schema: '业务表或约束不符合要求',
  legacy: '待导入的历史记录无效',
  space: '工作目录或目标盘可用空间不足',
  busy: '数据目录正在被另一个维护任务占用',
  occupied: '数据目录仍被实例占用',
  target: '目标目录不适用或已更换',
  timeout: '恢复检查超时',
  cancelled: '已收到中断信号，请核对执行阶段',
  manual: '无法安全完成切换或回滚，保留现有数据，请人工核查服务和目录',
  rolledBack: '服务启动失败，已回滚到原目录',
  restore: '恢复操作未能完成，请检查服务与目录状态'
});

export function restoreFailure(error, json, fallback = 'archive', status = 1) {
  const code = error?.code === 'E_MAINTENANCE_BUSY' ? 'busy'
    : Object.hasOwn(errors, error?.code) ? error.code : fallback;
  if (json) say(JSON.stringify({ ok: false, code: ['occupied', 'manual', 'rolledBack'].includes(code) ? 'restore' : code }));
  else ngLine(errors[code]);
  return code === 'cancelled' ? 130 : status;
}

export async function runRestore(args, cfg, from, drill = false) {
  const queued = hasFlag(args, '--queued');
  const json = queued || hasFlag(args, '--json');
  if (!from || !exists(from)) {
    if (!json && !drill && !from) { ngLine('缺少 --from <备份文件>'); return 2; }
    return restoreFailure(null, json, 'archive', drill ? 1 : 2);
  }
  const install = !drill && !hasFlag(args, '--dry-run');
  if (queued && (!install || !hasFlag(args, '--queued-confirm-v1') || hasFlag(args, '--confirm'))) {
    return restoreFailure(null, true, 'restore');
  }
  if (install && !queued && !hasFlag(args, '--confirm')) {
    if (json) return restoreFailure(null, true, 'restore');
    ngLine('恢复会覆盖数据目录，请加 --confirm 或先用 --dry-run 预演');
    return 1;
  }
  const controller = new AbortController();
  const guard = createSignalGuard({ log: () => controller.abort() });
  let phase = 'archive';
  try {
    const sourceIdentity = optValue(args, '--source-identity');
    if (queued && (!sourceIdentity || process.env.QQ_AGENT_BACKUP_KEY)) reject('key');
    phase = 'target';
    const destination = install ? restoreTarget(cfg.dataDir) : null;
    phase = 'archive';
    const result = await withCheckedBackup({
      file: path.resolve(from), queued, sourceIdentity, signal: controller.signal,
      keyFile: optValue(args, '--key-file', ''), keyIdentity: optValue(args, '--key-identity'),
      noEncrypt: hasFlag(args, '--no-encrypt')
    }, !install ? null : async view => {
      phase = 'restore';
      await installCheckedBackup(view, cfg, destination);
    });
    if (json) say(JSON.stringify({ ok: true, ...result }));
    else okLine((drill ? '演练通过' : install ? '恢复完成' : '恢复预演通过，未停服务、未写数据目录')
      + '（' + result.entries + ' 个条目，' + result.count + ' 个 SQLite）');
    return guard.interrupted ? 130 : 0;
  } catch (error) { return restoreFailure(error, json, phase); }
  finally { guard.dispose(); }
}
