// ACP 温驻进程复用池（2026-12-10）：
//   - 活跃聊天期间保活 1 个已完成 initialize 握手的 agy acp 常驻子进程，把单轮冷启动+握手开销从 ~2,186ms 压至 ~49ms；
//   - 并发会话自动临时拉起独立子进程不互相阻塞；
//   - 达到 40 次租用或出现异常/中止/流未清空时自动销毁换新，闲置 15 分钟自动休眠回 0 MB 内存；
//   - 在 node --test 环境下默认关闭（除非显式 warmPool: true），防止空闲子进程挂住测试事件循环。
import crypto from 'node:crypto';
import { AcpToolMcpServer } from './acp-mcp-server.js';

const IS_NODE_TEST = Boolean(process.env.NODE_TEST_CONTEXT)
  || process.execArgv.some((arg) => arg.startsWith('--test'));

const DEFAULT_MAX_LEASES = 40;
const DEFAULT_IDLE_TTL_MS = 15 * 60_000;

export function isWarmPoolEnabled(acpCfg = {}) {
  if (acpCfg?.warmPool === true) return true;
  if (acpCfg?.warmPool === false) return false;
  return !IS_NODE_TEST;
}

function specKeyOf({ command, args = [], cwd = '', env = {} }) {
  const envEntries = Object.entries(env || {}).sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash('sha256')
    .update(JSON.stringify([String(command || ''), args.map(String), String(cwd || ''), envEntries]))
    .digest('hex')
    .slice(0, 20);
}

async function initializeWorker(conn, timeoutMs, signal) {
  const init = await conn.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'qq-agent-acp', version: '1.0.0' },
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false
    }
  }, Math.min(30_000, Math.max(5_000, Number(timeoutMs) || 30_000)), signal);
  if (init?.protocolVersion !== 1) {
    throw new Error(`Unsupported ACP protocolVersion: ${init?.protocolVersion}`);
  }
  return init;
}

export class AcpWarmWorkerPool {
  constructor({
    maxLeases = DEFAULT_MAX_LEASES,
    idleTtlMs = DEFAULT_IDLE_TTL_MS,
    now = () => Date.now()
  } = {}) {
    this.maxLeases = Math.max(1, Number(maxLeases) || DEFAULT_MAX_LEASES);
    this.idleTtlMs = Math.max(1_000, Number(idleTtlMs) || DEFAULT_IDLE_TTL_MS);
    this.now = now;
    this.slot = null;
    this.prewarmPromise = null;
    this.prewarmSpecKey = '';
    this.stats = {
      warmHits: 0,
      coldSpawns: 0,
      concurrentSpawns: 0,
      recycles: 0,
      idleHibernations: 0,
      prewarms: 0,
      taintedDrops: 0
    };
  }

  async #closeSlot(slot) {
    if (!slot) return;
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
    try { slot.conn.setHandlers?.(null, null); } catch { /* noop */ }
    const mcp = slot.mcpServer;
    slot.mcpServer = null;
    await Promise.allSettled([
      slot.conn.close().catch(() => {}),
      mcp?.close().catch(() => {})
    ]);
  }

  #makeSlotBindMcp(slot) {
    return async (tools = [], { port = 0, onCall = null, compact = true } = {}) => {
      if (!slot.mcpServer) {
        const srv = new AcpToolMcpServer(tools, { port, onCall, compact });
        const mcpInfo = await srv.start();
        slot.mcpServer = srv;
        return { mcpServer: srv, mcpInfo };
      }
      const mcpInfo = slot.mcpServer.rebind(tools, { onCall, compact });
      return { mcpServer: slot.mcpServer, mcpInfo };
    };
  }

  #armIdleTimer(slot) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (this.slot === slot && !slot.busy) {
        this.slot = null;
        this.stats.idleHibernations += 1;
        void this.#closeSlot(slot);
      }
    }, this.idleTtlMs);
    slot.idleTimer.unref?.();
  }

  #makeSlotRelease(slot) {
    let released = false;
    return async ({ tainted = false } = {}) => {
      if (released) return;
      released = true;
      try { slot.conn.setHandlers?.(null, null); } catch { /* noop */ }
      try { slot.mcpServer?.deactivate?.(); } catch { /* noop */ }
      const dirty = Boolean(tainted)
        || slot.conn.closed
        || (slot.conn.pending && slot.conn.pending.size > 0);
      const exhausted = slot.leaseCount >= this.maxLeases;
      if (dirty || exhausted) {
        if (this.slot === slot) this.slot = null;
        if (dirty) this.stats.taintedDrops += 1;
        else this.stats.recycles += 1;
        await this.#closeSlot(slot);
        return;
      }
      slot.busy = false;
      slot.lastUsedAt = this.now();
      this.#armIdleTimer(slot);
    };
  }

  async acquire({
    command,
    args = [],
    cwd = '',
    env = {},
    timeoutMs = 30_000,
    signal = null,
    warmEnabled = true,
    createConn
  } = {}) {
    if (typeof createConn !== 'function') {
      throw new Error('AcpWarmWorkerPool.acquire requires createConn factory');
    }
    const argList = Array.isArray(args) ? args.map(String) : [];
    const hasPerCallPortArg = argList.some((a) => a.includes('{mcp_port}'));

    if (!warmEnabled || hasPerCallPortArg) {
      const conn = createConn();
      conn.start(command, argList, cwd, env);
      try {
        const initResult = await initializeWorker(conn, timeoutMs, signal);
        return {
          conn,
          initResult,
          pooled: false,
          warmHit: false,
          release: async () => {
            try { conn.setHandlers?.(null, null); } catch { /* noop */ }
            await conn.close().catch(() => {});
          }
        };
      } catch (err) {
        await conn.close().catch(() => {});
        throw err;
      }
    }

    const specKey = specKeyOf({ command, args: argList, cwd, env });

    // 若后台正在预热同一规格的进程，短暂汇合避免重复冷启
    if (this.prewarmPromise && this.prewarmSpecKey === specKey) {
      try {
        await Promise.race([
          this.prewarmPromise,
          new Promise((resolve) => {
            const t = setTimeout(resolve, 4000);
            t.unref?.();
          })
        ]);
      } catch { /* ignore prewarm error */ }
    }

    // 1. 命中空闲温驻槽位（~49ms 直接进 session/resume）
    if (
      this.slot
      && !this.slot.busy
      && !this.slot.conn.closed
      && this.slot.specKey === specKey
      && this.slot.leaseCount < this.maxLeases
    ) {
      const slot = this.slot;
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
      slot.busy = true;
      slot.leaseCount += 1;
      slot.lastUsedAt = this.now();
      this.stats.warmHits += 1;
      return {
        conn: slot.conn,
        initResult: slot.initResult,
        pooled: true,
        warmHit: true,
        bindMcp: this.#makeSlotBindMcp(slot),
        release: this.#makeSlotRelease(slot)
      };
    }

    // 2. 主温驻槽正在处理另一个并发会话 → 拉起一次性并发子进程，绝不阻塞
    if (this.slot && this.slot.busy && !this.slot.conn.closed) {
      this.stats.concurrentSpawns += 1;
      const conn = createConn();
      conn.start(command, argList, cwd, env);
      try {
        const initResult = await initializeWorker(conn, timeoutMs, signal);
        return {
          conn,
          initResult,
          pooled: false,
          warmHit: false,
          release: async () => {
            try { conn.setHandlers?.(null, null); } catch { /* noop */ }
            await conn.close().catch(() => {});
          }
        };
      } catch (err) {
        await conn.close().catch(() => {});
        throw err;
      }
    }

    // 3. 冷槽位或规格变化 → 销毁旧槽，拉起新温驻子进程
    if (this.slot) {
      const stale = this.slot;
      this.slot = null;
      void this.#closeSlot(stale);
    }

    const conn = createConn();
    conn.start(command, argList, cwd, env);
    try {
      const initResult = await initializeWorker(conn, timeoutMs, signal);
      const slot = {
        specKey,
        conn,
        initResult,
        mcpServer: null,
        leaseCount: 1,
        busy: true,
        idleTimer: null,
        createdAt: this.now(),
        lastUsedAt: this.now()
      };
      this.slot = slot;
      this.stats.coldSpawns += 1;
      return {
        conn,
        initResult,
        pooled: true,
        warmHit: false,
        bindMcp: this.#makeSlotBindMcp(slot),
        release: this.#makeSlotRelease(slot)
      };
    } catch (err) {
      await conn.close().catch(() => {});
      throw err;
    }
  }

  prewarm({ command, args = [], cwd = '', env = {}, timeoutMs = 25_000, createConn } = {}) {
    if (this.slot || this.prewarmPromise || !command || typeof createConn !== 'function') return null;
    const argList = Array.isArray(args) ? args.map(String) : [];
    if (argList.some((a) => a.includes('{mcp_port}'))) return null;
    const specKey = specKeyOf({ command, args: argList, cwd, env });
    this.prewarmSpecKey = specKey;
    this.prewarmPromise = (async () => {
      const conn = createConn();
      conn.start(command, argList, cwd, env);
      try {
        const initResult = await initializeWorker(conn, timeoutMs, null);
        if (this.slot) {
          await conn.close().catch(() => {});
          return false;
        }
        const slot = {
          specKey,
          conn,
          initResult,
          mcpServer: null,
          leaseCount: 0,
          busy: false,
          idleTimer: null,
          createdAt: this.now(),
          lastUsedAt: this.now()
        };
        this.slot = slot;
        this.stats.prewarms += 1;
        this.#armIdleTimer(slot);
        return true;
      } catch {
        await conn.close().catch(() => {});
        return false;
      } finally {
        this.prewarmPromise = null;
        this.prewarmSpecKey = '';
      }
    })();
    return this.prewarmPromise;
  }

  getStats() {
    const active = Boolean(this.slot && !this.slot.conn.closed);
    return {
      ...this.stats,
      activeSlot: active,
      slotBusy: active ? Boolean(this.slot.busy) : false,
      slotLeases: active ? Number(this.slot.leaseCount) || 0 : 0,
      maxLeases: this.maxLeases,
      idleTtlMinutes: Math.round(this.idleTtlMs / 60_000)
    };
  }

  async close() {
    this.prewarmPromise = null;
    this.prewarmSpecKey = '';
    if (!this.slot) return;
    const s = this.slot;
    this.slot = null;
    await this.#closeSlot(s);
  }
}

export const defaultAcpWarmPool = new AcpWarmWorkerPool();

export function getWarmAcpPoolStats() {
  return defaultAcpWarmPool.getStats();
}

export async function closeWarmAcpPool() {
  await defaultAcpWarmPool.close();
}
