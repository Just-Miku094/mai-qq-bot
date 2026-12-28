import { $, esc } from '../core/dom.js';
import { compareVersion, sourceFacts, stateClass, monoHtml, stateText, capWords } from './plugin-format.js';

/**
 * 信任与撤回（只读）：发布者公钥与撤回名单分散在配置里，出问题时最容易被忘掉。
 * 这里只展示，不提供编辑 —— 公钥是安全边界，改它应该走配置文件并留下审计，而不是随手点。
 */
function renderTrust(state) {
  const box = $('#plugins-trust');
  if (!box) return;
  const publishers = state?.publishers && typeof state.publishers === 'object'
    ? Object.entries(state.publishers).filter(([name]) => name)
    : [];
  const revoked = Array.isArray(state?.revoked) ? state.revoked.filter(Boolean) : [];
  if (!publishers.length && !revoked.length) {
    box.innerHTML = '<div class="hint">还没有登记发布者公钥，也没有撤回名单。</div>';
    return;
  }
  const keyText = (value) => {
    const raw = typeof value === 'string' ? value : JSON.stringify(value ?? '');
    return raw.length > 32 ? `${raw.slice(0, 24)}…` : raw;
  };
  box.innerHTML = `
    <h3>信任与撤回</h3>
    <div class="hint">只读视图：发布者公钥用于安装时验签，撤回名单命中后插件不会加载。修改请编辑配置 <code>plugins.publishers</code> / <code>plugins.revoked</code>。</div>
    ${publishers.length ? `<div class="plugin-trust-title">已登记发布者（${publishers.length}）</div>
      <ul class="plugin-trust-list">${publishers.map(([name, value]) => `<li><b>${esc(name)}</b> <code>${esc(keyText(value))}</code></li>`).join('')}</ul>` : ''}
    ${revoked.length ? `<div class="plugin-trust-title">撤回名单（${revoked.length}）</div>
      <ul class="plugin-trust-list">${revoked.map((rule) => `<li><code>${esc(String(rule))}</code></li>`).join('')}</ul>` : ''}
  `;
}

/** 已装：台账（发丝线分行，每条一行；左侧状态轨由状态类给色）。 */
function renderInstalled(model, state) {
  const box = $('#plugins-installed');
  if (!box) return;
  const sub = $('#plugins-installed-sub');
  if (!state || !Array.isArray(state.plugins) || !state.plugins.length) {
    if (sub) sub.textContent = '';
    box.innerHTML = '<div class="plugin-empty">还没装任何插件。目录里点「安装」就能装。</div>';
    return;
  }
  const idleMinutes = Math.max(0, Number(state.idleMinutes) || 0);
  // 索引里有没有更新的版本：有就提示升级（升级走同一个安装接口 —— 换入 + 备份 + 回滚都是现成的）
  const indexById = new Map((model.lastIndex.plugins || []).map((entry) => [entry.id, entry]));
  const enabledCount = state.plugins.filter((item) => item.installed && item.enabled).length;
  if (sub) sub.textContent = `${state.plugins.length} 个 · ${enabledCount} 个在跑`;

  box.innerHTML = state.plugins.map((item) => {
    const installed = item.installed === true;
    const indexEntry = indexById.get(item.id);
    const installedVersion = item.manifest?.version || item.install?.version || '';
    const upgrade = installed && !item.revoked && indexEntry && indexEntry.compatible !== false && installedVersion
      && compareVersion(indexEntry.version, installedVersion) > 0 ? indexEntry.version : '';
    const facts = sourceFacts(item.install);
    const running = item.status?.state === 'running';
    const idleText = idleMinutes > 0 ? `空闲 ${idleMinutes} 分钟停` : '空闲不停';
    const runtime = [];
    if (item.lazy) runtime.push(`按需启动 · ${idleText}`);
    if (running && item.status?.rssKb) runtime.push(`内存 ${(item.status.rssKb / 1024).toFixed(0)}MB`);
    if (running) runtime.push(item.status?.netIsolated ? '网络已隔离' : '网络未隔离');
    // 动作按"下一步最可能做什么"排：装了没跑 → 启用；跑着且有新版 → 升级；其余退成文字按钮。
    // 第一版一行四个方块按钮（连卸载都长一样）主次不分；把"启用"挤掉更是功能缺失 ——
    // 装了没启用而目录里又有新版时，上一版只给「升级到 vX」，想先跑起来只能被迫升级。
    // 受撤回保护的是"启停/回退/升级"（撤回的插件不会加载，那些按钮等于在说谎），
    // 但**卸载必须给** —— 撤回的插件正该被清掉，不给入口就只剩"上服务器手删目录"这条路。
    const acts = [];
    if (installed && !item.revoked) {
      if (!item.enabled) acts.push(['primary', 'enable', '启用']);
      if (upgrade) acts.push([item.enabled ? 'primary' : 'quiet', 'upgrade', `升级到 v${upgrade}`]);
      // 停用是"反悔键"不是下一步：跑着又没有新版时，这一行**不该有实心按钮**
      //（主色用来指路，没有路要指的时候就留白）
      if (item.enabled) acts.push(['plain', 'disable', '停用']);
      if (Array.isArray(item.backups) && item.backups.length) acts.push(['quiet', 'rollback', '回退上一版']);
      acts.push(['quiet', 'reload', '重载']);
    } else if (upgrade) {
      acts.push(['primary', 'upgrade', `升级到 v${upgrade}`]);
    }
    if (installed) acts.push(['danger', 'uninstall', '卸载']);
    const actionHtml = acts.map(([tone, action, label]) => {
      // label 里含索引来的版本号（`升级到 v${upgrade}`）：索引是第三方内容源，必须转义后再拼
      const text = esc(label);
      if (tone === 'quiet' || tone === 'danger') {
        return `<button class="plugin-act${tone === 'danger' ? ' is-danger' : ''}" data-plugin-action="${esc(action)}" data-plugin-id="${esc(item.id)}">${text}</button>`;
      }
      if (tone === 'plain') {
        return `<button class="btn btn-small" data-plugin-action="${esc(action)}" data-plugin-id="${esc(item.id)}">${text}</button>`;
      }
      return `<button class="btn btn-small btn-primary" data-plugin-action="${esc(action)}" data-plugin-id="${esc(item.id)}">${text}</button>`;
    }).join('');
    const notes = [];
    if (upgrade) notes.push(`<div class="plugin-note">目录里有新版本 v${esc(upgrade)}（装着 v${esc(installedVersion)}）</div>`);
    if (item.revoked) notes.push(`<div class="plugin-warn bad">该插件在撤回名单里（${esc(item.revoked)}），不会加载、也不给模型用</div>`);
    if (item.status?.unconfined) {
      notes.push('<div class="plugin-warn">以「未隔离」方式运行：这个插件进程读得到 config.json（本机没有权限模型，且配置里关掉了 requireIsolation）</div>');
    }
    const stats = item.status?.stats || {};
    const runtimeBits = [];
    if (Number(item.status?.restarts) > 0) runtimeBits.push(`重启 ${item.status.restarts} 次`);
    if (Number(stats.crashes) > 0) runtimeBits.push(`崩溃 ${stats.crashes} 次`);
    if (Number(stats.timeouts) > 0) runtimeBits.push(`超时 ${stats.timeouts} 次`);
    if (Number(stats.rateLimited) > 0) runtimeBits.push(`限流 ${stats.rateLimited} 次`);
    if (Number(stats.memoryKills) > 0) runtimeBits.push(`内存重启 ${stats.memoryKills} 次`);
    if (runtimeBits.length) notes.push(`<div class="plugin-note">运行统计：${esc(runtimeBits.join(' · '))}</div>`);
    if (item.status?.state === 'failed') {
      const crashDisabled = Number(stats.crashes) >= 3;
      notes.push(`<div class="plugin-warn bad">${crashDisabled ? '连续崩溃已自动停用' : '启动失败'}${
        item.status.lastError ? `：${esc(item.status.lastError)}` : ''}</div>`);
    } else if (item.status?.lastError) {
      notes.push(`<div class="plugin-warn bad">最近错误：${esc(item.status.lastError)}</div>`);
    }
    // 目录存在但 manifest 读不出来的"发现项"：它不是已装，也不该能点进详情 —— 把原因摆出来
    if (!installed && item.error) notes.push(`<div class="plugin-warn bad">这个目录加载不了：${esc(item.error)}</div>`);
    const caps = Array.isArray(item.manifest?.capabilities) ? item.manifest.capabilities : [];
    const tools = Array.isArray(item.manifest?.tools) && item.manifest.tools.length ? `工具 ${item.manifest.tools.length} 个` : '';
    return `
      <div class="plugin-row ${stateClass(item)}"${installed ? ` data-plugin-open="${esc(item.id)}" tabindex="0" role="button" aria-label="查看 ${esc(item.manifest?.name || item.id)} 详情"` : ''}>
        ${monoHtml({ icon: indexEntry?.icon, name: item.manifest?.name || item.id, id: item.id }, { off: !installed })}
        <div class="plugin-row-main">
          <div class="plugin-row-top">
            <span class="plugin-name">${esc(item.manifest?.name || item.id)}</span>
            <span class="plugin-ver">v${esc(installedVersion || '—')}</span>
            ${stateText(item)}
            ${tools ? `<span class="plugin-fact">${tools}</span>` : ''}
          </div>
          <div class="plugin-caps-inline"><span class="lead">权限</span>${capWords(caps)}</div>
          <div class="plugin-fact">来源：${esc(facts.source)}${
  facts.sha ? ` · sha256 ${esc(facts.sha.slice(0, 12))}…` : ''}${facts.at ? ` · ${esc(facts.at)}` : ''}${
  facts.publisher ? ` · 发布者 ${esc(facts.publisher)}${facts.verified ? '（签名已验证）' : '（未验证）'}` : ''}</div>
          ${runtime.length ? `<div class="plugin-note">${esc(runtime.join(' · '))}</div>` : ''}
          ${notes.join('')}
        </div>
        <div class="plugin-row-actions">${actionHtml}</div>
      </div>`;
  }).join('');
}

export { renderInstalled, renderTrust };
