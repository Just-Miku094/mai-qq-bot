import { api } from '../core/api.js';
import { askForConfirmation } from '../core/dom-util.js';

/** 把用户选的文件读成 base64（走同一条 JSON 请求通道；服务端算 sha256 并回传供核对）。 */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

async function post(path, body) {
  return api(path, { method: 'POST', body: JSON.stringify(body) });
}

// 手动安装（文件/URL）也可能撞上同 id 升级：服务端返回 409 + diff，控制台不能只显示错误。
// 展示权限面变化，确认后带 diffHash 重试一次；取消则抛一个可识别的错误。
async function postPluginInstall(path, body) {
  try {
    return await post(path, body);
  } catch (error) {
    const diff = error?.data?.diff;
    const confirmCode = error?.code === 'E_UPGRADE_CONFIRM' || error?.code === 'E_UPGRADE_CONFIRM_STALE';
    if (!confirmCode || !diff?.diffHash) throw error;
    const lines = (diff.summary || []).join('\n') || '（权限面有变化）';
    const ok = await askForConfirmation(
      `这次安装会升级同 id 插件并改变权限：\n\n${lines}\n\n`
      + '升级后相关写开关会自动关闭、对象级批准与待批会清空，需要重新授权。确认继续？'
    );
    if (!ok) {
      const cancelled = new Error('已取消升级');
      cancelled.cancelled = true;
      throw cancelled;
    }
    return post(path, { ...body, expectedDiffHash: diff.diffHash });
  }
}

export { post, postPluginInstall, fileToBase64 };
