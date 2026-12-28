// 控制台与协议端的表单。运行状态格式化由入口传入。
import { esc } from '../core/dom.js';

function renderDesktopSection(c) {
  return `
    <h3>控制台安全</h3>
    <div class="field-row">
      <div class="field"><label>当前 Token</label>
        <div class="u-row">
          <input type="password" id="cfg-console-token-current" autocomplete="current-password" class="u-flex"
            placeholder="${c.server?.hasToken ? '输入当前 Token' : '当前未设置 Token'}" />
          <button class="btn btn-small" id="cfg-console-token-current-peek" type="button">显示</button>
        </div></div>
      <div class="field"><label>新 Token</label>
        <div class="u-row">
          <input type="password" id="cfg-console-token-new" autocomplete="new-password" class="u-flex"
            placeholder="16-128 位字母、数字或 . _ ~ -" />
          <button class="btn btn-small" id="cfg-console-token-new-peek" type="button">显示</button>
        </div></div>
      <div class="field"><label>确认新 Token</label>
        <div class="u-row">
          <input type="password" id="cfg-console-token-confirm" autocomplete="new-password" class="u-flex"
            placeholder="再次输入新 Token" />
          <button class="btn btn-small" id="cfg-console-token-confirm-peek" type="button">显示</button>
        </div></div>
    </div>
    <div class="settings-title-row">
      <button type="button" class="btn btn-small" id="change-console-token-btn">更新控制台 Token</button>
      <span class="hint" id="console-token-result">更新后旧 Token 和其他已登录会话立即失效。</span>
    </div>
    <h3>界面</h3>
    <div class="checkbox-row"><input type="checkbox" id="cfg-showvision" ${c.ui?.showVision !== false ? 'checked' : ''} />
      <label for="cfg-showvision">模型目录显示“支持图片输入/不支持图片输入”徽标</label></div>
    <div class="field"><label>界面刷新间隔（毫秒）</label><input type="number" id="cfg-refreshms" min="1000" step="1000" value="${esc(c.ui?.refreshMs ?? 15000)}" /></div>`;
}

function onebotSettingsHtml(c, onebotStatusLineHtml) {
  const containerMode = c?.runtime?.container === true;
  const hb = ['auto', 'on', 'off'].includes(c.onebot?.wsHeartbeat) ? c.onebot.wsHeartbeat : 'auto';
  const windowMin = Math.max(0, Math.round(Number(c.onebot?.catchupReplyWindowMs ?? 30 * 60 * 1000) / 60000));
  return `
    <h3 id="settings-onebot">外部 OneBot v11 服务</h3>
    <div class="hint u-mb-10">协议端由 Linux 运维独立管理。本服务只连接正向 WebSocket 和 HTTP API。</div>
    <div class="field-row">
      <div class="field"><label>WebSocket 地址（收消息）</label><input type="text" id="cfg-wsurl" value="${esc(c.onebot.wsUrl)}" /></div>
      <div class="field"><label>HTTP 地址（发消息）</label><input type="text" id="cfg-httpurl" value="${esc(c.onebot.httpUrl)}" /></div>
      <div class="field"><label>WebSocket 令牌</label>
        <div class="u-row">
          <input type="password" id="cfg-obtoken" placeholder="${c.onebot.hasAccessToken ? '已保存；留空保持不变' : '未设置'}"
            autocomplete="new-password" class="u-flex" />
          <button class="btn btn-small" id="cfg-obtoken-toggle" type="button">显示</button>
        </div>
        <div class="hint">「显示」取回已保存的令牌明文；再点「隐藏」输入框回到空 —— 这个字段的「保持不变」就是留空。</div></div>
      <div class="field"><label>HTTP 令牌（与 WS 不同时填）</label>
        <div class="u-row">
          <input type="password" id="cfg-obhttptoken" placeholder="${c.onebot.hasHttpAccessToken ? '已保存；留空保持不变' : '未设置'}"
            autocomplete="new-password" class="u-flex" />
          <button class="btn btn-small" id="cfg-obhttptoken-toggle" type="button">显示</button>
        </div></div>
    </div>
    <div class="field-row">
      <div class="field"><label>WebSocket 心跳策略</label>
        <select id="cfg-wsheartbeat">
          <option value="auto"${hb === 'auto' ? ' selected' : ''}>自动（推荐）</option>
          <option value="on"${hb === 'on' ? ' selected' : ''}>始终发送 ping</option>
          <option value="off"${hb === 'off' ? ' selected' : ''}>从不发送 ping</option>
        </select>
        <div class="hint">心跳用来发现"连接已死但事件没到"。NapCat 收到 PING 会直接断开连接（Issue #22），
        自动模式下一次这种断开后就不再发送。</div></div>
      <div class="field"><label>补课回复窗口（分钟）</label>
        <input type="number" id="cfg-catchup-window" min="0" step="5" value="${windowMin}" />
        <div class="hint">断线/重启后补回的消息，超过这个时长的只入库不回复（避免回来就刷屏回一小时前的话）；
        填 0 = 一律只补记录。默认 30 分钟。</div></div>
      <div class="field"><label>每次补课拉取条数</label>
        <input type="number" id="cfg-catchup-count" min="1" max="500" step="10" value="${esc(Number(c.onebot?.catchupHistoryCount) > 0 ? Number(c.onebot.catchupHistoryCount) : 100)}" />
        <div class="hint">长停机时可调大；只补窗口内可回复的，更早的只入库。默认 100，最多 500。</div></div>
    </div>
    <div id="onebot-status-line">${onebotStatusLineHtml()}</div>
    <div class="hint">改完 OneBot 地址、令牌或心跳策略后，执行 <code>${containerMode ? 'docker compose restart agent' : 'manage.sh restart'}</code> 生效（连接只在启动时建立一次，改完不重启还是旧配置）。</div>

    <div class="settings-divider"></div>
    <h3>协议端（SnowLuma）</h3>
    <div id="snowluma-version-box" class="hint">正在读取协议端版本…</div>
    <div class="settings-list-toolbar">
      <button type="button" class="btn btn-small" id="snowluma-check-btn">重新检查</button>
      <button type="button" class="btn btn-primary btn-small" id="snowluma-update-btn">更新协议端</button>
      <button type="button" class="btn btn-small" id="snowluma-rollback-btn">回滚到上一版</button>
      <span class="hint muted u-m-0" id="snowluma-action-note"></span>
    </div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-snowluma-auto" ${c.autoUpdate?.snowluma?.enabled === true ? 'checked' : ''} ${containerMode ? 'disabled' : ''} />
      <label for="cfg-snowluma-auto">自动更新协议端（落后于项目基线就自动升级，每 6 小时检查一次；失败自动回滚）</label></div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-snowluma-follow-baseline" ${c.autoUpdate?.snowluma?.followBaseline === false ? '' : 'checked'} ${containerMode ? 'disabled' : ''} />
      <label for="cfg-snowluma-follow-baseline">随智能体版本对齐协议端（推荐：更新到新版本时，若新版带的协议端基线更高就自动升级一次；<b>设了自定义镜像的不受影响</b>）</label></div>
    <div class="hint">${containerMode
      ? '容器模式：协议端由 compose 管理，上面两个开关不会执行；升级请改 compose 里的镜像 tag 后重建容器。'
      : '升级只改协议端目录 .env 里的镜像 tag 再重建容器：端口与数据卷都不动，所以 <b>QQ 登录态保留</b>；更新期间机器人会短暂离线（约 10~30 秒）。协议端低于 1.14.20 时，表情包在 QQ 里会显示成图片。'}</div>`;
}

export { renderDesktopSection, onebotSettingsHtml };
