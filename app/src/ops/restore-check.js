import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractBackupTar } from './backup-tar.js';
import { pinFile, privateCopy, reject, statOf, tempTree, treeSeal } from './restore-files.js';

function locate(tree) {
  const roots = [tree];
  for (const dir of fs.readdirSync(tree, { withFileTypes: true })) {
    if (dir.isDirectory()) roots.push(path.join(tree, dir.name));
  }
  const found = roots.filter(dir => statOf(path.join(dir, 'config.json')));
  if (found.length !== 1 || (found[0] !== tree && statOf(path.join(tree, 'messages.sqlite')))) reject('root');
  return found[0];
}

// Read the archived object as-is. Never invoke runtime defaults, providers,
// plugin registration, migrations or credential generation during preflight.
export function checkConfig(file) {
  const plain = x => x !== null && typeof x === 'object' && !Array.isArray(x);
  const requireShape = flag => { if (!flag) reject('config'); };
  let cfg;
  try {
    const pinned = pinFile(file, null, 8 * 1024 ** 2);
    try {
      const buf = fs.readFileSync(pinned.fd);
      pinned.check();
      cfg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf));
    } finally { pinned.close(); }
  } catch { reject('config'); }
  requireShape(plain(cfg));
  for (const key of [
    'server', 'api', 'runtime', 'security', 'onebot', 'snowluma', 'allow', 'deny', 'persona',
    'providerKeys', 'dshProviderKeys', 'modelReplacement', 'blocklist', 'store', 'plugins', 'skills',
    'asr', 'tts', 'imageGen', 'conversation', 'dailyMoments', 'memory', 'livingMemory', 'ui',
    'outbox', 'send', 'personaPerChat', 'autoUpdate', 'mcp', 'sticker', 'webSearch', 'timeControl'
  ]) if (Object.hasOwn(cfg, key)) requireShape(plain(cfg[key]));
  const scan = [[cfg, 0]];
  while (scan.length) {
    const [entry, depth] = scan.pop();
    requireShape(depth <= 64);
    for (const [key, value] of Object.entries(entry)) {
      requireShape(key !== '__proto__' && !(key === 'constructor' && value && Object.hasOwn(value, 'prototype')));
      if (value && typeof value === 'object') scan.push([value, depth + 1]);
      if (typeof value === 'number') requireShape(Number.isFinite(value));
    }
  }
  for (const list of [cfg.providers, cfg.customPersonas]) {
    if (list !== undefined) requireShape(Array.isArray(list) && list.every(plain));
  }
  for (const section of [cfg.providerKeys, cfg.dshProviderKeys]) {
    if (section) requireShape(Object.values(section).every(v => typeof v === 'string'));
  }
  for (const list of [cfg.allow?.groups, cfg.allow?.private, cfg.deny?.groups, cfg.deny?.private]) {
    if (list !== undefined) requireShape(Array.isArray(list) && list.every(v => typeof v === 'string' || Number.isSafeInteger(v)));
  }
  if (cfg.blocklist) requireShape(Object.values(cfg.blocklist).every(Array.isArray));
  const fields = (obj, keys, type) => {
    for (const key of keys) if (obj && Object.hasOwn(obj, key)) requireShape(typeof obj[key] === type);
  };
  const server = cfg.server;
  fields(server, ['host', 'token'], 'string');
  if (server && Object.hasOwn(server, 'port')) {
    requireShape(['string', 'number'].includes(typeof server.port) && /^\d+$/.test(server.port)
      && Number(server.port) >= 1 && Number(server.port) <= 65535);
  }
  if (server?.host !== undefined && !['127.0.0.1', 'localhost', '::1'].includes(server.host)) {
    requireShape(server.host.trim() && server.token?.trim());
  }
  fields(cfg.runtime, ['paused'], 'boolean');
  if (cfg.runtime && Object.hasOwn(cfg.runtime, 'mode')) requireShape(['observe', 'active'].includes(cfg.runtime.mode));
  if (cfg.api && Object.hasOwn(cfg.api, 'fallback')) requireShape(plain(cfg.api.fallback));
  for (const obj of [cfg.onebot, cfg.snowluma]) fields(obj, ['wsUrl', 'httpUrl', 'accessToken', 'httpAccessToken'], 'string');
  for (const obj of [cfg.api, cfg.api?.fallback, ...(cfg.providers || [])]) {
    fields(obj, ['baseUrl', 'apiKey', 'model', 'providerId', 'apiKeyHost'], 'string');
  }
  fields(cfg.persona, ['roleText', 'botName', 'templateId'], 'string');
  for (const obj of [cfg.plugins, cfg.skills, cfg.tts, cfg.asr, cfg.autoUpdate, cfg.dailyMoments]) {
    fields(obj, ['enabled'], 'boolean');
  }
}

async function checkDatabases(dir, workDir, options) {
  // Bound synchronous SQLite work in a dedicated process. No inherited
  // environment secrets, no inherited command-line flags, no service calls.
  const script = fileURLToPath(new URL('./restore-sqlite.js', import.meta.url));
  return new Promise((resolve, rejectPromise) => {
    const child = spawn(process.execPath, [script], {
      cwd: workDir, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      env: { TMPDIR: workDir, TMP: workDir, TEMP: workDir, HOME: workDir,
        QQ_AGENT_DATA_DIR: dir, ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) }
    });
    let data = '', failed = false;
    const abort = () => { failed = true; child.kill('SIGKILL'); };
    options.signal.addEventListener('abort', abort, { once: true });
    if (options.signal.aborted) abort();
    child.on('error', () => { failed = true; });
    child.stdout.on('data', chunk => {
      if (data.length + chunk.length > 256) abort();
      else data += chunk;
    });
    child.once('close', status => {
      options.signal.removeEventListener('abort', abort);
      try {
        options.check();
        if (failed || status !== 0) reject('database');
        const result = JSON.parse(data);
        if (result.ok !== true || !Number.isSafeInteger(result.count) || result.count < 1) {
          reject(['schema', 'legacy', 'space', 'timeout'].includes(result.code) ? result.code : 'database');
        }
        resolve(result.count);
      } catch (error) { rejectPromise(error); }
    });
  });
}

export async function withCheckedBackup(input, consume) {
  const controller = new AbortController();
  const limit = input.limits?.timeoutMs ?? 30 * 60 * 1000;
  const end = performance.now() + limit;
  const cancel = () => controller.abort();
  input.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, limit);
  const check = () => {
    if (input.signal?.aborted) reject('cancelled');
    if (controller.signal.aborted || performance.now() >= end) reject('timeout');
  };
  const opts = { ...input, signal: controller.signal, check };
  let source, work;
  try {
    check();
    source = pinFile(input.file, input.sourceIdentity, input.limits?.maxInputBytes ?? 17 * 1024 ** 3);
    work = tempTree(os.tmpdir(), 'qq-restore-');
    const archive = path.join(work.dir, 'checked.tar.gz');
    await privateCopy(source, archive, opts);
    const tree = path.join(work.dir, 'data');
    fs.mkdirSync(tree, { mode: 0o700 });
    const { entries, bytes } = await extractBackupTar(archive, tree, opts);
    const dataRoot = locate(tree);
    const seal = treeSeal(tree, check, input.limits);
    checkConfig(path.join(dataRoot, 'config.json'));
    const count = await checkDatabases(dataRoot, work.dir, opts);
    const validate = () => {
      work.verify();
      if (treeSeal(tree, check, input.limits).seal !== seal.seal) reject('changed');
      source.check();
      check();
    };
    validate();
    const result = { count, entries };
    if (consume) await consume({ dataRoot, validate, bytes, check, signal: controller.signal });
    return result;
  } catch (error) {
    if (input.signal?.aborted && error.code === 'ABORT_ERR') reject('cancelled');
    if (error.code === 'ABORT_ERR') reject('timeout');
    if (['ENOSPC', 'EDQUOT'].includes(error.code)) reject('space');
    throw error;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', cancel);
    try { source?.close(); } finally { work?.dispose(); }
  }
}
