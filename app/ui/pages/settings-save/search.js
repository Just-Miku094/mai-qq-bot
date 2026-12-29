'use strict';

function collectSearchDraft({ patch, c, val, chk, enteredCredential, intKeepPositive }) {
  // 搜索 API Key：****** = 保持原 Key 不变；明文或新输入才更新
  const enteredDsKey = enteredCredential('#cfg-ds-searchkey');
  const enteredZhipuKey = enteredCredential('#cfg-zhipu-key');
  const enteredBochaKey = enteredCredential('#cfg-bocha-key');
  const enteredBaiduKey = enteredCredential('#cfg-baidu-key');
  const enteredMetasoKey = enteredCredential('#cfg-metaso-key');
  const enteredDoubaoKey = enteredCredential('#cfg-doubao-key');
  const enteredTavilyKey = enteredCredential('#cfg-tavily-key');
  patch.webSearch = {
    ...c.webSearch,
    enabled: chk('#cfg-websearch', c.webSearch?.enabled !== false),
    provider: val('#cfg-searchprovider', c.webSearch?.provider || 'bing'),
    searchUrl: val('#cfg-searchurl', c.webSearch?.searchUrl || 'https://cn.bing.com/search').trim() || 'https://cn.bing.com/search',
    maxResults: intKeepPositive(val('#cfg-search-maxresults', c.webSearch?.maxResults ?? 6), c.webSearch?.maxResults, 1, 10, 6),
    deepseek: {
      ...(c.webSearch?.deepseek || {}),
      ...(enteredDsKey && enteredDsKey !== '******' ? { apiKey: enteredDsKey } : {}),
      model: val('#cfg-ds-searchmodel', c.webSearch?.deepseek?.model || 'deepseek-v4-flash').trim() || 'deepseek-v4-flash',
      count: Math.min(50, Math.max(1, Number(val('#cfg-ds-searchcount', c.webSearch?.deepseek?.count ?? 10)) || 10)),
      needContent: chk('#cfg-ds-needcontent', c.webSearch?.deepseek?.needContent === true)
    },
    zhipu: {
      ...(c.webSearch?.zhipu || {}),
      ...(enteredZhipuKey && enteredZhipuKey !== '******' ? { apiKey: enteredZhipuKey } : {}),
      engine: val('#cfg-zhipu-engine', c.webSearch?.zhipu?.engine || 'search_std')
    },
    bocha: {
      ...(c.webSearch?.bocha || {}),
      ...(enteredBochaKey && enteredBochaKey !== '******' ? { apiKey: enteredBochaKey } : {})
    },
    baidu: {
      ...(c.webSearch?.baidu || {}),
      ...(enteredBaiduKey && enteredBaiduKey !== '******' ? { apiKey: enteredBaiduKey } : {})
    },
    metaso: {
      ...(c.webSearch?.metaso || {}),
      ...(enteredMetasoKey && enteredMetasoKey !== '******' ? { apiKey: enteredMetasoKey } : {})
    },
    doubao: {
      ...(c.webSearch?.doubao || {}),
      ...(enteredDoubaoKey && enteredDoubaoKey !== '******' ? { apiKey: enteredDoubaoKey } : {})
    },
    tavily: {
      ...(c.webSearch?.tavily || {}),
      ...(enteredTavilyKey && enteredTavilyKey !== '******' ? { apiKey: enteredTavilyKey } : {}),
      searchDepth: String(val('#cfg-tavily-depth', c.webSearch?.tavily?.searchDepth || 'basic')).trim() === 'advanced'
        ? 'advanced' : 'basic'
    },
    aggregate: {
      // 控件缺失时回退已存列表（原来回退空串 → 存出空数组，把用户配好的聚合源静默清空；
      // 2026-10-12 审查）
      sources: val('#cfg-aggregate-sources', (c.webSearch?.aggregate?.sources || []).join(',')).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 4),
      count: Math.min(6, Math.max(2, Number(val('#cfg-aggregate-count', c.webSearch?.aggregate?.count ?? '')) || 4))
    },
    // ⚠️ 这里**故意不带** webSearch.providers（自定义搜索服务列表）：它由「添加自定义搜索服务」
    // 按钮单独管理（POST /api/search-providers），且每家的 Key 存在 providers[].apiKey。
    // 以前这里回传了整份列表（上方 ...c.webSearch 已经带上了），而列表来自脱敏视图（apiKey 被删）
    // —— deepMerge 对数组是整体替换，于是"保存设置"一次就把所有自定义搜索服务的 Key 清空
    // （2026-10-03 全量审查实测）。置 undefined = 这一项本次不提交。
    providers: undefined
  };
}

export { collectSearchDraft };
