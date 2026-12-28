import fs from 'node:fs';
import path from 'node:path';
import { attempt, invalid } from './network.mjs';
import { assertSourceSpace } from './archive.mjs';

export function checkTree(list) {
  if (!list.endsWith('\0')) invalid();
  const names = new Set();
  let total = 0;
  for (const row of list.slice(0, -1).split('\0')) {
    const match = /^100(?:644|755) blob [a-f0-9]{40} +(\d+)\t([^\0-\x1f\x7f\\:]+)$/u.exec(row);
    if (!match || Number(match[1]) > 32 * 1024 * 1024) invalid();
    const parts = match[2].split('/');
    if (parts.length > 32 || parts.some(p => !p || p === '..' || p === '.' || p.toLowerCase() === '.git')
        || names.has(match[2]) || Buffer.byteLength(match[2]) > 1024) invalid();
    names.add(match[2]);
    total += Number(match[1]);
    if (names.size > 50000 || total > 256 * 1024 * 1024) invalid();
  }
  return total;
}

export function createGit(ctx, commands) {
  const { paths, networkSettings, repository, branch } = ctx;
  const { git, networkGitArgs } = commands;
  const cache = paths.repository;
  const base = ['--git-dir', cache];
  const timeout = networkSettings.fetchTimeoutSeconds * 1000;
  async function ensureRepository() {
    fs.mkdirSync(path.dirname(cache), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(cache)) await git(['init', '--bare', cache]);
    if (fs.existsSync(cache) && (!fs.lstatSync(cache).isDirectory() || fs.realpathSync(cache) !== cache)) invalid();
    const remotes = (await git([...base, 'remote'])).stdout.split(/\r?\n/).map(s => s.trim());
    await git([...base, 'remote', remotes.includes('origin') ? 'set-url' : 'add', 'origin', repository]);
  }
  async function probeConnectivity() {
    ctx.probeStartedAt = Date.now();
    const result = await attempt(ctx, 'connectivity probe', async () => {
      const ref = 'refs/heads/' + branch;
      const probe = await git(networkGitArgs(['ls-remote', '--exit-code', '--heads', repository, ref]), {
        timeout: networkSettings.connectivityTimeoutSeconds * 1000
      });
      const match = /^([0-9a-f]{40})[ \t]+([^\s]+)$/.exec(probe.stdout.trim());
      if (!match || match[2] !== ref) invalid();
      return match[1];
    });
    return {
      status: 'ok', transport: 'git', checkedAt: Date.now(), attempts: result.attempts,
      latencyMs: Date.now() - ctx.probeStartedAt, repository, branch, revision: result.value, error: ''
    };
  }
  async function resolveGit(tag) {
    const ref = 'refs/tags/' + tag;
    await attempt(ctx, 'git fetch', () => git(networkGitArgs([
      ...base, 'fetch', '--force', '--no-tags', '--depth=1', repository, '+' + ref + ':' + ref
    ]), { timeout }));
    const rev = (await git([...base, 'rev-parse', ref + '^{commit}'])).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(rev)) invalid();
    return rev;
  }
  async function materializeGit(dir, revision, tag) {
    if (await resolveGit(tag) !== revision) invalid();
    const tree = await git([...base, 'ls-tree', '-rl', '-z', revision]);
    assertSourceSpace(dir, checkTree(tree.stdout));
    await git([...base, '--work-tree', dir, 'checkout', '--force', revision, '--', '.']);
  }
  return { ensureRepository, probeConnectivity, resolveGit, materializeGit };
}
