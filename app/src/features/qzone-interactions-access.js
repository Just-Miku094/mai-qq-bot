import { getConfig } from '../core/config.js';
import { normalizeOptions } from './qzone-interactions-policy.js';

/** observe/暂停模式不自动调模型，也不做 Qzone 写操作（看别人动态另说，这里连发现都不跑）。 */
export function automationAllowed() {
  const cfg = getConfig();
  return cfg.runtime?.mode === 'active' && !cfg.runtime?.paused;
}

export function normalizedConfig() {
  return normalizeOptions(getConfig().qzoneInteractions || {});
}
