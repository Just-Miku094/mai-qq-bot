import fs from 'node:fs';
import { createGit } from './git.mjs';
import { createApi } from './api.mjs';
import { invalid, transient, validateTag } from './network.mjs';

export function createTransport(ctx, commands) {
  const { ensureRepository, probeConnectivity, resolveGit, materializeGit } = createGit(ctx, commands);
  const { probeConnectivityViaApi, resolveTagRevisionViaApi, materializeFromApi } = createApi(ctx);
  async function withFallback(first, operation) {
    ctx.signal.throwIfAborted();
    try { return await operation(first); }
    catch (error) {
      ctx.signal.throwIfAborted();
      if (!transient(error)) throw error;
      console.warn('[auto-update] 临时网络错误，改走另一条通道');
      return operation(first === 'git' ? 'api' : 'git');
    }
  }
  const resolve = (tag, lane) => lane === 'git' ? resolveGit(tag) : resolveTagRevisionViaApi(tag);
  function resolveTargetRevision(tag, preferred) {
    validateTag(tag);
    return withFallback(preferred, async transport => ({
      revision: await resolve(tag, transport), transport
    }));
  }
  async function materializeSource(dir, revision, preferred, tag) {
    return withFallback(preferred, async lane => {
      if (fs.readdirSync(dir).length) invalid();
      if (lane === 'api') {
        if (await resolve(tag, lane) !== revision) invalid();
        await materializeFromApi(dir, revision);
      } else {
        await materializeGit(dir, revision, tag);
      }
      return lane;
    });
  }
  async function verifySelection(tag, lane, revision) {
    if (await resolve(tag, lane) !== revision) invalid();
  }
  return {
    ensureRepository, resolveTargetRevision, materializeSource, verifySelection,
    connect: () => withFallback('git', lane => lane === 'git' ? probeConnectivity() : probeConnectivityViaApi())
  };
}
