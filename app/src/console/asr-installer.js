import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR, ROOT, asrLocalBin, asrLocalModel, findWhisperBinSync, getConfig, updateConfig
} from '../core/config.js';

function createAsrInstaller({
  emit, asrInstaller
}) {
  // ── 本机语音转写的安装（控制台里点一下就能装，不用 SSH）────────────────
  // 状态只留最近一次；日志留尾部若干行给界面显示。装完**在进程内重读配置**——
  // 配置只在启动时读一次（没有文件监听），不重读的话"装完了却还没生效"。
  const asrInstall = { running: false, startedAt: 0, finishedAt: 0, ok: false, phase: '', percent: null, log: [], error: '' };
  const ASR_LOG_MAX = 40;
  let asrChild = null;

  function asrInstallSnapshot() {
    return {
      running: asrInstall.running,
      installed: Boolean(findWhisperBinSync(getConfig())) && String(asrLocalModel(getConfig())) !== ''
        && (() => { try { return fs.existsSync(asrLocalModel(getConfig())); } catch { return false; } })(),
      managedExists: managedAsrExists(),
      phase: asrInstall.phase,
      percent: asrInstall.percent,
      ok: asrInstall.ok,
      error: asrInstall.error,
      startedAt: asrInstall.startedAt || null,
      finishedAt: asrInstall.finishedAt || null,
      log: asrInstall.log.slice(-ASR_LOG_MAX),
      resolved: { bin: asrLocalBin(getConfig()), model: asrLocalModel(getConfig()) }
    };
  }

  /** 托管目录（<数据目录>/asr）里还有没有东西 —— 决定界面给不给"删除"按钮。 */
  function managedAsrExists() {
    try { return fs.existsSync(path.resolve(DATA_DIR, 'asr')); } catch { return false; }
  }

  /**
   * 杀掉一棵进程树：安装脚本是 detached 起的，进程组里还有它 spawnSync 出来的 git/cmake/make。
   * 只杀包装进程会留下孤儿继续写构建目录（超时路径与 stop() 都要用它，别再各写一份）。
   */
  function killTreeOf(child) {
    if (!child?.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* 平台不支持按组杀（如 Windows） */ }
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }

  /** 目录体积（只用于告诉用户释放了多少，算不出来就算了）。 */
  function dirSizeBytes(dir) {
    let total = 0;
    const walk = (target) => {
      let stat = null;
      try { stat = fs.lstatSync(target); } catch { return; }
      // 不跟软链接：rmSync 也只删链接本身；跟进去遇到环会 RangeError，
      // 而那一步跑在 rmSync 之前 —— 一次算错就变成"永远删不掉"（审查抓到）。
      if (stat.isSymbolicLink()) return;
      if (stat.isDirectory()) {
        let names = [];
        try { names = fs.readdirSync(target); } catch { return; }
        for (const name of names) walk(path.join(target, name));
        return;
      }
      total += stat.size;
    };
    walk(dir);
    return total;
  }

  /**
   * 删除本机转写的文件：只动托管目录 <数据目录>/asr（安装脚本的落点）。
   * 配置里若指到别处（用户自己的 whisper.cpp 或模型），**不删**，只在结果里说明 ——
   * 那些文件不归这个功能管，删掉别人自己的东西是不可接受的。
   */
  function removeLocalAsrFiles() {
    // 必须 resolve：DATA_DIR 可能是相对路径（QQ_AGENT_DATA_DIR 允许相对），而配置里存的是绝对路径 ——
    // 不 resolve 就会"文件删了、却判成不在托管目录、配置没清"（审查抓到）。
    const managed = path.resolve(DATA_DIR, 'asr');
    // Windows/macOS 的文件系统大小写不敏感：同一个目录换个大小写写法还是它，比较前统一折叠
    const fold = (value) => (process.platform === 'win32' || process.platform === 'darwin'
      ? value.toLowerCase()
      : value);
    const inside = (target) => {
      try {
        const resolved = fold(path.resolve(target));
        const base = fold(managed);
        return resolved === base || resolved.startsWith(base + path.sep);
      } catch { return false; }
    };
    const cfgNow = getConfig();
    const bin = String(cfgNow.asr?.localBin || '').trim();
    const model = String(cfgNow.asr?.localModel || '').trim();
    const keptOutside = [bin, model].filter((item) => item && !inside(item));
    const freedBytes = dirSizeBytes(managed);
    fs.rmSync(managed, { recursive: true, force: true });
    // 指向托管目录的路径要清掉（不清就会留一条指向已删文件的配置）；
    // 指向别处的原样保留，由界面提示"未删除"。
    const patch = {};
    if (bin && inside(bin)) patch.localBin = '';
    if (model && inside(model)) patch.localModel = '';
    if (Object.keys(patch).length) {
      updateConfig({ asr: patch });
      emit('chat-update', '*');
    }
    return { managedDir: managed, freedBytes, keptOutside };
  }

  function startAsrInstall() {
    if (asrInstall.running) throw new Error('已经有一个安装在进行中，等它跑完再点');
    const script = asrInstaller || path.join(ROOT, 'scripts', 'install-asr-local.mjs');
    if (!fs.existsSync(script)) throw new Error(`找不到安装脚本：${script}`);
    Object.assign(asrInstall, { running: true, startedAt: Date.now(), finishedAt: 0, ok: false, phase: '启动中', percent: null, log: [], error: '' });

    // --no-write-config：写回由控制台自己做（能顺带刷新进程内配置），避免两边各写一次
    const child = spawn(process.execPath, [script, '--data-dir', DATA_DIR, '--no-write-config'], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: true
    });
    asrChild = child;
    // 进度行以回车刷新：拆行用的分隔集合在运行时构造，避免字面量转义被工具链改写
    const ASR_LINE_SEP = new RegExp('[' + String.fromCharCode(13, 10) + ']+');
    const pushLine = (line) => {
      const text = String(line || '').trim();
      if (!text) return;
      asrInstall.log.push(text);
      if (asrInstall.log.length > 200) asrInstall.log.shift();
      if (/拉取|构建|下载模型|源码已在|二进制已存在/.test(text)) asrInstall.phase = text.replace(/^[· ]+/, '').slice(0, 60);
      const pct = /([0-9]+(?:\.[0-9]+)?)%/.exec(text);
      if (pct) asrInstall.percent = Number(pct[1]);
    };
    const onData = (buf) => {
      // 进度行用回车刷新，先按回车/换行拆开再逐行记（分隔符运行时构造，避免字面量里的转义被工具链吞掉）
      for (const line of String(buf).split(ASR_LINE_SEP)) pushLine(line);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const finish = (ok, error) => {
      // 必须是"这一轮"的 child 才能改状态：被超时杀掉的包装进程，它 spawnSync 出来的
      // git/cmake 还活着并握着管道，旧 child 的 close 可能晚到很久（甚至等到下一轮已经开始），
      // 那时清 running 就会把新一轮的守卫抹掉 → 允许并发安装、界面误报失败（2026-09-26 审查）。
      if (child !== asrChild) return;
      if (!asrInstall.running) return;
      asrInstall.running = false;
      asrInstall.finishedAt = Date.now();
      asrInstall.ok = ok;
      asrInstall.error = ok ? '' : String(error || '安装失败，看上面的输出').slice(0, 500);
      asrInstall.phase = ok ? '完成' : '失败';
      asrChild = null;
      if (ok) {
        // 装完把解析出来的路径写进配置（同时刷新进程内配置，不用重启）
        try {
          updateConfig({ asr: { enabled: getConfig().asr?.enabled !== false, provider: 'local', localBin: asrLocalBin(getConfig()), localModel: asrLocalModel(getConfig()) } });
          emit('chat-update', '*');
        } catch (e) {
          // 写配置失败就**不能**报成功：界面会说"已生效"，而实际 available 仍是 false
          asrInstall.ok = false;
          asrInstall.phase = '失败';
          asrInstall.error = `安装成功但写配置失败：${String(e?.message ?? e)}`;
        }
      }
    };
    const killTree = () => killTreeOf(child);
    const timer = setTimeout(() => {
      killTree();
      pushLine('安装超时（30 分钟），已中止');
      finish(false, '安装超时');
    }, 30 * 60 * 1000);
    timer.unref?.();
    child.on('error', (e) => { clearTimeout(timer); finish(false, `启动安装脚本失败：${e.message}`); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) finish(true);
      else finish(false, `安装脚本退出码 ${code}`);
    });
    return asrInstallSnapshot();
  }

  function stopAsrInstall() {
    // 安装脚本别被落下：进程重启/停服时它是孤儿进程，会一直占着构建目录。
    // 只 kill 包装进程不够：它 spawnSync 出来的 cmake/make 会活下来继续写构建目录、与下一次安装并发
    // （超时那条路径早就按进程组杀了，这里同款处理，2026-09-26 审查）。
    if (asrChild) {
      const child = asrChild;
      asrChild = null;                 // 先摘掉：被杀的 child 的 close 事件不该再改状态
      asrInstall.running = false;      // 同进程重启时别把"正在安装"的标记带到下一条命
      asrInstall.phase = '已中止（服务停止）';
      killTreeOf(child);
    }
  }

  return {
    asrInstall, asrInstallSnapshot, managedAsrExists, removeLocalAsrFiles, startAsrInstall,
    stopAsrInstall
  };
}

export {
  createAsrInstaller
};
