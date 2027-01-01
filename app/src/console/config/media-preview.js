import { isDeepStrictEqual } from 'node:util';
import { getConfigGeneration, readConfigSnapshot, updateConfig } from '../../core/config.js';
import { browserRequest } from '../../core/provider-credentials.js';
import { createModelReplacement } from '../../core/model-replacement.js';

import { resolveApiKey } from '../../llm/llm.js';
import { resolveImageGenAuth } from '../../llm/image-gen.js';
import { imageCredentialTarget } from '../../core/credential-target.js';

// An inherited key and an explicit directory key can resolve to the same
// paid request. Compare the effective tuple in memory, never the raw slots.
function sameDestination(left, right, channel) {
  if (channel !== 'imageGen') return undefined;
  const target = cfg => imageCredentialTarget(cfg.imageGen, cfg.api);
  const auth = cfg => resolveImageGenAuth({ imageGen: cfg.imageGen, api: cfg.api, apiKey: resolveApiKey(cfg) });
  const a = auth(left), b = auth(right);
  return a.ok && b.ok && a.key === b.key && Boolean(target(left)) && target(left) === target(right)
    && left.imageGen?.model?.trim() === right.imageGen?.model?.trim();
}

// Keep the request's own revision private. Only its synchronous, protected
// replacement commit may advance this baseline. Never update the browser draft.
export function mediaPreview(guard, req, check) {
  let generation = getConfigGeneration();
  let revision = req.headers?.['x-config-revision'];
  let changed = false;
  function stale() {
    throw Object.assign(new Error('Preview expired'), { code: 'CONFIG_STALE' });
  }
  function read() {
    check();
    if ((browserRequest(req.headers) || req.headers?.['sec-fetch-site'])
      && req.headers?.['x-config-device-client'] !== 'mounted-v1') stale();
    const snap = readConfigSnapshot();
    if (generation !== snap.generation || !guard.revisions.matches(revision, snap)) stale();
    return snap.config;
  }
  function write(patch) {
    read();
    const saved = updateConfig(patch, { protectedWrite: true });
    changed = true;
    const installed = readConfigSnapshot();
    if (installed.generation !== generation + 1 || !isDeepStrictEqual(installed.config, saved)) stale();
    generation = installed.generation;
    revision = guard.revisions.issue(installed);
    return installed.config;
  }
  const chain = createModelReplacement({ read, write, serialize: guard.serialize, silent: true, sameDestination });
  return {
    read,
    changed: () => changed ? { configChanged: true } : {},
    stale(error) {
      if (error?.code === 'CONFIG_STALE' || error?.httpStatus === 409) return true;
      try { read(); return false; } catch { return true; }
    },
    options: {
      replacement(channel, initial, attempt, options) {
        return chain.run(channel, initial, cfg => {
          read();
          return attempt(cfg);
        }, options);
      },
      beforeDispatch: read,
      fetchFn(url, init) {
        read();
        init.signal?.throwIfAborted();
        // Redirects could replay the paid request outside this form's target.
        return fetch(url, { ...init, redirect: 'error' });
      }
    }
  };
}
