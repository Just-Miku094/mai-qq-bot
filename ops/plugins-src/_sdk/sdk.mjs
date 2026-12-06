// Zero-dependency QQ Agent Plugin Micro-SDK (JSON-RPC 2.0-lite over NDJSON stdio)
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MAX_LINE_BUFFER_BYTES = 2 * 1024 * 1024;
export const DEFAULT_HOST_TIMEOUT_MS = 15000;

export class PluginError extends Error {
  constructor(code, message) {
    super(String(message ?? 'Plugin error'));
    this.name = 'PluginError';
    this.code = String(code || 'E_PLUGIN');
  }
}

export function createHostClient({ send, timeoutMs = DEFAULT_HOST_TIMEOUT_MS } = {}) {
  let seq = 0;
  const pending = new Map();

  function callHost(method, params = {}, callTimeoutMs = timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const ms = Math.max(100, Number(callTimeoutMs) || DEFAULT_HOST_TIMEOUT_MS);
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new PluginError('E_HOST_TIMEOUT', `Host capability "${method}" timed out after ${ms}ms`));
      }, ms);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        send({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  function handleResponse(message) {
    const entry = pending.get(message.id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    pending.delete(message.id);
    if (message.error) {
      entry.reject(new PluginError(message.error.code || 'E_HOST', message.error.message || '能力调用失败'));
    } else {
      entry.resolve(message.result ?? null);
    }
    return true;
  }

  function clearPending(reason = 'Host connection closed') {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new PluginError('E_HOST_CLOSED', reason));
      pending.delete(id);
    }
  }

  return {
    callHost,
    handleResponse,
    clearPending,
    pendingCount: () => pending.size,
    async storageGet(key) {
      const res = await callHost('cap.storage.get', { key });
      return res?.value ?? null;
    },
    async storageSet(key, value) {
      await callHost('cap.storage.set', { key, value });
    },
    async httpGetJson(url, { headers = {}, maxChars = 400000, timeoutMs: reqTimeoutMs } = {}) {
      const res = await callHost('cap.http.request', { url, headers, maxChars }, reqTimeoutMs);
      const text = typeof res?.body === 'string' ? res.body : (res?.text ?? '');
      if (!text) throw new PluginError('E_EMPTY_HTTP', `Empty HTTP response from ${url}`);
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new PluginError('E_BAD_JSON', `Invalid JSON from ${url}: ${err?.message ?? err}`);
      }
    },
    async log(level, message) {
      await callHost('cap.log.write', { level: String(level || 'info'), message: String(message ?? '') });
    }
  };
}

export function isMainEntry(importMetaUrl) {
  try {
    const arg = process.argv[1];
    if (!arg) return false;
    const real = fs.realpathSync(arg);
    return pathToFileURL(real).href === importMetaUrl;
  } catch {
    return false;
  }
}

export function startPluginServer({
  tools = {},
  onInit,
  onProbe,
  onSchedule,
  onObserve,
  onShutdown,
  timeoutMs = DEFAULT_HOST_TIMEOUT_MS,
  stdin = process.stdin,
  stdout = process.stdout,
  exit = (code) => process.exit(code)
} = {}) {
  const send = (msg) => { stdout.write(`${JSON.stringify(msg)}\n`); };
  const host = createHostClient({ send, timeoutMs });
  const toolMap = typeof tools === 'function' ? tools(host) : tools;

  async function dispatch(message) {
    const hasId = message.id !== undefined && message.id !== null;
    const reply = (payload) => { if (hasId) send({ id: message.id, ...payload }); };

    try {
      switch (message.method) {
        case 'init': {
          const res = onInit ? await onInit(message.params ?? {}, host) : { ok: true };
          reply({ result: res ?? { ok: true } });
          return;
        }
        case 'ping':
          reply({ result: { ok: true } });
          return;
        case 'probe': {
          const res = onProbe ? await onProbe(host) : { ok: true };
          reply({ result: res ?? { ok: true } });
          return;
        }
        case 'schedule': {
          if (onSchedule) await onSchedule(message.params ?? {}, host);
          reply({ result: { ok: true } });
          return;
        }
        case 'observe':
          if (onObserve) await onObserve(message.params ?? {}, host);
          return;
        case 'callTool': {
          const name = String(message.params?.name ?? '');
          const fn = toolMap?.[name];
          if (!fn) {
            reply({ error: { code: 'E_NO_TOOL', message: `没有这个工具：${name}` } });
            return;
          }
          const result = await fn(message.params?.args ?? {}, message.params?.context ?? {});
          reply({ result: result === undefined ? null : result });
          return;
        }
        case 'shutdown':
          if (onShutdown) await onShutdown(host);
          reply({ result: {} });
          host.clearPending('Plugin shutting down');
          setTimeout(() => exit(0), 10);
          return;
        default:
          reply({ error: { code: 'E_NO_METHOD', message: `未知方法：${message.method}` } });
      }
    } catch (error) {
      reply({ error: { code: error?.code || 'E_TOOL', message: String(error?.message ?? error) } });
    }
  }

  let buffer = '';
  stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BUFFER_BYTES && !buffer.includes('\n')) {
      buffer = '';
      return;
    }
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        let msg = null;
        try { msg = JSON.parse(line); } catch { msg = null; }
        if (msg && typeof msg === 'object') {
          if (typeof msg.method === 'string') {
            dispatch(msg);
          } else if (msg.id !== undefined && ('result' in msg || 'error' in msg)) {
            host.handleResponse(msg);
          }
        }
      }
      idx = buffer.indexOf('\n');
    }
  });

  stdin.on('end', () => host.clearPending('stdin ended'));
  return host;
}
