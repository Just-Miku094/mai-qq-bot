// 搜索服务与记忆设置。只读取本次渲染所需的配置和供应商列表。
import { esc } from '../core/dom.js';

function renderSearchSection(c) {
  // 每个提供方区块的初始显隐都要跟当前 provider 一致
  const prov = String(c.webSearch?.provider || 'bing');
  // 自定义搜索提供商列表（可多个），用于动态生成下拉框选项
  const customProvs = Array.isArray(c.webSearch?.providers) ? c.webSearch.providers : [];
  const providerLabel = {
    bing: 'Bing 网页解析', deepseek: 'DeepSeek 原生搜索', zhipu: '智谱 Web Search',
    bocha: '博查 AI Search', baidu: '百度千帆 AI Search', metaso: '秘塔 AI 搜索',
    doubao: '豆包搜索', tavily: 'Tavily', so360: '360 网页解析', sogou: '搜狗网页解析',
    bilibili: 'B 站搜索', aggregate: '聚合搜索'
  }[prov] || (prov.startsWith('custom:')
    ? (customProvs.find((p) => `custom:${p.id}` === prov)?.name || prov)
    : prov);
  const supplementText = prov === 'bing'
    ? '搜狗 → B 站 → Bing 站内限定 → 360'
    : (prov === 'aggregate' ? '按下方聚合源列表并发（不再叠加梗补充）' : '不启用（只有主源是 Bing 时自动补）');
  const supplementHint = prov === 'bing'
    ? '只有含“梗 / 抖音 / 什么意思 / 出处 / 热梗”或很短的中文词的查询才会补；普通查询只走主搜索。补充源不需要 Key；搜狗和 360 可能被出口 IP 风控，失败会自动换下一个。'
    : '当前主源不是 Bing：梗查询不会走自动补充链；自测按钮仍按当前配置执行。';
  return `
    <h3 id="settings-search">搜索服务</h3>
    <div class="checkbox-row"><input type="checkbox" id="cfg-websearch" ${c.webSearch?.enabled !== false ? 'checked' : ''} />
      <label for="cfg-websearch">联网搜索：启用 web_search / web_fetch 工具</label></div>
    <div class="field"><label>搜索提供方</label>
      <select id="cfg-searchprovider">
        <option value="bing" ${prov === 'bing' ? 'selected' : ''}>Bing 网页解析</option>
        <option value="so360" ${prov === 'so360' ? 'selected' : ''}>360 网页解析（中文/抖音梗）</option>
        <option value="sogou" ${prov === 'sogou' ? 'selected' : ''}>搜狗网页解析（中文/抖音梗）</option>
        <option value="bilibili" ${prov === 'bilibili' ? 'selected' : ''}>B 站搜索（梗知识/解释视频）</option>
        <option value="deepseek" ${prov === 'deepseek' ? 'selected' : ''}>DeepSeek 原生搜索</option>
        <option value="zhipu" ${prov === 'zhipu' ? 'selected' : ''}>智谱 Web Search</option>
        <option value="bocha" ${prov === 'bocha' ? 'selected' : ''}>博查 AI Search</option>
        <option value="baidu" ${prov === 'baidu' ? 'selected' : ''}>百度千帆 AI Search</option>
        <option value="metaso" ${prov === 'metaso' ? 'selected' : ''}>秘塔 AI 搜索</option>
        <option value="doubao" ${prov === 'doubao' ? 'selected' : ''}>豆包搜索（火山 Agent Plan）</option>
        <option value="tavily" ${prov === 'tavily' ? 'selected' : ''}>Tavily</option>
        <option value="aggregate" ${prov === 'aggregate' ? 'selected' : ''}>聚合搜索（多源并发）</option>
        ${customProvs.map((p) => `<option value="custom:${esc(p.id)}" ${prov === `custom:${p.id}` ? 'selected' : ''}>${esc(p.name || p.baseUrl)}（自定义 · ${p.type === 'bing' ? '网页解析' : 'JSON 接口'}）</option>`).join('')}
      </select></div>
    <div class="field"><label>最终最多展示几条结果</label>
      <input type="number" id="cfg-search-maxresults" min="1" max="10" value="${esc(Number(c.webSearch?.maxResults) > 0 ? Number(c.webSearch.maxResults) : 6)}" />
      <div class="hint">各源可以多取，最终交给模型的条数按这里收口（默认 6，运行期最多 10）。</div></div>
    <div class="field" id="search-chain-summary">
      <label>实际搜索方式</label>
      <div class="hint">
        <div><b>主搜索：</b>${esc(providerLabel)}</div>
        <div><b>普通查询：</b>实时信息、新闻、价格、教程、文档、产品参数、事实核查都走主搜索，只有梗查询才走下面的补充链。</div>
        <div><b>梗查询自动补充：</b>${esc(supplementText)}</div>
        <div>${esc(supplementHint)}</div>
        <div>模型拿不准一个词是不是梗/外号时，会显式开启梗补充（meme=true），不依赖查询里出现“梗/抖音”。</div>
      </div>
    </div>
    <div class="field">
      <label for="cfg-search-test-query">测试搜索（普通查询或梗词都行，看实际走了哪些源）</label>
      <div class="u-row-center">
        <input type="text" id="cfg-search-test-query" placeholder="例如：上海天气 / 某个梗" class="u-flex" maxlength="120" />
        <button class="btn btn-small" id="cfg-search-test-btn" type="button">测试</button>
      </div>
      <div class="checkbox-row u-mt-6"><input type="checkbox" id="cfg-search-test-meme" checked />
        <label for="cfg-search-test-meme">按梗查询强制补充（即使查询里没有“梗/抖音”也走 B 站/搜狗/站内限定）</label></div>
      <div class="hint" id="cfg-search-test-result">还没有测试。</div>
    </div>
    <div class="field" id="custom-provider-manage" ${prov.startsWith('custom:') ? '' : 'hidden'}>
      <div class="u-row-wrap">
        <button class="btn btn-small" id="test-search-provider-btn">测试这个搜索服务</button>
        <button class="btn btn-small btn-danger" id="del-search-provider-btn">删除这个搜索服务</button>
        <span id="search-provider-action-hint" class="muted u-sm"></span>
      </div>
    </div>
    <div class="field" id="bing-search-fields" ${prov === 'bing' ? '' : 'hidden'}><label>搜索地址（高级：可替换为兼容 Bing 结果格式的引擎）</label><input type="text" id="cfg-searchurl" value="${esc(c.webSearch?.searchUrl || 'https://cn.bing.com/search')}" /></div>
    <div class="field-row" id="deepseek-search-fields" ${prov === 'deepseek' ? '' : 'hidden'}>
      <div class="field"><label>DeepSeek 搜索 API Key（留空用环境变量 DEEPSEEK_API_KEY）</label>
        <div class="u-row">
          <input type="password" id="cfg-ds-searchkey" value="${esc(c.webSearch?.deepseek?.hasApiKey ? '******' : '')}" placeholder="输入新 Key 可替换；留空保持不变" autocomplete="new-password" class="u-flex" />
          <button class="btn btn-small" id="cfg-ds-searchkey-toggle" type="button">显示</button>
        </div></div>
      <div class="field"><label>模型（旧 Responses 兜底用）</label><input type="text" id="cfg-ds-searchmodel" value="${esc(c.webSearch?.deepseek?.model || 'deepseek-v4-flash')}" /></div>
      <div class="field"><label>每次返回条数（1-50）</label><input type="number" id="cfg-ds-searchcount" min="1" max="50" value="${esc(c.webSearch?.deepseek?.count ?? 10)}" /></div>
      <div class="field"><label class="checkbox-row"><input type="checkbox" id="cfg-ds-needcontent" ${c.webSearch?.deepseek?.needContent === true ? 'checked' : ''} />
        <span>额外返回正文 content（更费 token）</span></label></div>
    </div>
    <div class="field-row" id="zhipu-search-fields" ${prov === 'zhipu' ? '' : 'hidden'}>
      <div class="field"><label>智谱 API Key（留空用环境变量 ZHIPU_API_KEY）</label>
        <div class="u-row">
          <input type="password" id="cfg-zhipu-key" value="${esc(c.webSearch?.zhipu?.hasApiKey ? '******' : '')}" placeholder="输入新 Key 可替换；留空保持不变" autocomplete="new-password" class="u-flex" />
          <button class="btn btn-small" id="cfg-zhipu-key-toggle" type="button">显示</button>
        </div></div>
      <div class="field"><label>搜索引擎</label>
        <select id="cfg-zhipu-engine">
          <option value="search_std" ${c.webSearch?.zhipu?.engine === 'search_std' ? 'selected' : ''}>基础版 ¥0.01/次</option>
          <option value="search_pro" ${c.webSearch?.zhipu?.engine === 'search_pro' ? 'selected' : ''}>高级版 ¥0.03/次</option>
          <option value="search_pro_sogou" ${c.webSearch?.zhipu?.engine === 'search_pro_sogou' ? 'selected' : ''}>搜狗版 ¥0.05/次</option>
          <option value="search_pro_quark" ${c.webSearch?.zhipu?.engine === 'search_pro_quark' ? 'selected' : ''}>夸克版 ¥0.05/次</option>
        </select></div>
    </div>
    <div class="field" id="bocha-search-fields" ${prov === 'bocha' ? '' : 'hidden'}>
      <label>博查 API Key</label>
      <div class="u-row">
        <input type="password" id="cfg-bocha-key" value="${esc(c.webSearch?.bocha?.hasApiKey ? '******' : '')}" placeholder="输入新 Key 可替换；留空保持不变" autocomplete="new-password" class="u-flex" />
        <button class="btn btn-small" id="cfg-bocha-key-toggle" type="button">显示</button>
      </div></div>
    <div class="field" id="baidu-search-fields" ${prov === 'baidu' ? '' : 'hidden'}>
      <label>百度千帆 API Key（留空用环境变量 BAIDU_SEARCH_API_KEY）</label>
      <div class="u-row">
        <input type="password" id="cfg-baidu-key" value="${esc(c.webSearch?.baidu?.hasApiKey ? '******' : '')}" placeholder="输入新 Key 可替换；留空保持不变" autocomplete="new-password" class="u-flex" />
        <button class="btn btn-small" id="cfg-baidu-key-toggle" type="button">显示</button>
      </div></div>
    <div class="field" id="metaso-search-fields" ${prov === 'metaso' ? '' : 'hidden'}>
      <label>秘塔 API Key（可选，留空用官方免费额度 / 环境变量 METASO_API_KEY）</label>
      <div class="u-row">
        <input type="password" id="cfg-metaso-key" value="${esc(c.webSearch?.metaso?.hasApiKey ? '******' : '')}" placeholder="输入新 Key 可替换；留空保持不变" autocomplete="new-password" class="u-flex" />
        <button class="btn btn-small" id="cfg-metaso-key-toggle" type="button">显示</button>
      </div></div>
    <div class="field" id="doubao-search-fields" ${prov === 'doubao' ? '' : 'hidden'}>
      <label>豆包搜索 API Key（火山 Agent Plan 搜索服务 Key / 环境变量 DOUBAO_SEARCH_API_KEY）</label>
      <div class="u-row">
        <input type="password" id="cfg-doubao-key" value="${esc(c.webSearch?.doubao?.hasApiKey ? '******' : '')}" placeholder="输入新 Key 可替换；留空保持不变" autocomplete="new-password" class="u-flex" />
        <button class="btn btn-small" id="cfg-doubao-key-toggle" type="button">显示</button>
      </div></div>
    <div class="field" id="tavily-search-fields" ${prov === 'tavily' ? '' : 'hidden'}>
      <label>Tavily API Key（免费档 1000 次/月 / 环境变量 TAVILY_API_KEY）</label>
      <div class="u-row">
        <input type="password" id="cfg-tavily-key" value="${esc(c.webSearch?.tavily?.hasApiKey ? '******' : '')}" placeholder="输入新 Key 可替换；留空保持不变" autocomplete="new-password" class="u-flex" />
        <button class="btn btn-small" id="cfg-tavily-key-toggle" type="button">显示</button>
      </div>
      <div class="field u-mt-8"><label>搜索深度</label>
        <select id="cfg-tavily-depth">
          <option value="basic" ${(c.webSearch?.tavily?.searchDepth || 'basic') === 'basic' ? 'selected' : ''}>basic（快、便宜）</option>
          <option value="advanced" ${c.webSearch?.tavily?.searchDepth === 'advanced' ? 'selected' : ''}>advanced（更深、更贵）</option>
        </select></div></div>
    <div class="field" id="aggregate-search-fields" ${prov === 'aggregate' ? '' : 'hidden'}>
      <label>聚合源列表（逗号分隔，按优先级排序；可选 tavily / doubao / bing / so360 / sogou / bilibili / baidu / zhipu / bocha / metaso，选中的源需已配好 Key，so360/sogou/bilibili/bing 不需要）</label>
      <input type="text" id="cfg-aggregate-sources" value="${esc((c.webSearch?.aggregate?.sources || ['tavily', 'doubao', 'bing']).join(','))}" placeholder="tavily,doubao,bing" class="u-flex" />
      <label>每源结果条数（2~6）</label>
      <input type="number" id="cfg-aggregate-count" min="2" max="6" value="${esc(c.webSearch?.aggregate?.count || 4)}" class="u-w-100" />
    </div>

    <h3>添加自定义搜索服务</h3>
    <div class="field-row">
      <div class="field"><label>名称（自己辨认用）</label>
        <input type="text" id="new-sp-name" placeholder="例如：自建 SearXNG" /></div>
      <div class="field"><label>类型</label>
        <select id="new-sp-type">
          <option value="openai">JSON 搜索接口（POST）</option>
          <option value="bing">网页解析（Bing 结果格式）</option>
        </select></div>
    </div>
    <div class="field"><label>接口地址 / 搜索页地址</label>
      <input type="text" id="new-sp-baseurl" placeholder="JSON 类型：https://your-search.example.com/search；网页类型：https://your-searx.example.com/search" class="u-full" /></div>
    <div class="field-row">
      <div class="field"><label>API Key（可选）</label>
        <div class="u-row">
          <input type="password" id="new-sp-apikey" placeholder="多数自建服务留空即可" autocomplete="new-password" class="u-flex" />
          <button class="btn btn-small" id="new-sp-apikey-peek" type="button">显示</button>
        </div></div>
      <div class="field"><label>模型名（可选）</label>
        <input type="text" id="new-sp-model" placeholder="Responses API 风格才需要" /></div>
    </div>
    <div class="search-inline">
      <button class="btn btn-small" id="add-search-provider-btn">＋ 添加并选中</button>
      <span id="add-search-provider-hint" class="muted u-sm"></span>
    </div>
  `;
}

function memorySettingsHtml(c, state) {
  const mem = c.memory || {};
  const vis = mem.visibility || {};   // #13 可见性策略（默认 global + 不隐藏）
  const providers = state.providers || [];
  const useChat = mem.useChatModel !== false;
  const selP = providers.find((p) => p.id === mem.provider);
  const currentDisplay = selP ? `${selP.displayName || selP.id} · ${mem.model || '未选模型'}` : (mem.model || '未选模型');
  return `
    <h3 id="settings-memory">记忆整理</h3>
    <div class="checkbox-row"><input type="checkbox" id="cfg-mem-consolidate" ${mem.consolidateEnabled !== false ? 'checked' : ''} />
      <label for="cfg-mem-consolidate">启用记忆自动整理</label></div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-mem-handoff" ${mem.handoffEnabled !== false ? 'checked' : ''} />
      <label for="cfg-mem-handoff">允许模型自动写「会话交接」（下次唤醒时带上）</label></div>
    <div class="field-row">
      <div class="field"><label>交接有效期（分钟）</label><input type="number" id="cfg-mem-handoff-ttl" min="5" max="10080" value="${esc(mem.handoffTtlMinutes ?? 1440)}" /></div>
      <div class="field"><label>交接注入上限（字符）</label><input type="number" id="cfg-mem-handoff-max" min="500" max="12000" step="100" value="${esc(mem.handoffMaxChars ?? 4000)}" /></div>
    </div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-mem-usechat" ${useChat ? 'checked' : ''} />
      <label for="cfg-mem-usechat">使用与聊天机器人相同的模型</label></div>
    <div id="mem-model-box" ${useChat ? 'hidden' : ''}>
      <div class="field"><label>记忆整理模型（点击选择）</label>
        <div class="u-row">
          <input type="text" id="cfg-mem-model-pick" readonly placeholder="点击选择模型" value="${esc(currentDisplay)}" class="u-flex-action" />
        </div>
        <div class="hint" id="mem-model-hint">${selP ? `当前：${esc(selP.displayName)} @ ${esc(selP.baseURL)}` : '尚未选择专用模型'}</div>
        <input type="hidden" id="cfg-mem-provider" value="${esc(mem.provider || '')}" />
        <input type="hidden" id="cfg-mem-model" value="${esc(mem.model || '')}" />
      </div>
    </div>
    <div class="field"><label>整理冷却时间（毫秒）</label><input type="number" id="cfg-mem-interval" min="1800000" step="600000" value="${esc(mem.consolidateMinIntervalMs ?? 21600000)}" /></div>
    <div class="hint">条数超过阈值且距上次整理超过该冷却时间后，才会在运行结束后后台整理。默认 6 小时（21600000 毫秒）。</div>
    <div class="field-row u-align-start">
      <div class="field"><label>发现新人的最少发言条数</label>
        <input type="number" id="cfg-mem-discover-min" min="1" max="500" value="${esc(mem.discoverMinMessages ?? 20)}" /></div>
      <div class="field"><label>单次最多发现几人</label>
        <input type="number" id="cfg-mem-discover-max" min="1" max="20" value="${esc(mem.discoverMaxMembers ?? 3)}" /></div>
    </div>
    <div class="hint">整理（含自动整理与「整理本群记忆」）时，把"最近 2000 条里发言达到这个条数、且还没有任何印象"的群友挑出来，读他的发言提炼新印象（单次最多挑上面那个人数）。<b>门槛越高，新人越难进入记忆</b>：高于群里多数人的发言量时，这些人可能永远不会有印象。模型自己很少主动记，这里是主要入口。默认 20 条 / 3 人。</div>
    <div class="field"><label>记忆可见性</label>
      <select id="cfg-mem-visibility">
        <option value="global" ${vis.mode === 'global' ? 'selected' : ''}>全局（默认）：所有会话的印象都注入</option>
        <option value="perChat" ${vis.mode === 'perChat' ? 'selected' : ''}>仅本会话：只注入来源含当前会话的印象</option>
      </select>
      <div class="hint">改成「仅本会话」后，模型在群里只看得到这个群里观察到的印象；控制台人物记忆页仍可查全部（来源不交给模型）。</div>
    </div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-mem-hideprivate" ${vis.hidePrivateInGroup ? 'checked' : ''} />
      <label for="cfg-mem-hideprivate">群聊里隐藏「私聊来源」的印象</label></div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-mem-private-shared" ${mem.privateSharedContext === true ? 'checked' : ''} />
      <label for="cfg-mem-private-shared">所有私聊共用最近消息与交接（默认关）</label></div>
    <div class="hint">打开后，机器人跟不同好友聊天时会看到彼此的最近私聊内容（消息会标「与 &lt;QQ&gt;」），更像同一个“人”；代价是不同好友的上下文会混在一起、更费 token，也可能把 A 的话带到 B 的对话里。写入和发送目标不变，群聊不受影响。</div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-mem-cross-scope-shared" ${mem.crossScopeSharedContext === true ? 'checked' : ''} />
      <label for="cfg-mem-cross-scope-shared">群聊与私聊共用最近上下文（默认关）</label></div>
    <div class="hint">打开后，机器人在任意群或私聊里都能看到其他群/好友的最近消息与最多 3 份交接（消息会标「群 &lt;群号&gt;」或「与 &lt;QQ&gt;」）。这会把 A 群/好友的话带到 B 的对话里，隐私边界最大、也更费 token；写入、发送目标和人物印象可见性都不变。打开这个后，上面的「所有私聊共用」已经包含在内，不必再开。</div>
    <div class="field-row u-align-start">
      <div class="field"><label for="cfg-mem-max-per-person">每人最多保留印象（条）</label>
        <input type="number" id="cfg-mem-max-per-person" min="5" max="200" value="${esc(mem.maxImpressionsPerPerson ?? 50)}" />
        <div class="hint">5–200，默认 50；控制台手写的印象永远保留，不会被这个上限删掉。</div></div>
      <div class="field"><label for="cfg-mem-retention-days">自动印象保留（天）</label>
        <input type="number" id="cfg-mem-retention-days" min="0" max="3650" value="${esc(mem.impressionRetentionDays ?? 0)}" />
        <div class="hint">0 = 不按时间过期（默认）；可设 1–3650 天。手写印象不受影响。</div></div>
    </div>`;
}

export { renderSearchSection, memorySettingsHtml };
