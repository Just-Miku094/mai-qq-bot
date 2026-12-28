import path from 'node:path';

export function checkSource(repository, branch) {
  if (repository.split('/').some(part => ['.', '..', '.git', '..git', '...git'].includes(part)) || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(repository)) {
    throw new Error('Automatic update repository is not an approved GitHub HTTPS URL');
  }
  if (
    !/^[A-Za-z0-9._/-]{1,100}$/.test(branch)
    || /^[.\/-]|[.]$|\/\/|\/\.|\.lock(?:\/|$)/.test(branch)
    || branch.includes('..')
    || branch.endsWith('/')
  ) {
    throw new Error('Automatic update branch is invalid');
  }
}

export function checkInstallation(deployment, { appDir, dataDir, service }) {
  if (
    path.resolve(deployment.root || '') !== appDir
    || path.resolve(deployment.data || '') !== dataDir
    || deployment.service !== service
  ) {
    throw new Error('Deployment metadata does not match this installation');
  }
}

/**
 * 本次要部署的 Release tag；没有可部署的发布版本时返回 ''。
 * 判定口径与控制台弹窗共用 checkForUpdate：branch 上的普通提交永远不部署。
 */
export function releaseTarget(notice, ignoredVersion = '') {
  if (!notice || typeof notice !== 'object') return '';
  const version = String(notice.version || '').trim();
  if (!version) return '';
  // 控制台"忽略该版本"以前只压弹窗，定时更新照样部署；这里让它真正生效
  if (ignoredVersion && version === String(ignoredVersion).trim()) return '';
  if (notice.available === true) return version;
  // unknown-deployed：当前部署不是 git 提交（例如压缩包安装），没有可比较的基线，
  // 直接安装最新 Release。
  if (notice.reason === 'unknown-deployed') return version;
  return '';
}
