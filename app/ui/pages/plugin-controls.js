import { $ } from '../core/dom.js';
import { upgradeAllPlugins } from './plugin-batch.js';
import { post } from './plugin-requests.js';
import { setStatus } from './plugin-status.js';
import { askForConfirmation } from '../core/dom-util.js';
import { safeRenderIndex } from './plugin-refresh.js';

// 重建骨架时绑定新控件。文件选择回调保留这一代控件的引用。
function bindPluginControls(model, refreshPlugins) {
  const { pluginFilter } = model;
  const upgradeAll = $('#plugins-upgrade-all');
  if (upgradeAll && upgradeAll.dataset.bound !== '1') {
    upgradeAll.dataset.bound = '1';
    upgradeAll.addEventListener('click', () => upgradeAllPlugins({
      post, setStatus: (text, options) => setStatus(model, text, options), refreshPlugins, askForConfirmation
    }));
  }
  // 总开关那个复选框每次渲染都重建 → 每次都要绑（旧节点连同监听一起被丢弃）
  $('#cfg-plugins-enabled')?.addEventListener('change', async (event) => {
    const enabled = event.currentTarget.checked;
    try {
      await post('/api/plugins/master', { enabled });
      setStatus(model, enabled ? '已启用插件功能' : '已关闭插件功能', { tone: 'success' });
    } catch (error) {
      event.currentTarget.checked = !enabled;
      setStatus(model, `切换失败：${error?.message || error}`, { tone: 'error' });
    }
    await refreshPlugins();
  });

  // ⚠️ 委托挂在 #plugins-page 上，而那个元素是**长期存在**的（index.html 里的静态容器，
  // 渲染只换它的 innerHTML）：
  // 每次渲染都重绑会叠监听 → 一次点击发两次请求（同类问题见人物记忆页那次复审）。
  // 排序：也是每次渲染重绑（元素会被换掉）
  const sortBox = $('#plugins-sort');
  if (sortBox) {
    sortBox.value = pluginFilter.sort;
    sortBox.addEventListener('change', () => {
      pluginFilter.sort = sortBox.value || 'updated';
        safeRenderIndex(model);
    });
  }

  // 选文件：**每次渲染都要绑**（元素每次都换），并且每次进来先清掉上一次选的包
  const fileInput = $('#plugins-file');
  const fileNameBox = $('#plugins-file-name');
  const fileButton = $('#plugins-file-install');
  const setPickedFile = (file) => {
    model.pendingPluginFile = file || null;
    if (fileButton) fileButton.disabled = !file;
    if (fileNameBox) {
      fileNameBox.textContent = file
        ? `${file.name}（${(Number(file.size || 0) / 1024).toFixed(1)}KB）—— 装上后会给内容指纹，可核对`
        : '';
    }
  };
  setPickedFile(null);
  if (fileInput) fileInput.addEventListener('change', () => setPickedFile(fileInput.files?.[0] || null));
  const dropBox = $('#plugins-file-drop');
  if (dropBox) {
    dropBox.addEventListener('dragover', (event) => event.preventDefault());
    dropBox.addEventListener('drop', (event) => {
      event.preventDefault();
      const file = event.dataTransfer?.files?.[0];
      if (file) setPickedFile(file);
    });
  }

  // 搜索框：**每次渲染都要绑** —— 它自己在每次渲染时被换成新元素（页面正文整体换 innerHTML），
  // 而 delegationBound 守卫是给"长期存在的容器"（#plugins-page）用的。绑在守卫后面的话，
  // 离开插件页再回来搜索框就死了，但旧的搜索词还生效（列表被过滤、用户莫名其妙）。
  const searchBox = $('#plugins-search');
  if (searchBox) {
    searchBox.value = pluginFilter.q;
    searchBox.addEventListener('input', () => {
      pluginFilter.q = searchBox.value;
      safeRenderIndex(model);
    });
  }
  return setPickedFile;
}

export { bindPluginControls };
