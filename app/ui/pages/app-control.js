import { CORE_SERVICE_LINKS } from '../core/constants.js';
import { $, esc } from '../core/dom.js';
import { iconSvg } from '../core/icons.js';

function paintControlPanel(data, {
  fmtTime, formatRevision, legacyServiceDeployed, serviceTileState, serviceUrl, versionWithRevision, state,
  renderUpdateCheckNote, updateProgressStage, updateProgressElapsed, updateProgressText, bindControlHubHandlers,
  updateControlHubFields
}) {
  const box = $('#control-page');
  if (!box) return;
  const statuses = new Map((data.services || []).map((service) => [service.id, service]));
  const update = state.autoUpdateStatus || {};
  const updateLabels = {
    idle: '等待检查',
    disabled: '已暂停',
    queued: '等待启动',
    checking: '检查更新',
    testing: '验证更新',
    deploying: '部署中',
    succeeded: '更新成功',
    'no-update': '已是最新',
    failed: '更新失败'
  };
  const updateState = update.status === 'failed'
    ? updateLabels.failed
    : update.enabled
      ? (updateLabels[update.status] || '等待检查')
      : '已暂停';
  const revision = formatRevision;
  // 更新进度行：结构只建一次，这里的初值 + updateControlHubFields 里的实时同步
  // 一起保证"点完立即更新马上能看到阶段与耗时"。没有在跑时留空并隐藏。
  const progressLine = updateProgressText(update);
  const __html = `
    <div class="control-head">
      <div><h2>服务与访问控制</h2><span class="muted">统一入口</span></div>
      <button type="button" class="btn btn-small" id="control-refresh" title="刷新服务状态" aria-label="刷新服务状态">${iconSvg('refresh', { size: 15 })}<span>刷新</span></button>
    </div>
    <div class="control-service-grid">
      ${CORE_SERVICE_LINKS.map((service) => {
        const tile = serviceTileState(service.id, statuses.get(service.id));
        return `<a class="control-service" data-hub-service="${esc(service.id)}" href="${esc(serviceUrl(service.port))}" target="_blank" rel="noreferrer">
          <span class="control-service-mark">${iconSvg(service.icon, { size: 20 })}</span>
          <span class="control-service-copy"><strong>${esc(service.name)}</strong><small>${esc(service.detail)} · :${service.port}</small></span>
          <span class="control-service-state ${tile.cls}">${tile.text}</span>
        </a>`;
      }).join('')}
    </div>
    <section class="settings-card" id="runtime-diagnostics" aria-labelledby="runtime-heading">
      <div class="control-section-title">
        <div><h3 id="runtime-heading">运行诊断</h3><span class="muted" id="runtime-state" role="status">只读快照</span></div>
        <button type="button" class="btn btn-small" id="runtime-refresh" aria-controls="runtime-panel">刷新诊断</button>
      </div>
      <div id="runtime-panel"></div>
    </section>
    <section class="settings-card" id="control-qq-login">
      <div class="control-section-title">
        <div><h3>QQ 登录</h3><span class="muted">扫码在 SnowLuma 远程桌面里完成</span></div>
        <a class="btn btn-primary btn-small" href="${esc(serviceUrl(6081))}" target="_blank" rel="noreferrer">打开扫码登录</a>
      </div>
      <div class="control-service-copy u-row-wrap">
        <span id="control-qq-state" class="chip">检测中…</span>
        <span class="muted">打开远程桌面 → 扫码登录 QQ → 回到这里看到「OneBot 已连接」。</span>
      </div>
      <details class="hint u-mt-8">
        <summary>扫码失败 / 登录后还是未连接？</summary>
        <ul class="overview-issues">
          <li>二维码过期：刷新远程桌面页面重新扫码。</li>
          <li>提示设备或风控验证：在远程桌面里按提示完成，不要频繁重复登录。</li>
          <li>登录成功但 OneBot 未连接：检查「设置 → OneBot」的地址与令牌，或重启协议端。</li>
          <li>远程桌面密码：见安装结束打印的 <code>deployment-access.txt</code> 里的 noVNC password。</li>
        </ul>
      </details>
    </section>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>一键体检</h3><span class="muted">控制台 / 协议端 / 入站 / 磁盘 / 更新状态</span></div>
        <button type="button" class="btn btn-small" id="control-health-run">开始体检</button>
      </div>
      <div id="control-health-result" class="control-result muted" role="status" aria-live="polite">点「开始体检」检查当前运行状态。</div>
    </section>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>运行指标与审计</h3><span class="muted">进程 / HTTP / 队列 / LLM / 最近写操作</span></div>
        <button type="button" class="btn btn-small" id="control-observability-refresh">刷新指标</button>
      </div>
      <div id="control-observability" class="control-result muted" role="status" aria-live="polite">点「刷新指标」加载当前运行指标与最近审计。</div>
    </section>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>数据备份</h3><span class="muted">校验不影响运行。恢复需两次确认，执行时会重新校验。</span></div>
        <div class="settings-actions u-m-0">
          <button type="button" class="btn btn-small" id="control-backup-refresh">刷新</button>
          <button type="button" class="btn btn-primary btn-small" id="control-backup-run">立即备份</button>
        </div>
      </div>
      <div id="control-backup-status" class="control-result muted" role="status" aria-live="polite">正在读取备份状态…</div>
      <div id="control-backup-output" class="control-result muted" role="status" aria-live="polite"></div>
    </section>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>存储维护</h3><span class="muted">按保留天数把已结束的会话留档压成 .gz（幂等，不删除）</span></div>
        <button type="button" class="btn btn-small" id="control-storage-compress">立即压缩留档</button>
      </div>
      <div id="control-storage-output" class="control-result muted" role="status" aria-live="polite">压缩天数与总量上限在「设置 → 聊天设置 → 数据保留」里调整。</div>
    </section>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>群策略总览</h3><span class="muted">只读；修改仍走各自设置页</span></div>
        <button type="button" class="btn btn-small" id="control-group-policy-refresh">刷新</button>
      </div>
      <div class="table-wrap" id="control-group-policy"><div class="muted u-p-8">点「刷新」加载已入库群的策略。</div></div>
    </section>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>更新部署</h3><span class="muted">${esc(update.repository || '-')} · ${esc(update.branch || 'main')}</span></div>
        <span class="control-service-state ${update.status === 'failed' ? 'offline' : update.enabled ? 'online' : ''}" data-hub-deploy-state>${esc(updateState)}</span>
      </div>
      <div class="update-deploy-summary">
        <div><span>当前版本</span><strong data-hub-deploy="current">${esc(versionWithRevision(state.appVersion, update.currentRevision))}</strong></div>
        <div><span>目标版本</span><strong data-hub-deploy="target">${esc(revision(update.targetRevision))}${update.targetVersion ? ` · ${esc(update.targetVersion)}` : ''}</strong></div>
        <div><span>上次检查</span><strong data-hub-deploy="lastCheck">${update.lastCheckAt ? esc(fmtTime(update.lastCheckAt)) : '-'}</strong></div>
        <div><span>下次检查</span><strong data-hub-deploy="nextCheck">${update.nextCheckAt ? esc(fmtTime(update.nextCheckAt)) : '-'}</strong></div>
      </div>
      <div class="muted overview-explanation" data-hub-update-check>${renderUpdateCheckNote(update)}</div>
      <div class="update-deploy-progress${progressLine ? '' : ' hidden'}" id="hub-deploy-progress">
        <span class="loading-spinner" aria-hidden="true"></span>
        <span class="update-deploy-progress-text" id="hub-deploy-progress-text" role="status" aria-live="polite">${esc(updateProgressStage(update))}</span>
        <span class="update-deploy-progress-elapsed" id="hub-deploy-progress-elapsed" aria-hidden="true">${esc(updateProgressElapsed(update))}</span>
      </div>
      <div class="update-deploy-settings">
        <!-- 管理员 QQ 的唯一编辑入口在「设置 → 模型 API → 全局管理员 QQ」。这里原来渲染一个真输入框，
             stable-features 随后会把它换成 hidden 镜像 —— 于是"第一次进来有这一格、切走再回来就没了"。
             现在从一开始就是"提示 + hidden 镜像"：DOM 不再变化，保存路径（读 #auto-update-owner 的值）
             与既有的 syncAdminInputs 同步逻辑照旧。 -->
        <label><span>告警管理员 QQ</span>
          <span class="hint u-m-0">统一在「设置 → 模型 API → 全局管理员 QQ」里配置
            <button type="button" class="link-btn" data-open-settings="api">去设置</button></span>
          <input type="hidden" id="auto-update-owner" data-global-admin-mirror="true" value="${esc(update.ownerUin || '')}" />
        </label>
        <label><span>检查间隔（小时）</span><input type="number" id="auto-update-interval" min="1" max="168" value="${esc(update.intervalHours || 6)}" /></label>
      </div>
      <div class="control-result error hidden u-mt-8" id="hub-deploy-error"></div>
      <div class="settings-actions">
        <button type="button" class="btn btn-small" id="auto-update-save" ${update.busy ? 'disabled' : ''}>保存设置</button>
        <button type="button" class="btn btn-primary btn-small" id="auto-update-run" ${!update.installed || update.busy ? 'disabled' : ''}>↻ 手动更新</button>
        <button type="button" class="btn btn-small" id="auto-update-pause" ${update.enabled && !update.busy ? '' : 'disabled'}>暂停自动更新</button>
        <button type="button" class="btn btn-small" id="auto-update-resume" ${!update.enabled && update.installed && !update.busy ? '' : 'disabled'}>恢复自动更新</button>
        <span id="auto-update-result" class="control-result muted" role="status" aria-live="polite"></span>
      </div>
    </section>
    <section class="settings-card">
      <h3>密钥控制</h3>
      <div class="control-key-list">
        <button type="button" class="control-key-row" data-open-settings="api">
          <span><strong>模型 API Key</strong><small>模型 API</small></span><b>管理</b>
        </button>
        <button type="button" class="control-key-row" data-open-settings="search">
          <span><strong>搜索服务 Key</strong><small>搜索服务</small></span><b>管理</b>
        </button>
        <button type="button" class="control-key-row" data-open-settings="onebot">
          <span><strong>OneBot HTTP / WS Token</strong><small>OneBot</small></span><b>管理</b>
        </button>
        <!-- 「语音转文字」这一页里住着三块各自独立的密钥（语音合成 / 语音识别 / 图片生成），
             都是"填过就看不见"的，所以各给一行入口（三行都跳到同一个设置分区）。 -->
        <button type="button" class="control-key-row" data-open-settings="asr">
          <span><strong>语音回复 Key</strong><small>设置 → 语音转文字 · 语音合成</small></span><b>管理</b>
        </button>
        <button type="button" class="control-key-row" data-open-settings="asr">
          <span><strong>语音转文字 Key</strong><small>设置 → 语音转文字 · 语音识别</small></span><b>管理</b>
        </button>
        <button type="button" class="control-key-row" data-open-settings="asr">
          <span><strong>图片生成 Key</strong><small>设置 → 语音转文字 · 图片生成</small></span><b>管理</b>
        </button>
        <button type="button" class="control-key-row" data-open-settings="desktop">
          <span><strong>QQ Agent 控制台 Token</strong><small>系统</small></span><b>管理</b>
        </button>
        <a class="control-key-row${legacyServiceDeployed(statuses, 'bridge') ? '' : ' hidden'}" data-hub-legacy-entry="bridge" href="${esc(serviceUrl(3100))}" target="_blank" rel="noreferrer">
          <span><strong>Bridge 控制台 Token</strong><small>旧架构控制台</small></span><b>打开</b>
        </a>
      </div>
    </section>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>SnowLuma 登录密钥</h3><span class="muted">修改后 SnowLuma WebUI 的现有登录会话会失效</span></div>
        <a class="btn btn-small" href="${esc(serviceUrl(5099, '/settings?tab=account'))}" target="_blank" rel="noreferrer">打开账号安全</a>
      </div>
      <form id="snowluma-password-form" class="control-password-form" autocomplete="off">
        <!-- 浏览器要求密码表单带用户名框（可隐藏），否则 F12 里会有一条 DOM 提示。
             这里是给 SnowLuma 改密钥、不是登录，放个隐藏占位即可。 -->
        <input type="text" id="snowluma-account" name="username" value="snowluma" autocomplete="username" hidden aria-hidden="true" tabindex="-1" />
        <label><span>当前密钥</span>
          <div class="pw-row">
            <input type="password" id="snowluma-current-password" autocomplete="current-password" required />
            <button type="button" class="btn btn-small" id="snowluma-current-peek">显示</button>
          </div></label>
        <label><span>新密钥</span>
          <div class="pw-row">
            <input type="password" id="snowluma-new-password" autocomplete="new-password" placeholder="至少 10 位，含大小写与符号" required />
            <button type="button" class="btn btn-small" id="snowluma-new-peek">显示</button>
          </div></label>
        <label><span>确认新密钥</span>
          <div class="pw-row">
            <input type="password" id="snowluma-confirm-password" autocomplete="new-password" required />
            <button type="button" class="btn btn-small" id="snowluma-confirm-peek">显示</button>
          </div></label>
        <button type="submit" class="btn btn-primary" id="snowluma-password-submit">更新密钥</button>
      </form>
      <div id="snowluma-password-result" class="control-result muted" role="status" aria-live="polite"></div>
    </section>`;
  // 结构只建一次：之后只更新易变字段（服务状态/部署状态/版本时间/按钮可用性）。
  // 之前每次刷新都整页重建，看起来是"整页闪一下"，也会把别的模块注入的内容抹掉。
  if (!box.__hubBuilt) {
    box.__hubBuilt = true;
    box.__renderedHtml = null;
    box.innerHTML = __html;
    bindControlHubHandlers();
    box.__renderedHtml = __html;
  }
  updateControlHubFields(box, statuses, update);
}

export { paintControlPanel };
