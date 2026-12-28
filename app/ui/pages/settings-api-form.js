// 模型 API 表单。模板与思考区使用同一套展示函数。
import { esc } from '../core/dom.js';

function apiSettingsHtml(c, {
  state, renderModelReplacementSection, extraBodyText, splitRowsHtml, initialServiceNote,
  renderMagpieBridgeCard, isSplitThinking, modelServiceOptionsHtml, thinkingIsDefault,
  thinkingAdvancedSummary, thinkingSegHtml, thinkingHintText
}) {
  const currentProvider = (state.providers || []).find((p) => p.id === c.api.provider);
  const currentModelDisplay = (currentProvider?.modelNames || {})[c.api.model] || c.api.model;
  const fb = c.api?.fallback || {};
  const fbHasKey = Boolean(fb.hasApiKey || fb.apiKey);
  return `
    <h3 id="settings-api">模型 API</h3>
    <div class="field"><label>当前模型（点击切换）</label>
      <div class="u-row">
        <input type="text" id="cfg-model-pick" readonly placeholder="点击选择模型" value="${esc(currentModelDisplay || '')}" class="u-flex-action" />
        <button class="btn btn-small" id="test-provider-btn">测试连通性</button>
        <span id="provider-test-result" class="muted u-self-center"></span>
      </div>
      <div class="hint" id="provider-hint">${currentProvider ? `当前：${esc(currentProvider.displayName)} · ${esc(c.api.model || '未选模型')} @ ${esc(currentProvider.baseURL)}${currentProvider.hasKey ? ' · 已保存 API Key（不显示）' : ' · 未保存 API Key'}` : '尚未选择模型'}</div>
      <div class="hint u-mt-6" id="model-vision-hint"></div>
      <div class="u-mt-6"><button type="button" class="btn btn-small" id="vision-scan-btn">扫描图片能力</button><span id="vision-scan-result" class="muted u-ml-8"></span></div>
      <input type="hidden" id="cfg-provider" value="${esc(c.api.provider || '')}" />
      <input type="hidden" id="cfg-model" value="${esc(c.api.model || '')}" />
    </div>${renderMagpieBridgeCard(c, state.magpieStatus)}
    <div class="field"><label>服务预设</label>
      <select id="new-service-preset">${modelServiceOptionsHtml(c.api?.baseUrl)}</select>
      <div class="hint" id="new-service-note">${esc(initialServiceNote(c))}</div>
    </div>
    <div class="field-row">
      <div class="field"><label>Base URL（可改）</label>
        <div class="u-row">
          <input type="text" id="cfg-baseurl" placeholder="例如 https://api.deepseek.com/v1 或自建网关" value="${esc(c.api.baseUrl)}" class="u-flex" />
          <button class="btn btn-small" id="fetch-current-models-btn">获取列表</button>
        </div></div>
      <div class="field"><label>API Key</label>
        <div class="u-row">
          <input type="password" id="cfg-apikey" value="${esc((currentProvider?.hasKey || c.api.apiKey) ? '******' : '')}" placeholder="输入新 Key 可替换；留空/掩码 = 保持原 Key" autocomplete="new-password" class="u-flex" />
          <button class="btn btn-small" id="cfg-apikey-toggle" type="button">显示</button>
        </div></div>
    </div>
    <div class="hint" id="model-fetch-note">有的服务需要先填好这家的 API Key，「获取列表」才拉得到（换服务后请填这家的 Key）；如果填了 Key 仍拉不到，就是该服务不提供模型列表，直接在下面「模型 id」手填一行或多行，点「确认添加 / 保存」即可。</div>
    <div class="field"><label>模型 id（拉不到列表时手填；已有的模型用上面「当前模型」切换）</label>
      <div id="model-rows"></div>
      <div class="moment-actions">
        <button class="btn btn-small" id="add-model-row-btn">＋ 添加一行</button>
      </div>
      <div class="hint">先点「获取列表」从服务商官网拉；拉不到（或清单里没有想要的）就在这里手填一行或多行，点「确认添加 / 保存」加进当前服务的模型列表。</div></div>
    <div class="field-row">
      <div class="field"><button class="btn btn-primary" id="confirm-add-provider-btn">确认添加 / 保存</button></div>
      <div class="field"><button class="btn btn-danger" id="delete-model-btn">删除模型…</button></div>
    </div>
    <div class="hint" id="provider-action-hint">${esc(state.lastProviderHint || '')}</div>

    <div class="settings-divider"></div>
    ${renderModelReplacementSection(c)}
    <div class="settings-divider"></div>
    <h3>兜底模型</h3>
    <div class="hint">主模型鉴权失败、额度耗尽、可重试错误用尽，或两轮都被服务商审核拦截时，自动改用这里的模型再试一次；主模型正常时不会触发。切换服务商时必须单独填 Key，宿主不会把主渠道的 Key 发给另一家。</div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-fallback-enabled" ${fb.enabled === true ? 'checked' : ''} />
      <label for="cfg-fallback-enabled">启用兜底模型</label></div>
    <div class="field-row">
      <div class="field"><label>Base URL</label>
        <input type="text" id="cfg-fallback-baseurl" placeholder="留空 = 与主模型相同" value="${esc(fb.baseUrl || '')}" /></div>
      <div class="field"><label>模型 id</label>
        <input type="text" id="cfg-fallback-model" placeholder="例如 mimo-v2.6-flash" value="${esc(fb.model || '')}" /></div>
    </div>
    <div class="field"><label>API Key</label>
      <div class="u-row">
        <input type="password" id="cfg-fallback-apikey" value="${fbHasKey ? '******' : ''}" placeholder="跨服务商时必填；留空/掩码 = 保持原 Key" autocomplete="new-password" class="u-flex" />
        <button class="btn btn-small" id="cfg-fallback-apikey-toggle" type="button">显示</button>
      </div>
      <div class="hint">小米 MiMo 当前可用对话模型为 <code>mimo-v2.6-flash</code> / <code>mimo-v2.6-pro</code>；<code>mimo-v2.5</code> 对话模型已下线，继续填会在兜底时收到 400。</div>
    </div>

    <div class="field-row">
      <div class="field"><label>温度</label><input type="number" id="cfg-temperature" step="0.1" min="0" max="2" value="${esc(c.api.temperature)}" /></div>
      <div class="field"><label>单次运行最大工具轮数</label><input type="number" id="cfg-maxrounds" min="1" max="40" value="${esc(c.api.maxRounds)}" /></div>
      <div class="field"><label>单次运行累计 Token 上限</label><input type="number" id="cfg-max-run-tokens" min="20000" max="1000000" step="10000" value="${esc(c.api.maxRunTokens ?? 160000)}" /></div>
      <div class="field"><label>模型上下文窗口（Token）</label><input type="number" id="cfg-context-window-tokens" min="16000" max="2000000" step="10000" value="${esc(c.api.contextWindowTokens ?? 1000000)}" /></div>
    </div>
    <div class="field-row">
      <div class="field"><label>单次模型请求超时（秒）</label>
        <input type="number" id="cfg-api-timeout" min="5" max="300" step="5" value="${esc(Math.round((Number(c.api.timeoutMs) > 0 ? Number(c.api.timeoutMs) : 60000) / 1000))}" />
        <div class="hint">单次 HTTP 请求的等待上限，默认 60 秒；慢网关可调到 120–180 秒。</div></div>
      <div class="field"><label>单次运行总超时（秒）</label>
        <input type="number" id="cfg-run-timeout" min="30" max="240" step="10" value="${esc(Math.round((Number(c.api.runTimeoutMs) > 0 ? Number(c.api.runTimeoutMs) : 180000) / 1000))}" />
        <div class="hint">一整轮对话（含工具调用）的上限，默认 180 秒、最多 240 秒；生图/长工具链可调大。</div></div>
    </div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-vision" ${c.api.vision !== false ? 'checked' : ''} />
      <label for="cfg-vision">图片输入（关闭则移除看图工具，模型只会看到 [图片] 占位符）</label>
      <span id="vision-switch-hint" class="muted u-small-center"></span></div>
    <details class="collapsible settings-advanced" id="thinking-advanced">
      <summary>高级：思考模式${esc(thinkingAdvancedSummary(c))}</summary>
      <div class="u-pt-8">
        <div class="field" id="thinking-controls">
          <label>思考模式</label>
          <div id="thinking-seg-slot">${isSplitThinking(c) ? splitRowsHtml(c).inner : thinkingSegHtml(c)}</div>
          <div id="thinking-split-note">${isSplitThinking(c) ? splitRowsHtml(c).note : ''}</div>
          <div class="thinking-header">
            <label class="thinking-option">
              <input class="sw" type="checkbox" id="cfg-thinking-split" ${isSplitThinking(c) ? 'checked' : ''} />
              <span>按任务分别设档（聊天 / 判断总结 / 写作 / 其他）</span>
            </label>
            <label id="cfg-thinking-default-row" class="thinking-option" ${isSplitThinking(c) ? 'hidden' : ''}>
              <input class="sw" type="checkbox" id="cfg-thinking-default" ${thinkingIsDefault(c) ? 'checked' : ''} />
              <span>跟随服务商默认（不干预）</span>
            </label>
            <button class="btn btn-small u-flex-none" id="probe-thinking-btn" type="button">测试思考能力</button>
          </div>
          <div class="hint" id="thinking-hint">${esc(thinkingHintText(c))}</div>
          <div class="hint" id="probe-thinking-result" ${state.lastProbeNote ? '' : 'hidden'}>${esc(state.lastProbeNote || '')}</div>
        </div>
        <div class="field">
          <label>自定义档位映射（JSON，表外/自定义渠道用）</label>
          <textarea id="cfg-thinking-params" rows="3" class="u-full" placeholder='例如 {"low":{"reasoning_effort":"low"},"high":{"reasoning_effort":"high"}}。填了这里，档位条就会按这些键出现（仅对表外/自定义渠道生效）。'>${esc(extraBodyText(c.api?.thinkingParams))}</textarea>
          <div class="hint" id="cfg-thinking-params-hint">键是档位（off/low/medium/high/max），值是请求里要带的字段；内置预设渠道走内置形状，不受这里影响。　<strong>密钥类字段（如 authorization）在下面显示为 hasXxx 占位，明文不下发；不改这两个框＝原样保留，动了就会按你看到的存。</strong></div>
        </div>
        <div class="field">
          <label>额外请求参数（JSON）</label>
          <textarea id="cfg-extra-body" rows="3" class="u-full" placeholder='例如 {"reasoning":{"enabled":false}}。留空 = 不附加。'>${esc(extraBodyText(c.api?.extraBody))}</textarea>
          <div class="hint" id="cfg-extra-body-hint">填了就以最高优先级合并进每次请求（JSON 对象）；服务商文档里的怪参数都填这里，不用等适配。注意 stream 会被强制回非流式；model / messages / tools 会整段替换对应字段，排查异常时先清空这里。　<strong>密钥类字段（如 authorization）在下面显示为 hasXxx 占位，明文不下发；不改这两个框＝原样保留，动了就会按你看到的存。</strong></div>
        </div>
      </div>
    </details>
    <div class="settings-divider"></div>

    <h3>每日花费上限</h3>
    <div class="field">
      <label class="checkbox-row"><input type="checkbox" id="cfg-budget-enabled" ${c.api?.budget?.enabled === true ? 'checked' : ''} />
        <span>启用（按估算价累计当日用量；仅本地开关，不产生任何实际扣费动作）</span></label>
    </div>
    <div class="field-row">
      <div class="field"><label>每日上限（元）</label>
        <input type="number" id="cfg-budget-daily" min="0" step="1" value="${esc(c.api?.budget?.dailyYuan ?? 20)}" class="u-w-120" /></div>
      <div class="field"><label>超限后</label>
        <select id="cfg-budget-onexceed">
          <option value="degrade" ${(c.api?.budget?.onExceed || 'degrade') === 'degrade' ? 'selected' : ''}>降级：只回应 @（私聊与手动唤醒不受限）</option>
          <option value="block" ${c.api?.budget?.onExceed === 'block' ? 'selected' : ''}>停止：新消息不处理</option>
        </select></div>
    </div>
    <div class="hint">通知需要先配好管理员 QQ；跨日自动重置。未定价的运行不计入金额，但会在用量状态里标出次数，避免"没价＝永远不超限"。</div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-budget-notify" ${c.api?.budget?.notify !== false ? 'checked' : ''} />
      <label for="cfg-budget-notify">超限时私聊通知管理员一次</label></div>

    <div class="settings-divider"></div>

    <h3>成本怎么算</h3>
    <div class="hint u-mb-8">选一个就行，不用逐个模型配。默认第一项。</div>
    <div id="cost-mode-block">
      <label class="radio-row"><input type="radio" name="cost-mode" value="official"
        ${(!c.api.costMode || c.api.costMode === 'official') ? 'checked' : ''} />
        <span>按模型官方价估（数字是估算，不是你的账单）</span></label>
      <label class="radio-row"><input type="radio" name="cost-mode" value="multiplier"
        ${c.api.costMode === 'multiplier' ? 'checked' : ''} />
        <span>我按渠道价：官方价 ×
          <input type="number" id="cfg-cost-multiplier" step="0.01" min="0" value="${esc(c.api.costMultiplier ?? 1)}" class="u-w-80" />
          （例如 0.5 = 打五折；中转站常用；填 0 = 这个渠道不花钱）</span></label>
      <label class="radio-row"><input type="radio" name="cost-mode" value="subscription"
        ${c.api.costMode === 'subscription' ? 'checked' : ''} />
        <span>我按月付 ¥
          <input type="number" id="cfg-cost-monthly" step="1" min="0" value="${esc(c.api.costMonthlyFee ?? 0)}" class="u-w-90" />
          /月（订阅套餐、本地自建；不按 token 算）</span></label>
      <label class="checkbox-row u-mt-6"><input type="checkbox" id="cfg-fallback-current"
        ${c.api.fallbackToCurrentModel !== false ? 'checked' : ''} />
        <label for="cfg-fallback-current">没有价格的模型按「当前模型」的价估算（推荐：避免出现"未定价"）</label></label>
      <div class="hint u-mt-4" id="cost-mode-status"></div>
    </div>

    <details class="collapsible settings-advanced" id="price-advanced">
      <summary>高级：逐模型定价 / 渠道价目表 / 远程价格表</summary>
      <div class="checkbox-row u-mt-8"><input type="checkbox" id="cfg-useofficialprice" ${c.api.useOfficialPrice !== false ? 'checked' : ''} />
        <label for="cfg-useofficialprice">用内置官方价格表估算（按模型 id 自动匹配；走中转站请关掉）</label></div>

      <div class="field u-mt-6"><label>远程价格表 URL</label>
        <div class="u-row">
          <input type="text" id="cfg-price-remote-url" placeholder="留空 = 项目默认价格表；none = 关闭" value="${esc(c.api.priceRemoteUrl || '')}" class="u-flex" />
          <button class="btn btn-small" id="price-feed-refresh-btn" title="不等定时，立即拉一次">立即拉取</button>
        </div>
        <div class="hint u-mt-4" id="price-feed-status"></div>
        <div class="hint u-mt-2">内网/自建价目表默认会被 SSRF 防护拦截；确需拉取请在 config.json 设置 <code>security.allowPrivatePriceHosts: true</code> 后重载配置。</div>
      </div>

      <!-- 从渠道自动拉价（探测）：把中转站/自建渠道公布的价格拉下来，写成"渠道价" -->
      <div class="settings-divider"></div>
      <h3>从渠道自动拉价</h3>
    <div class="field">
      <label>渠道地址（默认使用上方 Base URL；one-api / new-api 会读取该地址的 /api/pricing 倍率）</label>
      <div class="u-row">
        <input type="text" id="probe-url" placeholder="https://api.example.com/provider/v1"
          value="${esc(c.api.baseUrl || '')}" class="u-flex" />
        <button class="btn btn-small" id="probe-btn">探测</button>
      </div>
      <div class="hint u-mt-4" id="probe-status">探测只做预览，不会改动任何配置；确认后才写成"渠道价"。</div>
      <div class="hint u-mt-2">内网渠道默认会被 SSRF 防护拦截（见上方 <code>security.allowPrivatePriceHosts</code>）。</div>
      <div id="probe-result" class="hidden u-mt-8"></div>
    </div>

    <!-- 渠道价目表：每个渠道一份，自动拉取（配置里的 channelPriceFeeds） -->
    <div class="field u-mt-10"><label>渠道价目表（每个渠道一份，启动时自动刷新）</label>
      <div id="channel-feeds"></div>
      <div class="provider-actions">
        <input type="text" id="channel-feed-vendor" placeholder="渠道名（留空用当前渠道）" class="provider-key" />
        <input type="text" id="channel-feed-url" placeholder="价目表 URL（http(s)://…/pricing.json）" class="provider-endpoint" />
        <button class="btn btn-small" id="channel-feed-add">添加并拉取</button>
      </div>
      <div class="hint u-mt-4" id="channel-feed-hint">拉到的价只在该渠道的调用上生效；手填的价仍然优先。</div>
    </div>

    <!-- 当前模型的价格卡片：切换模型时内容跟着变 -->
    <div class="price-card" id="model-price-card">
      <div class="pc-head">
        <span class="pc-title">当前模型单价</span>
        <span class="pc-model" id="pc-model">${esc(c.api.model || '（未选择模型）')}</span>
      </div>
      <div class="pc-rows">
        <div class="pc-row"><span class="pc-label">生效价</span>
          <span class="pc-effective" id="pc-effective">—</span></div>
      </div>
      <div class="pc-note" id="pc-note"></div>
      <div class="pc-subhead">自填单价（元/百万 token）</div>
      <div class="pc-rows">
        <div class="pc-row"><span class="pc-label">输入</span>
          <input type="number" id="cfg-price-in" step="0.01" min="0" value="0" /><span class="pc-unit">元/百万</span></div>
        <div class="pc-row"><span class="pc-label">输出</span>
          <input type="number" id="cfg-price-out" step="0.01" min="0" value="0" /><span class="pc-unit">元/百万</span></div>
        <div class="pc-row"><span class="pc-label">缓存命中</span>
          <input type="number" id="cfg-price-cached" step="0.01" min="0" value="0" /><span class="pc-unit">元/百万</span></div>
      </div>
      <div class="pc-note" id="pc-input-note"></div>
    </div>

    <div class="search-options">
      <button class="btn btn-small" id="pc-price-btn">给这个模型定价</button>
      <button class="btn btn-small" id="batch-price-btn">批量自定义价格编辑</button>
      <span class="muted u-small-center">填你的渠道实付价（覆盖官方价）；也可为多个模型分别设定</span>
    </div>
    </details>

`;
}

export { apiSettingsHtml };
