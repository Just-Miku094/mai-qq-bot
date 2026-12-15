import fs from 'node:fs';
import path from 'node:path';
import { inspectInstanceLock } from '../core/instance-lock.js';
import { removePluginFromConfig } from '../plugins/config-file.js';
import { clearPluginGrants } from '../plugins/grants.js';
import { installPlugin, readPluginInstallInfo, sha256Of, uninstallPlugin } from '../plugins/install.js';
import { clearPluginSecrets } from '../plugins/secrets.js';
import { applyUpgradeSecurity } from '../plugins/upgrade-security.js';
import { HELP } from './help.js';
import {
  REPO_DIR, config, hasFlag, ngLine, noteLine, okLine, optValue, say, section, wantsHelp
} from './shared.js';

// ───────────────────────────────── plugins ─────────────────────────────────

/**
 * 插件子命令组。做的是"不用打开控制台也能装/看/停"这件事，重点是 `install <文件>`：
 * 别人发你一个 `.tar.gz`、或者你自己刚 `plugin-pack` 出来一个，这是最短的一条路
 * （控制台的"手动安装"要一个公开 URL + 手填 sha256，拷目录要 SSH 权限）。
 *
 * 本地文件安装的口径：**sha256 是算出来给你核对的**，不是要你提供 —— 内容就是身份。
 * 装完来源记录里写"本地文件：<文件名>"，控制台「已安装」里能看到。
 */
async function cmdPlugins(args) {
  const sub = args.find((a) => !a.startsWith('-')) || '';
  if (wantsHelp(args) || !sub) { say(HELP.plugins); return sub ? 0 : 2; }
  const cfg = config({ data: optValue(args, '--data', null) });

  if (sub === 'list') {
    const root = path.join(cfg.dataDir, 'plugins');
    let names = [];
    try { names = fs.readdirSync(root).filter((name) => !name.startsWith('.')); } catch { /* 还没装过 */ }
    if (!names.length) { noteLine(`数据目录 ${cfg.dataDir} 下没有插件`); return 0; }
    section('已装插件');
    for (const name of names) {
      let manifest = null;
      try { manifest = JSON.parse(fs.readFileSync(path.join(root, name, 'plugin.json'), 'utf8')); } catch { /* 坏包 */ }
      const info = readPluginInstallInfo({ dataDir: cfg.dataDir, id: name });
      noteLine(`${name}${manifest ? ` v${manifest.version}` : '（plugin.json 读不了）'}`
        + `｜能力 ${(manifest?.capabilities || []).join('/') || '?'}`
        + `｜来源 ${info ? [info.source, info.publisher ? `${info.publisher}${info.signatureVerified ? '（签名已验证）' : '（未验证）'}` : ''].filter(Boolean).join(' ') : '（没有来源记录）'}`);
    }
    const enabledIds = readPluginEnabledIds(cfg);
    noteLine(`授权（会真跑）的：${enabledIds.length ? enabledIds.join(', ') : '（一个都没有——装上 ≠ 授权）'}`);
    return 0;
  }

  if (sub === 'uninstall') {
    // 只把真正的子命令后的位置参数当 id：--data 的值不能混进来（支持 --data=目录 与 --data 目录 两种写法）
    const positional = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--data') { i += 1; continue; }
      if (arg.startsWith('-')) continue;
      positional.push(arg);
    }
    const id = positional[1] || '';
    if (!id) { ngLine('要指定插件 id：node src/ops.js plugins uninstall <id> --confirm [--purge-data]'); return 2; }
    const purgeData = hasFlag(args, '--purge-data');
    const target = path.join(cfg.dataDir, 'plugins', id);
    if (!fs.existsSync(target)) { ngLine(`没有装着 ${id}（${target}）`); return 1; }
    noteLine(`卸载 ${id}：代码目录会移走，插件数据${purgeData ? '与凭据会一并删除' : '保留（重装后还能接着用）'}`);
    if (hasFlag(args, '--dry-run')) return 0;
    if (!hasFlag(args, '--confirm')) {
      ngLine('这会移除插件代码：请加 --confirm 执行（或 --dry-run 只预览）');
      return 1;
    }
    // 运行中的服务把插件 host 放在内存里：CLI 只挪目录，服务仍会继续调用已卸载插件的
    // 工具/进程，而控制台又因为目录消失看不到它。要求先停服务，或从控制台卸载（会先 stopOne）。
    const lock = inspectInstanceLock(cfg.dataDir);
    if (['live', 'foreign', 'transient'].includes(lock.state)) {
      const who = lock.holder
        ? `pid ${lock.holder.pid}${lock.holder.hostname ? ` @ ${lock.holder.hostname}` : ''}`
        : lock.state;
      ngLine(`数据目录仍被实例占用（${who}）：请先从控制台卸载，或停止服务后再执行本命令`);
      return 1;
    }
    try {
      const result = uninstallPlugin({ id, dataDir: cfg.dataDir, purgeData });
      // 与控制台卸载同口径：授权、凭据、enabledIds/开关都不能留给同 id 的下一个包
      //（2026-11-05 复核 P2；之前 CLI 卸载会继承旧批准）。
      clearPluginGrants(cfg.dataDir, id);
      clearPluginSecrets(cfg.dataDir, id);
      removePluginFromConfig(cfg.dataDir, id, { purgeData });
      okLine(`已卸载 ${result.id}`);
      noteLine(`代码移到了 ${result.removedDir}（只留最近一份，巡检会清理）`);
      noteLine(result.dataPurged ? '插件数据与凭据已删除' : `插件数据保留在 ${result.dataKept}`);
      noteLine('授权与凭据已清理，并从 enabledIds / 动作开关中移除');
      return 0;
    } catch (error) {
      ngLine(`卸载失败：${error?.message ?? error}${error?.code ? `（${error.code}）` : ''}`);
      return 1;
    }
  }

  if (sub === 'install') {
    const diffFlag = args.indexOf('--expect-diff');
    const expectedDiffHash = diffFlag >= 0 ? String(args[diffFlag + 1] || '').trim() : '';
    const force = args.includes('--force');
    const positional = args.filter((a, i) => !a.startsWith('-') && !(diffFlag >= 0 && i === diffFlag + 1));
    const file = positional[1] || '';
    if (!file) { ngLine('要指定一个包文件：node src/ops.js plugins install <文件.tar.gz> [--expect-diff <hash>] [--force]'); return 2; }
    const full = path.resolve(file);
    if (!fs.existsSync(full)) { ngLine(`找不到文件：${full}`); return 1; }
    const buffer = fs.readFileSync(full);
    if (!buffer.length) { ngLine('文件是空的'); return 1; }
    try {
      const result = await installPlugin({
        tarball: buffer, dataDir: cfg.dataDir, log: noteLine,
        source: `本地文件：${path.basename(full)}`, hostVersion: readRepoVersion(),
        expectedDiffHash, force
      });
      // CLI 没有配置单例，只清授权/待批；写开关需要管理员到控制台确认（升级后默认不继承）。
      const security = applyUpgradeSecurity(cfg.dataDir, result, { log: noteLine });
      section('安装完成');
      okLine(`插件 ${result.id} v${result.version}${result.upgraded ? '（升级，旧版已备份）' : ''}`);
      if (security?.reset) noteLine('升级改变了权限面：旧的对象级批准/待批已清空，请在控制台重新授权并检查写开关');
      noteLine(`包内容 sha256：${sha256Of(buffer)}`);
      noteLine('这一步只是"装上"。要让它跑，还得授权：控制台左侧「插件」页点启用，');
      noteLine('或者写进配置 plugins.enabledIds（并确保 plugins.enabled 为 true）。');
      return 0;
    } catch (error) {
      if (error?.code === 'E_UPGRADE_CONFIRM' || error?.code === 'E_UPGRADE_CONFIRM_STALE') {
        ngLine(`安装失败：${error.message}`);
        if (error.diff?.summary?.length) noteLine(`权限变化：${error.diff.summary.join('；')}`);
        noteLine(`确认后重试：node src/ops.js plugins install ${file} --expect-diff ${error.diff?.diffHash || '<diffHash>'}`);
        return 1;
      }
      ngLine(`安装失败：${error?.message ?? error}${error?.code ? `（${error.code}）` : ''}`);
      return 1;
    }
  }

  ngLine(`认不得的子命令：${sub}（可用：list / install / uninstall）`);
  return 2;
}

/** 从配置里读"已授权会真跑"的插件 id（只读，不写盘）。 */
function readPluginEnabledIds(cfg) {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'config.json'), 'utf8'));
    return Array.isArray(json?.plugins?.enabledIds) ? json.plugins.enabledIds : [];
  } catch { return []; }
}

/** 本仓版本号（来源记录里写"装的时候宿主是什么版本"）。 */
function readRepoVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')).version || ''; } catch { return ''; }
}

export {
  cmdPlugins
};
