import { api } from '../../core/api.js';
import { $, esc } from '../../core/dom.js';

// A save belongs to the rendered form, not to the most recent background GET.
function friendFormSnapshots() {
  return paintFriendSettings.snapshots ??= new WeakMap();
}

function paintFriendSettings(c, status, {
  loadFriendFeaturePage, setHtmlIfChanged, iconSvg, fmtTime, fmtTok, saveFriendFeatureConfig
}) {
  const friend = c.identityPilot?.friendProposal || {};
  const incoming = c.identityPilot?.incomingFriendRequest || {};
  const box = $('#friend-page');
  if (!box) return;
  const triggered = friend.triggered || {};
  const incomingCounts = status.incomingFriendRequest?.counts || {};
  const proposalCounts = status.friendProposal?.counts || {};
  const opportunityCounts = status.friendProposal?.opportunityCounts || {};
  const privateAllow = Array.isArray(c.allow?.private) ? c.allow.private : [];
  const privateDeny = Array.isArray(c.deny?.private) ? c.deny.private : [];
  const openAllPrivate = c.allowAllWhenEmpty !== false && privateAllow.length === 0;
  const policyBannerText = openAllPrivate
    ? `✦ 当前私聊策略为「留空 = 全员放行」：同意新好友后会自动保持白名单空白，绝不会只写入单人 QQ 导致其他好友被拦截${privateDeny.length ? `（私聊屏蔽名单 ${privateDeny.length} 人依然生效；若同意的人曾被屏蔽会自动移出）` : ''}。`
    : `当前私聊处于指定白名单模式（已放行 ${privateAllow.length} 人${c.allowAllWhenEmpty === false ? '，已关闭留空全放行' : ''}）：同意好友请求时${incoming.autoWhitelist !== false ? '会自动追加进私聊白名单' : '不会自动修改白名单'}。`;
  const __html = `
    <div class="asset-head">
      <div><h2>好友管理</h2><span class="muted" id="friend-feature-state">${status.active ? '统一身份库运行中' : status.enabled ? '统一身份库启动失败' : '人物统一印象已停用'}</span></div>
      <div class="asset-head-actions">
        <button type="button" class="btn btn-small" id="friend-feature-refresh" title="刷新好友工作流" aria-label="刷新好友工作流">${iconSvg('refresh', { size: 15 })}<span>刷新</span></button>
        <button type="button" class="btn btn-primary btn-small" id="friend-feature-save">保存好友设置</button>
      </div>
    </div>
    <div class="asset-summary">
      <div class="asset-summary-item"><span>待审批好友请求</span><strong>${fmtTok(incomingCounts.pending)}</strong><small>累计收到 ${fmtTok(incomingCounts.total)} 条</small></div>
      <div class="asset-summary-item"><span>已通过 / 已拒绝</span><strong>${fmtTok((incomingCounts.accepted || 0) + (incomingCounts.approved || 0))} / ${fmtTok(incomingCounts.rejected)}</strong><small>${incomingCounts.heldUnknown ? `待确认 ${fmtTok(incomingCounts.heldUnknown)} 条` : 'QQ 私聊回复「同意」也可直批'}</small></div>
      <div class="asset-summary-item"><span>私聊放行策略</span><strong>${openAllPrivate ? '留空全员放行' : `白名单 ${fmtTok(privateAllow.length)} 人`}</strong><small>${privateDeny.length ? `已屏蔽 ${fmtTok(privateDeny.length)} 人` : '审批不破坏留空全放行'}</small></div>
      <div class="asset-summary-item"><span>好友关系快照</span><strong>${status.friendProposal?.friendStatusTrusted ? '可信' : '不可用'}</strong><small>${status.friendProposal?.friendSnapshotAt ? esc(fmtTime(status.friendProposal.friendSnapshotAt)) : '未知时不触发'}</small></div>
    </div>
    <div class="hint friend-save-result" id="friend-feature-save-result"></div>
    <section class="settings-card" id="identity-incoming-friend-box">
      <div class="control-section-title">
        <div><h3>收到的好友请求</h3><span class="muted">支持一键同意/拒绝，或在 QQ 私聊中直接回复「同意」「拒绝」「同意备注 昵称」或引用通知气泡处理</span></div>
      </div>
      <div class="identity-pilot-people" id="identity-incoming-friend-requests"></div>
    </section>
    <section class="settings-card">
      <div class="control-section-title">
        <div><h3>入站好友请求</h3><span class="muted">管理员审批与私聊白名单协同保护</span></div>
      </div>
      <div class="friend-policy-banner ${openAllPrivate ? 'is-open-all' : 'is-whitelist'}">${esc(policyBannerText)}</div>
      <div class="field-row">
        <div class="field"><label>入站请求待审批上限</label><input type="number" id="cfg-identity-incoming-max-pending" min="1" max="500" value="${esc(incoming.maxPending ?? 50)}" /></div>
      </div>
      <div class="checkbox-row switch-row">
        <input type="checkbox" id="cfg-identity-incoming-auto-whitelist" ${incoming.autoWhitelist !== false ? 'checked' : ''} />
        <label for="cfg-identity-incoming-auto-whitelist">启用指定私聊白名单时，同意后自动追加该好友（留空全放行模式下保持空白）</label>
      </div>
      <div class="hint" id="identity-friend-protocol">${esc(status.friendProposal?.protocolNote || '')}</div>
    </section>
    <details class="pc7-legacy-fold" id="friend-legacy-issue10-fold">
      <summary>已退役的主动加好友实验参数与历史评估记录（Issue #10，默认收纳 · 候选 ${fmtTok(proposalCounts.pending)} / 评估 ${fmtTok(opportunityCounts.total)}）</summary>
      <section class="settings-card">
        <div class="control-section-title">
          <div><h3>基础设置</h3><span class="muted">主动加好友已退役（Issue #10），以下主动配置不再生效；入站好友请求审批不受影响</span></div>
        </div>
        <div class="field-row">
          <!-- 管理员 QQ 的唯一编辑入口在「设置 → 模型 API → 全局管理员 QQ」：这里从第一次渲染起
               就是"提示 + hidden 镜像"，DOM 不再变化（原来渲染真输入框、随后被 stable-features 换成
               hidden，于是"切走再回来这一格就没了"）。保存路径读的仍是 #cfg-identity-friend-owner。 -->
          <div class="field"><label>好友审批管理员 QQ</label>
            <span class="hint u-m-0">统一在「设置 → 模型 API → 全局管理员 QQ」里配置
              <button type="button" class="link-btn" data-open-settings="api">去设置</button></span>
            <input type="hidden" id="cfg-identity-friend-owner" data-global-admin-mirror="true" value="${esc(friend.ownerUin || '')}" /></div>
          <div class="field"><label>候选生成模式</label><select id="cfg-identity-friend-mode"><option value="triggered" ${friend.mode === 'triggered' ? 'selected' : ''}>消息触发评估</option><option value="prompt" ${friend.mode !== 'triggered' ? 'selected' : ''}>旧版提示词提名</option></select></div>
          <div class="field"><label>旧模式最低累计消息</label><input type="number" id="cfg-identity-friend-min-messages" min="1" max="10000" value="${esc(friend.minMessageCount ?? 50)}" /></div>
          <div class="field"><label>同一用户冷却天数</label><input type="number" id="cfg-identity-friend-cooldown" min="1" max="365" value="${esc(friend.cooldownDays ?? 30)}" /></div>
          <div class="field"><label>主动候选待审批上限</label><input type="number" id="cfg-identity-friend-max-pending" min="1" max="100" value="${esc(friend.maxPending ?? 10)}" /></div>
        </div>
        <div class="checkbox-row switch-row">
          <input type="checkbox" id="cfg-identity-friend-dispatch" ${friend.activeDispatchEnabled === true ? 'checked' : ''} />
          <label for="cfg-identity-friend-dispatch">管理员批准后主动发送好友申请</label>
        </div>
      </section>
      <section class="settings-card">
        <div class="control-section-title">
          <div><h3>触发条件</h3><span class="muted">消息进入评估队列前先过这些门槛</span></div>
        </div>
        <div class="field-row">
          <div class="field"><label>抽签概率（%）</label><input type="number" id="cfg-friend-trigger-probability" min="0" max="100" step="0.1" value="${esc((Number(triggered.probability ?? 0.05) * 100).toFixed(1))}" /></div>
          <div class="field"><label>统计窗口（天）</label><input type="number" id="cfg-friend-trigger-history-days" min="1" max="365" value="${esc(triggered.historyDays ?? 30)}" /></div>
          <div class="field"><label>最低有效发言</label><input type="number" id="cfg-friend-trigger-min-messages" min="0" max="10000" value="${esc(triggered.minMessages ?? 50)}" /></div>
          <div class="field"><label>最低活跃日</label><input type="number" id="cfg-friend-trigger-min-days" min="0" max="365" value="${esc(triggered.minActiveDays ?? 3)}" /></div>
          <div class="field"><label>最低双向交流</label><input type="number" id="cfg-friend-trigger-min-exchanges" min="0" max="1000" value="${esc(triggered.minDirectExchanges ?? 3)}" /></div>
          <div class="field"><label>触发消息最长延迟（分钟）</label><input type="number" id="cfg-friend-trigger-max-age" min="1" max="1440" value="${esc(triggered.maxTriggerAgeMinutes ?? 10)}" /></div>
          <div class="field"><label>好友快照最长缓存（分钟）</label><input type="number" id="cfg-friend-trigger-friend-age" min="1" max="1440" value="${esc(triggered.friendStatusMaxAgeMinutes ?? 15)}" /></div>
        </div>
      </section>
      <section class="settings-card">
        <div class="control-section-title">
          <div><h3>频率与配额</h3><span class="muted">冷却、每日额度与提名分数线</span></div>
        </div>
        <div class="field-row">
          <div class="field"><label>抽签冷却（分钟）</label><input type="number" id="cfg-friend-trigger-draw-cooldown" min="1" max="10080" value="${esc(triggered.drawCooldownMinutes ?? 30)}" /></div>
          <div class="field"><label>每人每日抽签上限</label><input type="number" id="cfg-friend-trigger-max-draws" min="1" max="1000" value="${esc(triggered.maxDrawsPerUserPerDay ?? 6)}" /></div>
          <div class="field"><label>每日模型评估上限</label><input type="number" id="cfg-friend-trigger-max-reviews" min="0" max="1000" value="${esc(triggered.maxReviewsPerDay ?? 10)}" /></div>
          <div class="field"><label>提名分数线</label><input type="number" id="cfg-friend-trigger-threshold" min="0" max="100" value="${esc(triggered.scoreThreshold ?? 70)}" /></div>
          <div class="field"><label>模型跳过冷却（天）</label><input type="number" id="cfg-friend-trigger-skip-cooldown" min="0" max="365" value="${esc(triggered.skipCooldownDays ?? 7)}" /></div>
          <div class="field"><label>评估失败冷却（分钟）</label><input type="number" id="cfg-friend-trigger-error-cooldown" min="1" max="10080" value="${esc(triggered.errorCooldownMinutes ?? 60)}" /></div>
          <div class="field"><label>评估排队期限（秒）</label><input type="number" id="cfg-friend-trigger-queue-age" min="5" max="3600" value="${esc(triggered.maxQueueAgeSeconds ?? 120)}" /></div>
        </div>
      </section>
      <section class="settings-card">
        <div class="control-section-title">
          <div><h3>评分权重</h3><span class="muted">四项权重共同决定提名分数</span></div>
        </div>
        <div class="field-row">
          <div class="field"><label>互动质量权重</label><input type="number" id="cfg-friend-weight-quality" min="0" max="100" value="${esc(triggered.weights?.quality ?? 40)}" /></div>
          <div class="field"><label>交流意愿权重</label><input type="number" id="cfg-friend-weight-interest" min="0" max="100" value="${esc(triggered.weights?.interest ?? 30)}" /></div>
          <div class="field"><label>双向投入权重</label><input type="number" id="cfg-friend-weight-reciprocity" min="0" max="100" value="${esc(triggered.weights?.reciprocity ?? 20)}" /></div>
          <div class="field"><label>关系稳定权重</label><input type="number" id="cfg-friend-weight-stability" min="0" max="100" value="${esc(triggered.weights?.stability ?? 10)}" /></div>
        </div>
        <div class="hint">已经是好友的用户不会进入抽签或模型评估；好友状态无法确认时同样不会触发。四项权重合计必须为 100。</div>
      </section>
      <section class="settings-card" id="identity-friend-proposal-box">
        <h3>主动好友候选</h3>
        <div class="identity-pilot-people" id="identity-friend-proposals"></div>
      </section>
      <section class="settings-card" id="identity-friend-opportunity-box">
        <h3>消息触发与评估记录</h3>
        <div class="identity-pilot-people" id="identity-friend-opportunities"></div>
      </section>
    </details>`;
  if (!setHtmlIfChanged(box, __html)) return;
  const receipt = $('#friend-feature-save-result');
  if (receipt) friendFormSnapshots().set(receipt, c);
  $('#friend-feature-refresh')?.addEventListener('click', () => loadFriendFeaturePage());
  $('#friend-feature-save')?.addEventListener('click', saveFriendFeatureConfig);
}

async function persistFriendSettings({
  loadFriendFeaturePage, syncGraduatedFeatureNavigation, clampInt,
  state
}) {
  const result = $('#friend-feature-save-result');
  const c = friendFormSnapshots().get(result);
  if (!result || !c) return;
  const patch = {
    identityPilot: {
      friendProposal: {
        ownerUin: $('#cfg-identity-friend-owner')?.value?.trim() || '',
        mode: $('#cfg-identity-friend-mode')?.value === 'prompt' ? 'prompt' : 'triggered',
        activeDispatchEnabled: $('#cfg-identity-friend-dispatch')?.checked === true,
        minMessageCount: clampInt($('#cfg-identity-friend-min-messages')?.value, 1, 10000, 50),
        cooldownDays: clampInt($('#cfg-identity-friend-cooldown')?.value, 1, 365, 30),
        maxPending: clampInt($('#cfg-identity-friend-max-pending')?.value, 1, 100, 10),
        triggered: {
          probability: Math.min(1, Math.max(0, Number($('#cfg-friend-trigger-probability')?.value) / 100 || 0)),
          historyDays: clampInt($('#cfg-friend-trigger-history-days')?.value, 1, 365, 30),
          minMessages: clampInt($('#cfg-friend-trigger-min-messages')?.value, 0, 10000, 50),
          minActiveDays: clampInt($('#cfg-friend-trigger-min-days')?.value, 0, 365, 3),
          minDirectExchanges: clampInt($('#cfg-friend-trigger-min-exchanges')?.value, 0, 1000, 3),
          maxTriggerAgeMinutes: clampInt($('#cfg-friend-trigger-max-age')?.value, 1, 1440, 10),
          friendStatusMaxAgeMinutes: clampInt($('#cfg-friend-trigger-friend-age')?.value, 1, 1440, 15),
          drawCooldownMinutes: clampInt($('#cfg-friend-trigger-draw-cooldown')?.value, 1, 10080, 30),
          maxDrawsPerUserPerDay: clampInt($('#cfg-friend-trigger-max-draws')?.value, 1, 1000, 6),
          maxReviewsPerDay: clampInt($('#cfg-friend-trigger-max-reviews')?.value, 0, 1000, 10),
          skipCooldownDays: clampInt($('#cfg-friend-trigger-skip-cooldown')?.value, 0, 365, 7),
          errorCooldownMinutes: clampInt($('#cfg-friend-trigger-error-cooldown')?.value, 1, 10080, 60),
          maxQueueAgeSeconds: clampInt($('#cfg-friend-trigger-queue-age')?.value, 5, 3600, 120),
          scoreThreshold: clampInt($('#cfg-friend-trigger-threshold')?.value, 0, 100, 70),
          weights: {
            quality: clampInt($('#cfg-friend-weight-quality')?.value, 0, 100, 40),
            interest: clampInt($('#cfg-friend-weight-interest')?.value, 0, 100, 30),
            reciprocity: clampInt($('#cfg-friend-weight-reciprocity')?.value, 0, 100, 20),
            stability: clampInt($('#cfg-friend-weight-stability')?.value, 0, 100, 10)
          }
        }
      },
      incomingFriendRequest: {
        autoWhitelist: $('#cfg-identity-incoming-auto-whitelist')?.checked !== false,
        maxPending: clampInt($('#cfg-identity-incoming-max-pending')?.value, 1, 500, 50)
      }
    }
  };
  result.textContent = '保存中…';
  const tab = state.tab;
  const current = () => state.tab === tab && result === $('#friend-feature-save-result')
    && friendFormSnapshots().get(result) === c;
  try {
    const response = await api('/api/config', {
      method: 'POST', configSnapshot: c,
      body: JSON.stringify(patch)
    });
    if (!current() || tab !== 'friends') return;
    if (!response?.config || !api.configRevision?.(response.config)) {
      result.textContent = '未确认保存结果，请保留草稿并刷新后再检查。';
      return;
    }
    friendFormSnapshots().set(result, response.config);
    state.config = response.config;
    syncGraduatedFeatureNavigation(state.config);
    await loadFriendFeaturePage();
  } catch (error) {
    if (current()) result.textContent = `保存失败：${error.message}`;
  }
}

export { paintFriendSettings, persistFriendSettings };
