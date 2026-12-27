// Run SQLite checks away from the chat event loop. Only the live parent may publish a snapshot.
import { fork } from 'node:child_process';
import { readDatabaseHealth, writeDatabaseHealth } from '../core/database-health.js';

function startCheck(dataDir) {
  return fork(new URL('./database-probe.js', import.meta.url), [dataDir], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    env: { LANG: 'C.UTF-8' }
  });
}

export function createDatabaseMonitor(dataDir, {
  launch = startCheck, save = writeDatabaseHealth, read = readDatabaseHealth,
  firstMs = 20000, intervalMs = 300000, timeoutMs = 20000
} = {}) {
  let timer, current;
  let enabled = false;
  function schedule(ms) {
    timer = setTimeout(check, ms);
    timer.unref?.();
  }
  function check() {
    if (!enabled || current) return;
    try {
      // Reuse a fresh result from the CLI or a host timer.
      const { ageMs, stale } = read(dataDir);
      if (!stale && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < intervalMs) {
        schedule(Math.max(1000, intervalMs - ageMs));
        return;
      }
      const child = launch(dataDir);
      let cancelled = false, report;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        child.kill('SIGKILL');
      };
      const done = new Promise(resolve => {
        const deadline = setTimeout(cancel, timeoutMs);
        deadline.unref?.();
        child.once('message', result => { report = result; });
        child.once('error', () => { cancelled = true; });
        child.once('close', code => {
          clearTimeout(deadline);
          if (enabled && !cancelled && code === 0 && report) {
            try { save(dataDir, report); } catch { /* retain the last snapshot */ }
          }
          current = null;
          if (enabled) schedule(intervalMs);
          resolve();
        });
      });
      current = { cancel, done };
    } catch {
      if (enabled) schedule(intervalMs);
    }
  }
  return {
    startDatabaseMonitor() {
      if (enabled) return;
      enabled = true;
      if (!current) schedule(firstMs);
    },
    async stopDatabaseMonitor() {
      enabled = false;
      clearTimeout(timer);
      if (current) {
        const { cancel, done } = current;
        cancel();
        await done;
      }
    }
  };
}
