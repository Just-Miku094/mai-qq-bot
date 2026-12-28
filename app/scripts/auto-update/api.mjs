import { parseGithubRepo } from '../../src/update-notice.js';
import { readJsonBounded } from '../../src/core/http-body.js';
import { attempt, endpoint, invalid, request } from './network.mjs';
import { extractSourceArchive } from './archive.mjs';

export function createApi(ctx) {
  const { repository, branch, networkSettings } = ctx;
  const { owner, repo } = parseGithubRepo(repository);
  const slug = owner + '/' + repo;
  const timeout = ms => AbortSignal.any([ctx.signal, AbortSignal.timeout(ms)]);
  async function metadata(suffix) {
    const response = await request(endpoint() + '/repos/' + slug + suffix, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'qq-agent-plus-auto-update' },
      signal: timeout(networkSettings.connectivityTimeoutSeconds * 1000)
    });
    return readJsonBounded(response, 2 * 1024 * 1024);
  }

  function revision(value) {
    if (!/^[0-9a-f]{40}$/.test(value)) invalid();
    return value;
  }

  async function probeConnectivityViaApi() {
    ctx.probeStartedAt = Date.now();
    const result = await attempt(ctx, 'api probe', async () => {
      const data = await metadata('/git/ref/heads/' + branch.split('/').map(encodeURIComponent).join('/'));
      if (data?.ref !== 'refs/heads/' + branch || data.object?.type !== 'commit') invalid();
      return revision(data.object.sha);
    });
    return {
      status: 'ok', transport: 'api', checkedAt: Date.now(), attempts: result.attempts,
      latencyMs: Date.now() - ctx.probeStartedAt, repository, branch, revision: result.value, error: ''
    };
  }

  async function resolveTagRevisionViaApi(tag) {
    // /commits/<name> alone would accept a branch with the same name.
    const result = await attempt(ctx, 'api resolve', async () => {
      const ref = await metadata('/git/ref/tags/' + encodeURIComponent(tag));
      if (ref?.ref !== 'refs/tags/' + tag) invalid();
      let object = ref.object;
      for (let i = 0; object?.type === 'tag' && i < 4; i++) {
        const sha = revision(object.sha);
        const annotated = await metadata('/git/tags/' + sha);
        if (annotated.sha !== sha) invalid();
        object = annotated.object;
      }
      if (object?.type !== 'commit') invalid();
      return revision(object.sha);
    });
    return result.value;
  }

  async function materializeFromApi(workDir, revision) {
    const url = endpoint(true) + '/' + slug + '/tar.gz/' + revision;
    const { value } = await attempt(ctx, 'codeload download', async () => {
      const signal = timeout(networkSettings.fetchTimeoutSeconds * 1000);
      const response = await request(url, {
        headers: { 'user-agent': 'qq-agent-plus-auto-update' }, signal
      });
      return extractSourceArchive(response, workDir, { signal, repository, revision });
    });
    console.log('[auto-update] 源码包 sha256=' + value.sha256 + ' bytes=' + value.bytes);
  }
  return { probeConnectivityViaApi, resolveTagRevisionViaApi, materializeFromApi };
}
