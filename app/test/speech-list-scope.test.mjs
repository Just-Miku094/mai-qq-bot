import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-list-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { DEFAULT_CONFIG, getConfig, updateConfig, getConfigConflict } = await import('../src/core/config.js');
const { registerProviderRoutes } = await import('../src/console/routes/providers.js');
const { registerMediaSettingsRoutes } = await import('../src/console/routes/media-settings.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const A = 'https://fixture.invalid/Tenant/v1';
const B = 'https://fixture.invalid/tenant/v1';
const secret = randomUUID();
const fresh = randomUUID();
const handlers = new Map();
const router = { add(method, name, fn) { handlers.set(method + ' ' + name, fn); } };
const noop = () => {};
const deps = {
  readBody: req => req.body, json: (_, status, body) => ({ status, body }), getConfig,
  auditWrite: noop, keyEndpointAllowed: () => true, sanitizeProvider: noop,
  asrInstallSnapshot: noop, getAsrRunning: noop, removeLocalAsrFiles: noop, startAsrInstall: noop, log: noop,
  updateConfig, getConfigConflict, emit: noop, safeConfigWithAsrStatus: noop, getBoundServerHost: noop,
  dataDir: dir, stableJson: JSON.stringify, configLog: noop, mcpLog: noop, store: {}, sessions: {},
  orchestrator: {}, mcpManager: {}, pluginRegistry: {}, syncIncidentPilot: noop, syncIdentityPilot: noop,
  syncSlangPilot: noop, dailyMoments: {}, lifeFeed: {}, groupDigest: {}, adminBriefing: {}, qzoneInteractions: {}
};
registerConfigRoutes(router, deps);
registerProviderRoutes(router, deps);
registerMediaSettingsRoutes(router, deps);
beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.asr = { ...cfg.asr, enabled: true, provider: 'openai', baseUrl: A, apiKey: secret, apiKeyProvider: 'openai', apiKeyHost: 'fixture.invalid' };
  cfg.tts = { ...cfg.tts, enabled: true, provider: 'openai', baseUrl: A, apiKey: secret, apiKeyService: 'custom', keys: { custom: secret } };
  updateConfig(cfg);
});
after(() => fs.rmSync(dir, { force: true, recursive: true }));

for (const channel of ['asr', 'tts']) {
  const post = async body => {
    const headers = {};
    await handlers.get('GET /api/config')({}, { setHeader(k, v) { headers[k.toLowerCase()] = v; } });
    return handlers.get('POST /api/' + channel + '/models')({ headers, body }, {});
  };
  for (const [label, baseUrl, apiKey, authorized] of [
    ['original', A, '', 'original'], ['equivalent', 'https://FIXTURE.invalid:443/Tenant/v1/', '******', 'original'],
    ['case is another tenant', B, '', 'none'], ['mask cannot grant', B, '******', 'none'],
    ['revealed old key', B, secret, 'none'], ['fresh key', B, fresh, 'fresh'],
    ['scheme', A.replace('https:', 'http:'), '', 'none'], ['new port', A.replace('.invalid', '.invalid:8443'), '', 'none'],
    ['foreign', 'https://other.invalid/v1', secret, 'none'],
    ['encoded slash', A + '%2f', secret, 'none'], ['query', A + '?x', fresh, 'none'],
    ['fragment', A + '#x', fresh, 'none'], ['dot segment', A + '/..', fresh, 'none'],
    ['userinfo', A.replace('://', '://x@'), fresh, 'none']
  ]) {
    test(channel + ' listing / ' + label, async t => {
      const hits = [];
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        const auth = new Headers(options.headers).get('authorization');
        hits.push(auth === 'Bearer ' + secret ? 'original' : auth === 'Bearer ' + fresh ? 'fresh' : auth ? 'other' : 'none');
        return Response.json({ data: [{ id: channel + '-fixture' }] });
      });
      const result = await post({ baseUrl, apiKey });
      if (authorized === 'none') assert.ok(hits.every(x => x === 'none'));
      else { assert.equal(result.status, 200); assert.deepEqual(hits, [authorized]); }
    });
  }
  test(channel + ' listing / reject redirects, suppress reflected key and transport errors', async t => {
    const modes = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      modes.push(options.redirect);
      if (modes.length === 2) throw Error(secret);
      return Response.json({ data: [{ id: channel + '-' + secret }, { id: channel + '-fixture' }] });
    });
    const good = await post({ baseUrl: A });
    const bad = await post({ baseUrl: A });
    assert.equal(JSON.stringify([good, bad]).includes(secret), false);
    assert.deepEqual(modes, ['error', 'error']);
    assert.deepEqual(good.body.models, [channel + '-fixture']);
    assert.equal(bad.body.ok, false);
  });
  test(channel + ' listing / configuration changed during upload', async t => {
    let hits = 0;
    t.mock.method(globalThis, 'fetch', async () => { hits++; return Response.json([]); });
    const body = Promise.withResolvers();
    const request = post(body.promise);
    await new Promise(resolve => setImmediate(resolve));
    updateConfig({ [channel]: { baseUrl: B } });
    body.resolve({ baseUrl: A });
    const result = await request;
    assert.equal(hits, 0);
    assert.equal(result.status, 409);
  });
}
