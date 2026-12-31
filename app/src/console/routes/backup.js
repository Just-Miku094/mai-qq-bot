// Queue destructive actions outside the service cgroup. The independent CLI
// checks the pinned inputs again before it can stop a managed instance.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DATA_DIR, ROOT } from '../../core/paths.js';
import { backupKeyFile } from '../../core/backup-key.js';
import { backupFailure, checkBackupSource } from './backup-check.js';

const backupDir = () => path.resolve(process.env.QQ_AGENT_BACKUP_DIR || path.join(os.homedir(), 'qq-agent', 'backups'));
const dataDir = path.resolve(DATA_DIR);
const shellQuote = value => "'" + String(value).replace(/'/g, "'\\''") + "'";
const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
const statFile = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const legalName = name => typeof name === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.tar\.gz(?:\.enc)?$/u.test(name)
  && Buffer.byteLength(name) <= 255;
const failure = (err, fallback) => backupFailure(err?.reason || fallback);
function reject(reason) { throw Object.assign(new Error(reason), { reason }); }

function serviceName() {
  if (process.env.QQ_AGENT_SERVICE) return process.env.QQ_AGENT_SERVICE;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(ROOT, '.deployment.json'), 'utf8'));
    if (typeof meta?.service === 'string' && meta.service.trim()) return meta.service.trim();
  } catch { /* Deploy metadata is optional for a source checkout. */ }
  return 'qq-agent-linux.service';
}

function queueKeyArgs(create) {
  // Never silently downgrade from a higher priority environment key.
  if (process.env.QQ_AGENT_BACKUP_KEY?.trim()) reject('keyFile');
  const file = path.resolve(backupKeyFile());
  let st;
  try { st = statFile(file); } catch { reject('keyFile'); }
  if (!st && !create) reject('keyFile');
  if (st && (!st.isFile() || st.nlink !== 1n || Number(st.uid) !== process.getuid?.()
    || (st.mode & 0o077n) || st.size < 32n || st.size > 4096n)) reject('keyFile');
  return ['--key-file', file, '--key-identity', st ? identity(st) : 'missing'];
}

function managerEnv() {
  const env = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LANG', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function scheduler(invoke) {
  let pending;
  function busy() {
    if (!pending) return false;
    // Cover the interval before a freshly queued timer is visible.
    if (Date.now() < pending.until) return true;
    for (const name of [pending.unit, pending.unit + '.timer']) {
      try {
        const probe = invoke('systemctl', ['--user', 'is-active', name], {
          encoding: 'utf8', timeout: 3000, maxBuffer: 4096, env: managerEnv()
        });
        if (probe.error || !['inactive', 'failed', 'unknown'].includes(String(probe.stdout).trim())) return true;
      } catch { return true; }
    }
    pending = null;
    return false;
  }
  function queue(kind, argv) {
    if (process.platform !== 'linux') reject('queue');
    const unit = 'qq-agent-' + kind + '-' + crypto.randomBytes(10).toString('hex');
    // Pass file references as ordinary CLI arguments. Do not propagate secrets
    // in argv or inherit a stale environment value from the user manager.
    const args = [
      '--user', '--unit', unit, '--collect', '--on-active=3',
      '--property=UnsetEnvironment=QQ_AGENT_BACKUP_KEY QQ_AGENT_BACKUP_KEY_FILE',
      '--working-directory=' + ROOT,
      process.execPath, path.join(ROOT, 'src', 'ops.js'), kind, '--queued-confirm-v1', '--queued', '--json',
      '--data', dataDir, '--service', serviceName(), ...argv
    ];
    // A delayed job may outlive a rollback. Older CLIs require the manual
    // flag, so never send it, even as a malformed deployment argument.
    if (args.includes('--confirm') || args.some(arg => /[$%\x00-\x1f]/.test(arg))) reject('queue');
    const result = invoke('systemd-run', args, {
      cwd: ROOT, env: managerEnv(), encoding: 'utf8', timeout: 10000, stdio: 'ignore'
    });
    if (result.error || result.status !== 0) {
      if (result.error?.code === 'ETIMEDOUT') pending = { unit, until: Date.now() + 10000 };
      reject('queue');
    }
    pending = { unit, until: Date.now() + 5000 };
    return unit;
  }
  return { busy, queue };
}

export function registerBackupRoutes(router, deps = {}) {
  const { json, readBody, auditWrite } = deps;
  if (!router || !json || !readBody || !auditWrite) {
    throw new Error('registerBackupRoutes 需要 router/json/readBody/auditWrite');
  }
  const manager = scheduler(deps.invoke || spawnSync);
  const salt = crypto.randomBytes(32);
  let verifying = false;
  function source(name, expected) {
    if (!legalName(name)) reject('name');
    const dir = backupDir();
    if (!statFile(dir)?.isDirectory()) reject('missing');
    const file = path.join(dir, name);
    const stat = statFile(file);
    if (!stat?.isFile() || stat.nlink !== 1n) reject('missing');
    const stamp = identity(stat);
    const token = crypto.createHmac('sha256', salt).update(JSON.stringify([file, stamp])).digest('hex');
    if (expected !== undefined && token !== expected) reject('changed');
    return { file, stamp, row: { name, bytes: Number(stat.size), mtime: Number(stat.mtimeMs), sourceToken: token } };
  }
  const respond = (res, result) => {
    const status = { busy: 409, changed: 409, missing: 404, confirm: 400, name: 400,
      keyFile: 409, timeout: 504, cancelled: 408 }[result.code] || 500;
    return json(res, result.ok ? 200 : status, result);
  };

  router.add('GET', '/api/backup/status', async (req, res) => {
    const dir = backupDir();
    const files = [];
    try {
      if (statFile(dir)?.isDirectory()) {
        for (const name of fs.readdirSync(dir).filter(legalName)) {
          try { files.push(source(name).row); } catch { /* A stale or linked entry is not a candidate. */ }
        }
      }
    } catch { /* Backup directory not initialized. */ }
    files.sort((a, b) => b.mtime - a.mtime);
    files.splice(20);
    const envKey = Boolean(process.env.QQ_AGENT_BACKUP_KEY?.trim());
    return json(res, 200, {
      ok: true, verification: 'full-v1', dir, files,
      keyExists: envKey || fs.existsSync(backupKeyFile()), keyFileRequired: envKey,
      restoreCli: files.length
        ? 'node src/ops.js restore --from ' + shellQuote(path.join(dir, files[0].name))
          + ' --data ' + shellQuote(dataDir) + ' --service ' + shellQuote(serviceName()) + ' --confirm'
        : ''
    });
  });
  async function enqueue(kind, req, res) {
    if (verifying || manager.busy()) return respond(res, backupFailure('busy'));
    const body = await readBody(req).catch(() => null);
    if (body?.confirm !== true) return respond(res, backupFailure('confirm'));
    if (verifying || manager.busy()) return respond(res, backupFailure('busy'));
    let unit;
    try {
      if (kind === 'backup') {
        unit = manager.queue(kind, ['--backup-dir', backupDir(), ...queueKeyArgs(true)]);
      } else {
        const { file, stamp } = source(body.file, body.sourceToken);
        unit = manager.queue(kind, ['--from', file, '--source-identity', stamp,
          ...(file.endsWith('.enc') ? queueKeyArgs(false) : [])]);
      }
    } catch (error) { return respond(res, failure(error, 'queue')); }
    auditWrite(kind === 'backup' ? 'backup.run' : 'backup.restore', 'queued', { req, unit });
    return json(res, 202, {
      ok: true, status: 'queued', unit,
      note: kind === 'backup' ? '备份已排队，完成后请刷新确认。' : '恢复已排队，执行时将重新校验。请在任务结束后确认结果。'
    });
  }
  router.add('POST', '/api/backup/run', async (req, res) => enqueue('backup', req, res));
  router.add('POST', '/api/backup/verify', async (req, res) => {
    const body = await readBody(req).catch(() => null);
    if (verifying || manager.busy()) return respond(res, backupFailure('busy'));
    const controller = new AbortController();
    const cancel = () => controller.abort();
    verifying = true;
    try {
      req.once?.('aborted', cancel);
      res.once?.('close', cancel);
      if (req.aborted || res.destroyed) return;
      const { file, stamp } = source(body?.file, body?.sourceToken);
      const result = await checkBackupSource(['--from', file, '--source-identity', stamp,
        '--key-file', path.resolve(backupKeyFile())], { ...deps.verifier, signal: controller.signal });
      if (res.destroyed || controller.signal.aborted) return;
      if (result.ok) {
        source(body.file, body.sourceToken);
        if (identity(statFile(file)) !== stamp) reject('changed');
        return respond(res, { ...result, verification: 'full-v1',
          output: '校验通过，已核验 ' + result.entries + ' 个条目和 ' + result.count + ' 个数据库。' });
      }
      return respond(res, result);
    } catch (error) {
      if (!res.destroyed) return respond(res, failure(error, 'restore'));
    } finally {
      req.off?.('aborted', cancel);
      res.off?.('close', cancel);
      verifying = false;
    }
  });
  router.add('POST', '/api/backup/restore', async (req, res) => enqueue('restore', req, res));
}
