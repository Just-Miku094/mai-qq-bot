import { renderIndex } from './plugin-catalog.js';
import { setStatus } from './plugin-status.js';
import { api } from '../core/api.js';
import { $ } from '../core/dom.js';
import { renderTabCounts, renderPane } from './plugin-tabs.js';
import { renderInstalled, renderTrust } from './plugin-installed.js';

/**
 * 渲染插件页并兜住异常。打开详情/分面/排序/搜索都是**同一条"点了没反应"**的路径：
 * 事件委托里的异常会成为未处理的 rejection（浏览器只留一行 console 错误），
 * 用户看到的是按钮失灵。渲染出错就说出来。
 */
function safeRenderIndex(model) {
  try { renderIndex(model, model.lastIndex, model.lastState); } catch (error) { setStatus(model, `刷新插件页失败：${error?.message || error}`, { tone: 'error' }); }
}

function createPluginRefresh(model) {
  return async function refreshPlugins() {
    try {
      const state = await api('/api/plugins');
      const enabledBox = $('#cfg-plugins-enabled');
      if (enabledBox) enabledBox.checked = state?.enabled === true;
      const iso = $('#plugins-isolation');
      if (iso) {
        const isolation = state?.isolation || {};
        const net = isolation.net
          ? '网络也是断的（插件进程在无网络的命名空间里，要联网只能走宿主那条有审计的路）。'
          : '但它拦不住网络（Node 权限模型不管网络；本机也没有可用的网络命名空间），所以它看到的内容可能被外发。';
        if (isolation.supported) {
          // 状态带已经给了"可用/不可用"的结论，这句只补**它说不清的那部分**（拦不住网络意味着什么）
          iso.textContent = `插件进程读不到配置文件、起不了子进程、写不了文件；${net}`;
        } else if (state?.requireIsolation === false) {
          // 配置里明确关掉了 requireIsolation：插件**是会被加载的**（每行也会标"未隔离运行"），
          // 这里再说"不会被加载"就是自相矛盾 —— 用户正是那个明确关掉的人
          iso.textContent = '⚠️ 本机 Node 没有权限隔离，而配置里关掉了 plugins.requireIsolation：插件会以「未隔离」方式运行，读得到 config.json（风险自负，下面每行也会标出来）。';
        } else {
          iso.textContent = '⚠️ 本机 Node 不支持权限隔离 —— 插件不会被加载（换 Node，或明确关掉 plugins.requireIsolation，那时它们会以未隔离方式运行）。';
        }
      }
      // **先渲染"不依赖索引"的那一半**：已装台账、页签数字、面的显隐只用到 /api/plugins；
      // 索引要走第三方的 GitHub raw，慢的时候十几秒（2026-10-16 生产实测首屏等了 20 秒）。
      // 把索引挡在前面等于让整页陪它等 —— 拆开后台账立刻可见，目录随后自己填上。
      // ⚠️ 别在这里清成空表：索引要走第三方（慢的时候十几秒），清空会让页头/页脚在这段时间里
      // 说「索引未配置」「没有配置索引来源」—— 全是假话（用户就反馈过「索引都没了」）。
      // 保留上一次的列表 + 打上 loading 标记：界面显示「读取中」，详情也不会降级成 local-only。
      model.lastIndex = { ...model.lastIndex, loading: true };
      model.lastState = state;
      renderTabCounts(model, state);
      renderPane(model);
      renderInstalled(model, state);
      renderTrust(state);
      renderIndex(model, model.lastIndex, state);

      let index = { plugins: [], skipped: [], sources: [] };
      try {
        index = await api('/api/plugins/index');
      } catch (error) {
        setStatus(model, `索引拉取失败：${error?.message || error}`, { tone: 'error' });
        // 拉不到就沿用上一次成功的列表（如果有），并让页签/页脚说"读取失败"而不是"未配置"
        index = { ...model.lastIndex, loading: false, failed: true, error: String(error?.message || error) };
      }
      // 先记下索引再渲染：那一行里的"索引里有更新版本 → 升级"提示要看索引，
      // 反过来写的话提示要等到下一次渲染才出现（要用例点出来的那种"点了没反应"）
      model.lastIndex = index;
      renderTabCounts(model, state);
      renderInstalled(model, state);       // 台账里的"有更新"提示要等索引到了才出得准
      renderTrust(state);
      renderIndex(model, index, state);
      return state;
    } catch (error) {
      setStatus(model, `读取插件状态失败：${error?.message || error}`, { tone: 'error' });
      renderInstalled(model, null);
      renderTrust(null);
      return null;
    }
  };
}

export { createPluginRefresh, safeRenderIndex };
