import { after, beforeEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pricing-devices-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
const { getConfig, DEFAULT_CONFIG, getConfigConflict, getConfigGeneration, updateConfig } =
  await import('../../src/core/config.js');
const { registerConfigRoutes } = await import('../../src/console/routes/config.js');
const { registerSystemRoutes, modelPricesPayload } = await import('../../src/console/routes/system.js');
const { registerPriceRoutes } = await import('../../src/console/routes/prices.js');
const { deviceGuard } = await import('../../src/console/config/device-guard.js');
const { sanitizeConfigSecrets } = await import('../../src/core/secret-keys.js');
const file = path.join(dir, 'config.json');
const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const noop = () => {};
beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api = { ...cfg.api, model: 'fixture', baseUrl: 'https://unit.invalid/v1',
    priceRemoteUrl: 'none', modelPrices: { __replace__: { fixture: { in: 1, out: 2 } } },
    channelPriceFeeds: [{ vendor: 'unit', url: 'https://unit.invalid/pricing' }] };
  updateConfig(cfg, { force: true });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function setup(overrides = {}) {
  const routes = new Map();
  const router = { add(method, name, fn) { routes.set(method + ' ' + name, fn); } };
  const controller = new AbortController();
  const audits = [];
  const deps = {
    router, getConfig, getConfigConflict, updateConfig, modelPricesPayload,
    stopSignal: controller.signal, isStopping: () => controller.signal.aborted,
    json: (_, status, body) => ({ status, body }), readBody: req => req.body,
    safeConfigWithAsrStatus: sanitizeConfigSecrets, auditWrite: (...args) => audits.push(args), emit: noop,
    getBoundServerHost: noop, stableJson: JSON.stringify, dataDir: dir, log: noop, mcpLog: noop, configLog: noop,
    store: { listChats: () => [], setSynchronous: noop, setMaxPerChat: noop },
    sessions: { setPersistIntervalMs: noop, setStoragePolicy: noop },
    orchestrator: { enforceChatControl: noop }, mcpManager: { reload: noop }, pluginRegistry: { reconfigure: noop },
    syncIncidentPilot: noop, syncIdentityPilot: noop, syncSlangPilot: noop, socialTopology: {},
    ...Object.fromEntries(['dailyMoments','lifeFeed','groupDigest','adminBriefing','qzoneInteractions']
      .map(k => [k, { reconfigure: noop }])),
    asrInstallSnapshot: noop, getAsrRunning: noop, removeLocalAsrFiles: noop, startAsrInstall: noop, ...overrides
  };
  registerSystemRoutes(deps);
  registerConfigRoutes(router, deps);
  registerPriceRoutes(router, deps);
  const guard = deviceGuard(router, deps);
  async function call(token, method, url, body, headers = {}, handle = noop) {
    const req = Object.assign(new EventEmitter(), {
      headers: { ...(token === undefined ? {} : { 'x-config-revision': token }), ...headers }, url, body
    });
    const res = Object.assign(new EventEmitter(), { setHeader(k, v) { this[k.toLowerCase()] = v; } });
    handle(req, res);
    const reply = await routes.get(method + ' ' + url.split('?')[0])(req, res, {}, new URL(url, 'http://localhost'));
    return { ...reply, revision: res['x-config-revision'], device: res['x-config-device'] };
  }
  const read = async () => (await call(undefined, 'GET', '/api/config')).revision;
  const mark = () => [getConfigGeneration(), fs.readFileSync(file, 'utf8'), audits.length];
  return { call, read, guard, controller, audits, mark };
}
export { setup, file, getConfig, updateConfig, disk };
