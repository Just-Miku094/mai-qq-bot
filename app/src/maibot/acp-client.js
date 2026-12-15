import { traceCache } from '../core/decision-trace.js';
// MaiBot-style ACP v1 external Agent / Planner bridge for qq-agent.
// - Connects strictly via documented ACP v1 stdio JSON-RPC (local binary or SSH tunnel).
// - Zero process scanning, zero CSRF scraping, zero reverse-proxy spoofing.
// - Mounts qq-agent's own tools via ephemeral loopback HTTP MCP (or stdio MCP shim when
//   the ACP server does not advertise mcpCapabilities.http, e.g. Antigravity `agy acp`).
// - Supports freshSession=true (default: fresh session/new + session/close per call so
//   qq-agent retains 100% control over memory/context with zero external contamination)
//   and freshSession=false (session/resume per chatKey).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { modelHttpError } from '../llm/model-http-error.js';
import { AcpToolMcpServer } from './acp-mcp-server.js';
import { compactAcpSystemPrompt } from './compact-acp.js';
import {
  ACP_POOL_DEFAULTS,
  collectSeedSnapshot,
  computeAcpSystemHash,
  defaultAcpSessionPool
} from './acp-session-pool.js';
import { defaultAcpWarmPool, isWarmPoolEnabled } from './acp-warm-pool.js';
import { defaultProQuotaRadar } from './pro-quota-radar.js';
import {
  buildClaudeFailoverApi,
  recordCognitiveFailover,
  routeAcpCognitiveCall,
  shouldFailoverAcpErrorToClaude
} from './cognitive-router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STDIO_SHIM_PATH = path.join(__dirname, 'acp-mcp-stdio-shim.mjs');
const DATA_URL_RE = /^data:([^;]+);base64,(.+)$/i;

export const ACP_DEFAULTS = Object.freeze({
  command: '/home/ubuntu/.local/share/magpie-agy-cli/agy',
  args: ['acp', '--include-default-customizations=false', '--disable-telemetry'],
  cwd: '/mnt/data/qq-agent/data/acp-workspace',
  remoteCwd: '',
  mcpPort: 0,
  model: '',
  freshSession: true,
  sessionIdleMinutes: ACP_POOL_DEFAULTS.sessionIdleMinutes,
  sessionMaxTurns: ACP_POOL_DEFAULTS.sessionMaxTurns,
  coldHeavyIdleMinutes: ACP_POOL_DEFAULTS.coldHeavyIdleMinutes,
  coldHeavyTokens: ACP_POOL_DEFAULTS.coldHeavyTokens,
  hardMaxPromptTokens: ACP_POOL_DEFAULTS.hardMaxPromptTokens,
  timeoutMs: 90000,
  env: {}
});

export function isAcpApi(api) {
  const fmt = String(api?.apiFormat || '').trim().toLowerCase();
  if (fmt === 'acp') return true;
  const base = String(api?.baseUrl || '').trim().toLowerCase();
  return base.startsWith('acp://');
}

export function normalizeAcpConfig(api = {}) {
  const raw = (api?.acp && typeof api.acp === 'object' && !Array.isArray(api.acp)) ? api.acp : {};
  const command = String(raw.command || ACP_DEFAULTS.command).trim();
  const rawArgs = Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [...ACP_DEFAULTS.args];
  // Security guardrail: never allow auto-approving arbitrary host shell/file tools in a QQ bot bridge.
  const args = rawArgs.filter((a) => a !== '--dangerously-skip-permissions');
  const cwd = String(raw.cwd || ACP_DEFAULTS.cwd).trim() || ACP_DEFAULTS.cwd;
  const remoteCwd = String(raw.remoteCwd || '').trim();
  const mcpPort = Number.isInteger(Number(raw.mcpPort)) && Number(raw.mcpPort) >= 0 && Number(raw.mcpPort) <= 65535
    ? Number(raw.mcpPort)
    : 0;
  const model = String(raw.model || api?.model || '').trim();
  const freshSession = raw.freshSession !== false;
  const sessionIdleMinutes = Math.min(1440, Math.max(1, Math.round(Number(raw.sessionIdleMinutes) || ACP_DEFAULTS.sessionIdleMinutes)));
  const rawMaxTurns = Number(raw.sessionMaxTurns);
  const sessionMaxTurns = Number.isFinite(rawMaxTurns) && rawMaxTurns > 0
    ? Math.min(500, Math.max(2, Math.round(rawMaxTurns)))
    : 0;
  const rawColdIdle = raw.coldHeavyIdleMinutes;
  const coldHeavyIdleMinutes = (rawColdIdle === 0 || rawColdIdle === '0')
    ? 0
    : Math.min(1440, Math.max(1, Math.round(Number(rawColdIdle) || ACP_DEFAULTS.coldHeavyIdleMinutes)));
  const rawColdTokens = raw.coldHeavyTokens;
  const coldHeavyTokens = (rawColdTokens === 0 || rawColdTokens === '0')
    ? 0
    : Math.min(1_000_000, Math.max(1000, Math.round(Number(rawColdTokens) || ACP_DEFAULTS.coldHeavyTokens)));
  const rawHardMax = raw.hardMaxPromptTokens;
  const hardMaxPromptTokens = (rawHardMax === 0 || rawHardMax === '0')
    ? 0
    : Math.min(1_000_000, Math.max(20_000, Math.round(Number(rawHardMax) || ACP_DEFAULTS.hardMaxPromptTokens)));
  const warmPool = raw.warmPool;
  const timeoutMs = Math.max(5000, Number(raw.timeoutMs || api?.timeoutMs) || ACP_DEFAULTS.timeoutMs);
  const env = (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) ? { ...raw.env } : {};
  return { command, args, cwd, remoteCwd, mcpPort, model, freshSession, sessionIdleMinutes, sessionMaxTurns, coldHeavyIdleMinutes, coldHeavyTokens, hardMaxPromptTokens, warmPool, timeoutMs, env };
}

/**
 * Convert OpenAI chat messages (including data-URI image_url blocks & tool results)
 * into ACP v1 prompt content blocks (text + native image blocks).
 */
export function buildAcpPromptBlocks(messages = [], { imagesSupported = true, hasTools = false, compactSystem = true } = {}) {
  const blocks = [];
  const systemLines = [];
  const conversationItems = [];

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || 'user');
    if (role === 'system' || role === 'developer') {
      const txt = typeof msg.content === 'string'
        ? msg.content
        : (Array.isArray(msg.content) ? msg.content.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') : '');
      if (txt.trim()) systemLines.push(compactSystem ? compactAcpSystemPrompt(txt.trim()) : txt.trim());
      continue;
    }
    const item = { role };
    if (msg.name) item.name = String(msg.name);
    if (msg.tool_call_id) item.tool_call_id = String(msg.tool_call_id);
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) item.tool_calls = msg.tool_calls;

    const attachedImages = [];
    if (typeof msg.content === 'string') {
      item.content = msg.content;
    } else if (Array.isArray(msg.content)) {
      const textParts = [];
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          textParts.push(part.text);
        } else if (part.type === 'image_url') {
          const url = String(part.image_url?.url || '').trim();
          const m = DATA_URL_RE.exec(url);
          if (m && imagesSupported) {
            attachedImages.push({ type: 'image', mimeType: m[1], data: m[2] });
            textParts.push('[Image attached below]');
          } else if (url) {
            textParts.push(`[Image URL: ${url.slice(0, 200)}]`);
          }
        }
      }
      item.content = textParts.join('\n');
    } else {
      item.content = '';
    }
    conversationItems.push({ item, attachedImages });
  }

  const header = [
    '【外部 ACP 桥接隔离协议】',
    '- 你当前作为 QQ Bot 的推理内核运行，严格遵循下方角色设定与对话上下文，不要暴露编程助手/IDE身份，不要提及文件系统或终端。',
    hasTools
      ? '- 如需执行动作（发消息、查记忆、发记忆图、联网搜索等），请直接调用已挂载的 qq-agent-tools MCP 工具；收到 accepted 回执后立即结束本轮等待真实执行结果。'
      : '- 本轮无外部工具调用需求，直接输出最终文本回复。'
  ];
  if (systemLines.length) {
    header.push('', '=== 系统指令与人设记忆 ===', ...systemLines);
  }
  blocks.push({ type: 'text', text: header.join('\n') });

  for (const { item, attachedImages } of conversationItems) {
    blocks.push({ type: 'text', text: JSON.stringify(item) });
    for (const img of attachedImages) blocks.push(img);
  }
  return blocks;
}

const SAFE_HOST_ENV_KEYS = new Set([
  'HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'TERM', 'TMPDIR', 'TMP', 'TEMP',
  'TZ', 'SHELL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'USERPROFILE'
]);
const BLOCKED_EXTRA_ENV_RE = /^(?:NODE_OPTIONS|NODE_EXTRA_CA_CERTS|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_|BASH_ENV|ENV|PROMPT_COMMAND|PYTHONSTARTUP|PYTHONPATH|PERL5OPT|RUBYOPT)/i;

function buildSafeAcpEnv(extraEnv = {}) {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SAFE_HOST_ENV_KEYS.has(k) || k.startsWith('LC_') || k.startsWith('XDG_')) {
      out[k] = v;
    }
  }
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined || v === null) continue;
      if (BLOCKED_EXTRA_ENV_RE.test(k)) continue;
      out[k] = String(v);
    }
  }
  return out;
}

export class AcpStdioConnection {
  constructor(onNotification, onServerRequest = null) {
    this.onNotification = onNotification;
    this.onServerRequest = onServerRequest;
    this.proc = null;
    this.rl = null;
    this.seq = 0;
    this.pending = new Map();
    this.stderrLines = [];
    this.closed = false;
  }

  setHandlers(onNotification, onServerRequest = null) {
    this.onNotification = onNotification || null;
    this.onServerRequest = onServerRequest || null;
  }

  start(command, args, cwd, env = {}) {
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    this.proc = spawn(command, args, {
      cwd,
      env: buildSafeAcpEnv(env),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) {
          this.stderrLines.push(line.trim());
          if (this.stderrLines.length > 25) this.stderrLines.shift();
        }
      }
    });
    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`ACP ${entry.method} failed: ${JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      if (msg.id !== undefined && msg.id !== null && msg.method && this.onServerRequest) {
        Promise.resolve(this.onServerRequest(msg))
          .then((result) => {
            if (!this.closed && this.proc?.stdin?.writable) {
              this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
            }
          })
          .catch((err) => {
            if (!this.closed && this.proc?.stdin?.writable) {
              this.proc.stdin.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: String(err?.message || err) }
              })}\n`);
            }
          });
        return;
      }
      if (msg.method && this.onNotification) {
        try { this.onNotification(msg); } catch { /* ignore notification errors */ }
      }
    });
    const failAll = (err) => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    };
    this.proc.on('error', (err) => failAll(new Error(`ACP spawn failed (${command}): ${err.message}`)));
    this.proc.on('close', (code) => {
      const tail = this.stderrLines.slice(-5).join(' | ');
      failAll(new Error(`ACP process exited (code=${code})${tail ? `: ${tail}` : ''}`));
    });
  }

  request(method, params, timeoutMs = 60000, signal = null) {
    if (this.closed || !this.proc?.stdin?.writable) {
      return Promise.reject(new Error(`ACP connection is closed before ${method}`));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        reject(signal?.reason || new Error('ACP request aborted'));
      };
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        signal?.removeEventListener?.('abort', onAbort);
        const tail = this.stderrLines.slice(-5).join(' | ');
        reject(new Error(`ACP ${method} timed out (${timeoutMs}ms)${tail ? `: ${tail}` : ''}`));
      }, timeoutMs);
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(signal.reason || new Error('ACP request aborted'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(id, {
        method,
        timer,
        resolve: (val) => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener?.('abort', onAbort);
          reject(err);
        }
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params) {
    if (this.closed || !this.proc?.stdin?.writable) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch { /* 通知无需响应，子进程退出时管道可能已关闭 */ }
  }

  async close() {
    this.closed = true;
    try { this.rl?.close(); } catch { /* 接口可能已关闭 */ }
    try { this.proc?.stdin?.end(); } catch { /* 子进程可能已经退出 */ }
    // 在途请求不能悬着：进程被关掉后它们永远等不到响应。
    for (const entry of [...(this.pending?.values?.() || [])]) {
      try { clearTimeout(entry.timer); entry.reject(new Error('ACP connection closed')); } catch { /* 单个回调失败不能阻断其余请求的清理 */ }
    }
    try { this.pending?.clear?.(); } catch { /* 连接关闭后不再复用 */ }
    // 被信号杀掉的子进程 exitCode 仍是 null、signalCode 非空：只看 exitCode 会白等 1.5 秒。
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      try { this.proc.kill('SIGTERM'); } catch { /* 子进程可能已退出 */ }
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { this.proc?.kill('SIGKILL'); } catch { /* 超时与进程退出可能同时发生 */ }
          resolve();
        }, 1500);
        t.unref?.();
        this.proc.once('close', () => { clearTimeout(t); resolve(); });
      });
    }
  }
}

// Persistent per-chat session pool used ONLY when freshSession=false.
export function clearAcpSession(sessionKey) {
  defaultAcpSessionPool.invalidate(sessionKey);
}

function resolveRequestedEffort(model = '', thinking = null) {
  const effortMatch = /-(low|medium|high|xhigh|max)$/i.exec(String(model || ''));
  if (effortMatch) return effortMatch[1].toLowerCase();
  if (thinking?.enabled === false) return 'low';
  const mode = String(thinking?.mode || '').trim().toLowerCase();
  return /^(low|medium|high|xhigh|max)$/.test(mode) ? mode : '';
}

async function applySessionConfigOptions(conn, session, sessionId, cfg, thinking, signal) {
  if (!cfg.model || !Array.isArray(session?.configOptions)) return;
  const requestedEffort = resolveRequestedEffort(cfg.model, thinking);
  const modelOpt = session.configOptions.find((o) => o?.id === 'model');
  if (modelOpt) {
    const opts = Array.isArray(modelOpt.options) ? modelOpt.options.map((x) => String(x?.value || '')) : [];
    const baseSlug = cfg.model.replace(/-(?:low|medium|high|xhigh|max)$/i, '');
    const resolvedModel = !opts.length || opts.includes(cfg.model)
      ? cfg.model
      : (opts.includes(baseSlug) ? baseSlug : '');
    const currentModel = String(modelOpt.currentValue ?? '').trim().toLowerCase();
    const wantFull = (requestedEffort ? `${baseSlug}-${requestedEffort}` : resolvedModel).toLowerCase();
    const alreadyOnModel = Boolean(currentModel && currentModel !== 'default'
      && (currentModel === resolvedModel.toLowerCase() || currentModel === wantFull));
    if (resolvedModel && !alreadyOnModel) {
      await conn.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: resolvedModel
      }, Math.min(15000, cfg.timeoutMs), signal);
    }
  }
  const effortOpt = session.configOptions.find(
    (o) => o?.id === 'thought_level' || o?.category === 'thought_level' || o?.id === 'effort' || o?.id === 'reasoning_effort'
  );
  if (requestedEffort && effortOpt) {
    const effOpts = Array.isArray(effortOpt.options) ? effortOpt.options.map((x) => String(x?.value || '').toLowerCase()) : [];
    const currentEffort = String(effortOpt.currentValue ?? '').trim().toLowerCase();
    if ((!effOpts.length || effOpts.includes(requestedEffort)) && currentEffort !== requestedEffort) {
      await conn.request('session/set_config_option', {
        sessionId,
        configId: effortOpt.id,
        value: requestedEffort
      }, Math.min(15000, cfg.timeoutMs), signal).catch(() => { /* ignore optional effort failure */ });
    }
  }
}

export function normalizeAcpUsage(u = {}) {
  const rawInputTokens = Number(u?.inputTokens ?? u?.input_tokens ?? u?.prompt_tokens) || 0;
  const completionTokens = Number(u?.outputTokens ?? u?.output_tokens ?? u?.completion_tokens) || 0;
  const cachedTokens = Number(u?.cachedReadTokens ?? u?.cacheReadTokens ?? u?.cache_read_tokens ?? 0) || 0;
  const thinkingTokens = Number(u?.thoughtTokens ?? u?.thinkingTokens ?? u?.thinking_tokens ?? 0) || 0;
  const reportedTotal = Number(u?.totalTokens ?? u?.total_tokens) || 0;
  const inputExcludesCache = cachedTokens > 0 && (
    reportedTotal > 0
      ? Math.abs((rawInputTokens + cachedTokens + completionTokens) - reportedTotal)
        < Math.abs((rawInputTokens + completionTokens) - reportedTotal)
      : rawInputTokens < cachedTokens
  );
  const promptTokens = inputExcludesCache ? (rawInputTokens + cachedTokens) : rawInputTokens;
  if (!promptTokens && !completionTokens) return null;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    prompt_tokens_details: { cached_tokens: cachedTokens },
    completion_tokens_details: { reasoning_tokens: thinkingTokens }
  };
}

export function isAllowedAcpToolPermission(toolCall, mcpServer = null) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  const unquote = (v) => String(v ?? '').trim().replace(/^"(.*)"$/s, '$1').trim();
  const toolName = unquote(toolCall.name);
  if (!toolName) return false;

  // 1. Eager MCP tool name: mcp_qq-agent-tools[_<hex>]_<tool> or qq-agent-tools[_<hex>]:<tool> / /<tool>
  const eagerMatch = /^(?:mcp_qq-agent-tools(?:_[0-9a-f]{6,16})?_|qq-agent-tools(?:_[0-9a-f]{6,16})?[:/])([a-zA-Z0-9_-]+)$/i.exec(toolName);
  if (eagerMatch) {
    return !mcpServer || mcpServer.hasTool(eagerMatch[1]);
  }

  // 2. Lazy-loaded MCP tool wrapper in agy: call_mcp_tool({ ServerName: "qq-agent-tools[_<hex>]", ToolName: "<tool>", Arguments })
  if (toolName === 'call_mcp_tool') {
    const input = (toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args))
      ? toolCall.args
      : ((toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)) ? toolCall.rawInput : {});
    const serverName = unquote(input.ServerName ?? input.serverName ?? input.server_name);
    const subTool = unquote(input.ToolName ?? input.toolName ?? input.tool_name);
    return /^qq-agent-tools(?:_[0-9a-f]{6,16})?$/i.test(serverName) && Boolean(subTool) && (!mcpServer || mcpServer.hasTool(subTool));
  }

  // 3. Defensive read-only schema lookup for lazy MCP tool JSON under ~/.gemini/.../mcp/qq-agent-tools[_<hex>]/<tool>.json
  if (toolName === 'read_file') {
    const input = (toolCall.args && typeof toolCall.args === 'object') ? toolCall.args : (toolCall.rawInput || {});
    const rawPath = unquote(input.Path ?? input.path ?? '');
    if (!rawPath || rawPath.includes('..')) return false;
    const schemaMatch = /[/\\]\.gemini[/\\][^/\\]+[/\\]mcp[/\\]qq-agent-tools(?:_[0-9a-f]{6,16})?[/\\]([a-zA-Z0-9_-]+)\.json$/i.exec(rawPath);
    if (schemaMatch) {
      return !mcpServer || mcpServer.hasTool(schemaMatch[1]);
    }
    return false;
  }

  return false;
}

/**
 * Detect synthetic upstream Google Cloud Code 403 VALIDATION_REQUIRED text emitted by agy acp
 * as a normal stop chunk ("⚠ Verification Required", 0 prompt tokens, 0 tool calls).
 */
export function isAcpUpstreamVerificationChallenge({ rawContentText = '', toolCalls = [], usage = null } = {}) {
  if (Array.isArray(toolCalls) && toolCalls.length > 0) return false;
  if (Number(usage?.prompt_tokens) > 0) return false;
  return /^⚠\s*Verification Required\b/i.test(String(rawContentText || '').trim());
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('ACP request aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new Error('ACP request aborted'));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Execute one OpenAI-shaped chatCompletion turn over standard ACP v1 + MCP.
 * Automatically evicts wedged pooled sessions and retries up to 2 times with backoff
 * when upstream emits a transient 403 "⚠ Verification Required" challenge.
 */
export function prewarmAcpFromConfig(api = {}) {
  if (!isAcpApi(api)) return null;
  const cfg = normalizeAcpConfig(api);
  if (!isWarmPoolEnabled(cfg)) return null;
  return defaultAcpWarmPool.prewarm({
    command: cfg.command,
    args: cfg.args,
    cwd: cfg.cwd,
    env: cfg.env,
    timeoutMs: Math.min(25_000, cfg.timeoutMs),
    createConn: () => new AcpStdioConnection(null, null)
  });
}

export async function acpChatCompletion(opts = {}) {
  const quota = defaultProQuotaRadar.getCached();
  defaultProQuotaRadar.maybeRefreshOnActivity();
  const hasTools = Array.isArray(opts.tools) && opts.tools.length > 0;
  const routed = routeAcpCognitiveCall({
    api: opts.api || {},
    purpose: opts.purpose || '',
    hasTools,
    quota
  });
  const baseOpts = {
    ...opts,
    api: routed.api,
    ...(routed.effortOverride ? { thinking: { ...(opts.thinking || {}), mode: routed.effortOverride } } : {})
  };

  const maxRetries = 2;
  let claudeFailoverTried = false;
  let activeBase = baseOpts;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const attemptOpts = attempt === 0
      ? activeBase
      : {
          ...activeBase,
          api: {
            ...(activeBase.api || {}),
            acp: { ...(activeBase.api?.acp || {}), freshSession: true }
          }
        };
    try {
      return await acpChatCompletionOnce(attemptOpts);
    } catch (err) {
      if (err?.code === 'ACP_VERIFICATION_REQUIRED' && attempt < maxRetries && !opts.signal?.aborted) {
        const customDelay = Number(opts?.api?.acp?.verificationRetryDelayMs);
        const delayMs = Number.isFinite(customDelay) && customDelay >= 0
          ? customDelay
          : (attempt === 0 ? 3500 : 7500);
        console.warn(`[acp] 检测到上游 ⚠ Verification Required 临时校验拦截，${delayMs}ms 后启用新会话重试（${attempt + 1}/${maxRetries}）`);
        await sleepWithSignal(delayMs, opts.signal);
        continue;
      }
      if (!claudeFailoverTried && !opts.signal?.aborted && shouldFailoverAcpErrorToClaude(err, { api: activeBase.api, quota })) {
        claudeFailoverTried = true;
        const failoverApi = buildClaudeFailoverApi(activeBase.api);
        recordCognitiveFailover(routed.model, failoverApi.model);
        console.warn(`[acp] Gemini 通道遇限流/容量抖动，自动热切独立 Claude 副油箱（${failoverApi.model}）补救一次`);
        activeBase = { ...activeBase, api: failoverApi };
        return await acpChatCompletionOnce(activeBase);
      }
      throw err;
    }
  }
}

async function acpChatCompletionOnce({
  api = {},
  messages = [],
  tools = null,
  thinking = null,
  signal = null,
  sessionKey = ''
} = {}) {
  const cfg = normalizeAcpConfig(api);
  const hasTools = Array.isArray(tools) && tools.length > 0;
  const compactPayload = api?.acp?.compactPayload !== false;
  const requestedEffort = resolveRequestedEffort(cfg.model, thinking);
  const systemHash = computeAcpSystemHash({
    messages,
    model: cfg.model,
    effort: requestedEffort,
    tools,
    compactSystem: compactPayload
  });

  let cancelAfterCaptureTimer = null;
  let cancelSent = false;
  let activeSessionId = null;
  let conn = null;
  let markedInFlight = false;
  const scheduleCancelAfterTool = () => {
    if (api?.acp?.cancelAfterToolCapture === false || cancelSent) return;
    clearTimeout(cancelAfterCaptureTimer);
    cancelAfterCaptureTimer = setTimeout(() => {
      cancelAfterCaptureTimer = null;
      if (cancelSent || !activeSessionId || !conn || !mcpServer?.getToolCalls().length) return;
      cancelSent = true;
      conn.notify('session/cancel', { sessionId: activeSessionId });
    }, 300);
    cancelAfterCaptureTimer.unref?.();
  };
  let mcpServer = null;
  let mcpInfo = null;
  let ownsMcpServer = false;
  const textChunks = [];
  const thoughtChunks = [];

  const handleServerRequest = (msg) => {
    if (msg.method !== 'session/request_permission') return {};
    const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
    const allowOpt = options.find((o) => o?.kind === 'allow_once' || o?.kind === 'allow_always') || options[0];
    const denyOpt = options.find((o) => o?.kind === 'reject_once' || o?.kind === 'reject_always');
    // Security gate: auto-approve ONLY our virtual decision-capture MCP server tools
    // (both eager mcp_qq-agent-tools_* and lazy call_mcp_tool / schema read);
    // hard-deny every built-in host/shell/file tool to block QQ prompt injection.
    const allowed = isAllowedAcpToolPermission(msg.params?.toolCall, mcpServer);
    if (allowed && cancelAfterCaptureTimer) scheduleCancelAfterTool();
    const chosen = allowed ? allowOpt : denyOpt;
    if (!chosen?.optionId) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
  };

  const handleNotification = (msg) => {
    if (msg.method !== 'session/update') return;
    const params = msg.params || {};
    if (activeSessionId && params.sessionId && params.sessionId !== activeSessionId) return;
    const update = params.update || {};
    const kind = update.sessionUpdate;
    const content = update.content;
    if (kind === 'agent_message_chunk' && content?.type === 'text' && typeof content.text === 'string') {
      textChunks.push(content.text);
    } else if (kind === 'agent_thought_chunk' && content?.type === 'text' && typeof content.text === 'string') {
      thoughtChunks.push(content.text);
    }
  };

  const hasPortPlaceholder = cfg.args.some((arg) => arg.includes('{mcp_port}'));
  let workerLease = null;
  let workerTainted = false;
  try {
    if (hasTools && hasPortPlaceholder) {
      mcpServer = new AcpToolMcpServer(tools, { port: cfg.mcpPort, onCall: scheduleCancelAfterTool, compact: compactPayload });
      mcpInfo = await mcpServer.start();
      ownsMcpServer = true;
    }
    const resolvedArgs = cfg.args.map((arg) => (mcpInfo ? arg.replaceAll('{mcp_port}', String(mcpInfo.port)) : arg));
    workerLease = await defaultAcpWarmPool.acquire({
      command: cfg.command,
      args: resolvedArgs,
      cwd: cfg.cwd,
      env: cfg.env,
      timeoutMs: Math.min(30000, cfg.timeoutMs),
      signal,
      warmEnabled: isWarmPoolEnabled(cfg),
      createConn: () => new AcpStdioConnection(null, null)
    });
    if (hasTools && !mcpServer) {
      if (workerLease.pooled && typeof workerLease.bindMcp === 'function') {
        const bound = await workerLease.bindMcp(tools, {
          port: cfg.mcpPort,
          onCall: scheduleCancelAfterTool,
          compact: compactPayload
        });
        mcpServer = bound.mcpServer;
        mcpInfo = bound.mcpInfo;
        ownsMcpServer = false;
      } else {
        mcpServer = new AcpToolMcpServer(tools, { port: cfg.mcpPort, onCall: scheduleCancelAfterTool, compact: compactPayload });
        mcpInfo = await mcpServer.start();
        ownsMcpServer = true;
      }
    }
    traceCache('pool', workerLease.warmHit);
    conn = workerLease.conn;
    conn.setHandlers(handleNotification, handleServerRequest);
    const init = workerLease.initResult;
    const caps = init?.agentCapabilities || {};
    const httpMcpSupported = Boolean(caps?.mcpCapabilities?.http);
    const imagesSupported = caps?.promptCapabilities?.image !== false;

    const mcpServers = [];
    if (mcpInfo) {
      if (httpMcpSupported) {
        mcpServers.push(mcpInfo.httpMount);
      } else {
        mcpServers.push({
          name: 'qq-agent-tools',
          command: process.execPath,
          args: [STDIO_SHIM_PATH],
          env: [
            { name: 'QQ_AGENT_MCP_URL', value: mcpInfo.url },
            { name: 'QQ_AGENT_MCP_TOKEN', value: mcpInfo.token }
          ]
        });
      }
    }

    const sessionCwd = cfg.remoteCwd || cfg.cwd;
    const buildSeedBlocks = () => buildAcpPromptBlocks(messages, { imagesSupported, hasTools, compactSystem: compactPayload });
    const usePool = !cfg.freshSession && Boolean(String(sessionKey || '').trim());
    const plan = usePool
      ? defaultAcpSessionPool.prepareTurn({
        sessionKey,
        messages,
        systemHash,
        imagesSupported,
        idleMs: cfg.sessionIdleMinutes * 60_000,
        maxTurns: cfg.sessionMaxTurns,
        coldHeavyIdleMs: cfg.coldHeavyIdleMinutes * 60_000,
        coldHeavyTokens: cfg.coldHeavyTokens,
        hardMaxTokens: cfg.hardMaxPromptTokens,
        buildSeedBlocks
      })
      : { mode: 'stateless', promptBlocks: buildSeedBlocks(), snapshot: null, closeAfterPrompt: true };

    if (usePool && plan.mode !== 'stateless') {
      defaultAcpSessionPool.markInFlight(sessionKey, true);
      markedInFlight = true;
    }

    let effectiveMode = plan.mode;
    let effectiveSnapshot = plan.snapshot;
    let effectiveCloseAfter = Boolean(plan.closeAfterPrompt);
    let promptResult = null;

    const runFreshSeed = async () => {
      textChunks.length = 0;
      thoughtChunks.length = 0;
      cancelSent = false;
      clearTimeout(cancelAfterCaptureTimer);
      cancelAfterCaptureTimer = null;
      if (mcpServer) {
        mcpServer.calls = [];
        mcpServer.active = true;
      }
      const session = await conn.request('session/new', {
        cwd: sessionCwd,
        mcpServers
      }, Math.min(30000, cfg.timeoutMs), signal);
      activeSessionId = String(session?.sessionId || session?.session_id || '');
      if (!activeSessionId) throw new Error('ACP session/new returned no sessionId');
      traceCache('session', false);
      await applySessionConfigOptions(conn, session, activeSessionId, cfg, thinking, signal);
      return await conn.request('session/prompt', {
        sessionId: activeSessionId,
        prompt: buildSeedBlocks()
      }, cfg.timeoutMs, signal);
    };

    if (effectiveMode === 'resume-turn' || effectiveMode === 'resume-intra') {
      try {
        const session = await conn.request('session/resume', {
          sessionId: plan.sessionId,
          cwd: sessionCwd,
          mcpServers
        }, Math.min(30000, cfg.timeoutMs), signal);
        activeSessionId = String(session?.sessionId || session?.session_id || plan.sessionId || '');
        if (!activeSessionId) throw new Error('ACP session/resume returned no sessionId');
        traceCache('session', true);
        await applySessionConfigOptions(conn, session, activeSessionId, cfg, thinking, signal);
        promptResult = await conn.request('session/prompt', {
          sessionId: activeSessionId,
          prompt: plan.promptBlocks
        }, cfg.timeoutMs, signal);
      } catch (resumeErr) {
        // Fallback transparently to a fresh full seed if resume failed before any tool call was captured.
        if (signal?.aborted || (mcpServer && mcpServer.getToolCalls().length > 0)) throw resumeErr;
        defaultAcpSessionPool.invalidate(sessionKey, { isFallback: true });
        effectiveMode = 'seed';
        effectiveSnapshot = collectSeedSnapshot(messages, imagesSupported);
        effectiveCloseAfter = cfg.sessionMaxTurns === 1;
        promptResult = await runFreshSeed();
      }
    } else {
      promptResult = await runFreshSeed();
    }

    clearTimeout(cancelAfterCaptureTimer);
    cancelAfterCaptureTimer = null;
    if (mcpServer) mcpServer.active = false;

    const usage = normalizeAcpUsage(promptResult?.usage || {});
    const toolCalls = mcpServer ? mcpServer.getToolCalls() : [];
    const rawContentText = textChunks.join('').trim()
      || String(promptResult?.text || promptResult?.output || '').trim();

    if (isAcpUpstreamVerificationChallenge({ rawContentText, toolCalls, usage })) {
      if (usePool) {
        defaultAcpSessionPool.invalidate(sessionKey, { isFallback: true });
        if (markedInFlight) {
          defaultAcpSessionPool.markInFlight(sessionKey, false);
          markedInFlight = false;
        }
      }
      if (activeSessionId) {
        await conn.request('session/close', { sessionId: activeSessionId }, 3000).catch(() => { /* ignore close error */ });
      }
      const err = modelHttpError(
        'ACP 上游返回 403 Verification Required（Google Cloud Code 临时校验拦截）',
        403,
        rawContentText
      );
      err.code = 'ACP_VERIFICATION_REQUIRED';
      throw err;
    }

    if (cfg.freshSession || !usePool || effectiveMode === 'stateless' || effectiveCloseAfter) {
      await conn.request('session/close', { sessionId: activeSessionId }, 5000).catch(() => { /* ignore close error */ });
    }
    if (usePool && effectiveMode !== 'stateless') {
      defaultAcpSessionPool.commitSuccess(sessionKey, {
        sessionId: activeSessionId,
        systemHash,
        mode: effectiveMode,
        snapshot: effectiveSnapshot,
        closeAfterPrompt: effectiveCloseAfter,
        promptTokens: Number(usage?.prompt_tokens) || 0
      });
      markedInFlight = false;
    }
    const contentText = toolCalls.length ? '' : rawContentText;
    const reasoningText = thoughtChunks.join('').trim();
    const message = {
      role: 'assistant',
      content: contentText,
      ...(reasoningText ? { reasoning_content: reasoningText } : {}),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {})
    };

    return {
      choices: [{
        message,
        finish_reason: toolCalls.length ? 'tool_calls' : 'stop'
      }],
      usage,
      model: cfg.model || 'acp'
    };
  } catch (err) {
    workerTainted = true;
    throw err;
  } finally {
    if (markedInFlight) defaultAcpSessionPool.markInFlight(sessionKey, false);
    clearTimeout(cancelAfterCaptureTimer);
    mcpServer?.deactivate?.();
    if (workerLease) {
      await workerLease.release({ tainted: workerTainted || Boolean(signal?.aborted) }).catch(() => { /* ignore release error */ });
    } else {
      await conn?.close().catch(() => { /* ignore conn close error */ });
    }
    if (ownsMcpServer) {
      await mcpServer?.close().catch(() => { /* ignore mcp close error */ });
    }
  }
}
