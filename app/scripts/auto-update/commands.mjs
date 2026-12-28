import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { gitTransportPrefix } from '../../src/update-network.js';
import { transient } from './network.mjs';

// The helper cannot execute argv until its process group is durably owned.
// EOF on fd 3 after a parent crash exits without dispatch. No shell parsing of argv.
const GATE = 'IFS= read -r permit <&3 && test "$permit" = GO || exit 125; exec 3<&-; exec "$@"';
const LIMIT = 24 * 1024 * 1024;
const keys = ['NODE_ENV', 'QQ_AGENT_DATA_DIR', 'TMPDIR', 'TMP', 'TEMP',
  'QQ_AGENT_SKIP_INDEX_WARM', 'QQ_AGENT_SKIP_NETWORK_PROBES'];
function pick(env, list) {
  return Object.fromEntries(list.filter(k => typeof env[k] === 'string').map(k => [k, env[k]]));
}
export function commandEnv(env = {}, deploy = false) {
  return {
    PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', LANG: 'C.UTF-8',
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: 'https', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
    ...pick(env, keys),
    ...(deploy ? {
      ...pick(process.env, ['HOME', 'USER', 'LOGNAME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']),
      ...pick(env, ['QQ_AGENT_SOURCE_REVISION', 'QQ_AGENT_REPOSITORY', 'QQ_AGENT_BRANCH'])
    } : {})
  };
}
function groupAlive(pid) {
  if (!pid) return false;
  try { process.kill(-pid, 0); return true; }
  catch (err) { return err.code !== 'ESRCH'; }
}
function send(child, signal) {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
export function isDeploymentBusy(stderr) {
  const text = String(stderr).trim();
  return /^Another deployment (?:is running(?: \((?:the lock was refreshed while taking over|pid [^\r\n]+, started [^\r\n]+)\))?|may be running|is taking over a stale lock(?:; retry in a moment)?)\.?$/.test(text);
}
function commandError(result, git) {
  const retryable = git && transient(result);
  const failed = /(?:^|\n)\s*not ok (\d{1,7})\b/.exec(result.stdout);
  // No child output, arguments, paths, raw TAP labels or headers reach persistent state.
  const error = new Error(failed ? 'Candidate test failed #' + failed[1] : 'Update command failed');
  return Object.assign(error, { retryable, status: result.status,
    busy: isDeploymentBusy(result.stderr)
  });
}

export function createCommands(ctx) {
  async function command(binary, args, {
    cwd = ctx.appDir, env, timeout = 20 * 60 * 1000, onOutput
  } = {}) {
    const { signal, locks } = ctx;
    signal.throwIfAborted();
    const child = spawn('/bin/sh', ['-c', GATE, 'runner', binary, ...args], {
      cwd, env: commandEnv(env, binary === '/bin/bash'), detached: true,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe']
    });
    let failure, escalation, marked = false;
    const stdout = [], stderr = [];
    let size = 0;
    const close = new Promise(resolve => {
      child.once('error', () => stop(new Error('Cannot launch update command')));
      child.once('close', status => resolve(status));
    });
    function stop(error) {
      if (failure) return;
      failure = error;
      send(child, 'SIGTERM');
      escalation = setTimeout(() => send(child, 'SIGKILL'), binary === '/bin/bash' ? 15_000 : 750);
      escalation.unref();
    }
    const timer = setTimeout(() => stop(Object.assign(new Error('Update command timeout'), {
      retryable: binary === 'git'
    })), timeout);
    const cancel = () => stop(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    for (const [stream, list] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      stream.on('error', () => stop(new Error('Child pipe failed')));
      stream.on('data', value => {
        size += value.length;
        if (size > LIMIT) return stop(new Error('Command output limit exceeded'));
        if (!failure) {
          list.push(value);
          try { onOutput?.(value); } catch { stop(new Error('Cannot record deployment evidence')); }
        }
      });
    }
    try {
      if (child.pid) {
        const gate = child.stdio[3];
        gate.on('error', () => stop(new Error('Start barrier closed')));
        try {
          locks.markChild(child.pid);
          marked = true;
          signal.throwIfAborted();
          gate.end('GO\n');
        } catch (err) { gate.destroy(); stop(err); }
      }
      const status = await close;
      if (groupAlive(child.pid)) {
        send(child, 'SIGKILL');
        for (let i = 0; i < 40 && groupAlive(child.pid); i++) await delay(25);
      }
      if (marked) locks.clearChild();
      signal.throwIfAborted();
      if (failure) throw failure;
      const result = { status, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
      if (status !== 0) throw commandError(result, binary === 'git');
      return result;
    } finally {
      clearTimeout(timer);
      clearTimeout(escalation);
      signal.removeEventListener('abort', cancel);
    }
  }
  return {
    command,
    git: (args, opts) => command('git', args, opts),
    networkGitArgs: args => [...gitTransportPrefix(ctx.networkSettings), '-c', 'http.followRedirects=false', ...args]
  };
}
