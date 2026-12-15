// Localhost-only ephemeral Streamable HTTP MCP server for ACP v1 external planners.
// Ported from MaiBot's src/agent/mcp_server.py + PlannerDecisions pattern:
// exposes qq-agent's OpenAI tool definitions over JSON-RPC MCP, captures tool calls
// as pending decisions without executing side effects, and lets orchestrator.js execute them.
import http from 'node:http';
import crypto from 'node:crypto';
import { compactMcpToolSpec } from './compact-acp.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PROTOCOL_VERSION = '2025-03-26';

export function openAiToolsToMcpSpecs(tools = [], { compact = true } = {}) {
  const specs = new Map();
  for (const item of Array.isArray(tools) ? tools : []) {
    const fn = item?.function || item;
    const name = String(fn?.name || '').trim();
    if (!name) continue;
    const spec = {
      name,
      description: String(fn?.description || ''),
      inputSchema: (fn?.parameters && typeof fn.parameters === 'object')
        ? fn.parameters
        : { type: 'object', properties: {} }
    };
    specs.set(name, compact ? compactMcpToolSpec(spec) : spec);
  }
  return specs;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('MCP request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : null);
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  res.end(body);
}

function timingSafeBearerEqual(headerValue, expectedToken) {
  const actual = Buffer.from(String(headerValue || ''), 'utf8');
  const expected = Buffer.from(`Bearer ${expectedToken}`, 'utf8');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * Ephemeral loopback MCP server that captures ACP tool invocations as OpenAI-format tool_calls.
 */
const MAX_CACHED_TOOLSETS = 16;

export function computeToolsetKey(specs) {
  const list = [...(specs instanceof Map ? specs.values() : [])];
  return crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 8);
}

export class AcpToolMcpServer {
  constructor(tools = [], { port = 0, serverName = 'qq-agent-tools', onCall = null, compact = true } = {}) {
    this.onCall = typeof onCall === 'function' ? onCall : null;
    this.specs = openAiToolsToMcpSpecs(tools, { compact });
    this.currentToolsetKey = computeToolsetKey(this.specs);
    this.toolsets = new Map([[this.currentToolsetKey, this.specs]]);
    this.requestedPort = Number.isInteger(Number(port)) && Number(port) >= 0 ? Number(port) : 0;
    this.serverName = serverName;
    this.token = crypto.randomBytes(24).toString('base64url');
    this.calls = [];
    this.active = false;
    this.server = null;
    this.port = null;
    this.url = '';
  }

  hasTool(name) {
    return this.specs.has(String(name || '').trim());
  }

  getToolCalls() {
    return [...this.calls];
  }

  getMountInfo(toolsetKey = this.currentToolsetKey) {
    const key = String(toolsetKey || '').trim();
    const scopedUrl = key ? `http://127.0.0.1:${this.port}/mcp/${key}` : this.url;
    return {
      httpMount: {
        type: 'http',
        name: this.serverName,
        url: scopedUrl,
        headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }]
      },
      port: this.port,
      url: scopedUrl,
      baseUrl: this.url,
      toolsetKey: key,
      token: this.token
    };
  }

  rebind(tools = [], { onCall = null, compact = true } = {}) {
    const specs = openAiToolsToMcpSpecs(tools, { compact });
    const key = computeToolsetKey(specs);
    this.specs = specs;
    this.currentToolsetKey = key;
    this.onCall = typeof onCall === 'function' ? onCall : null;
    this.calls = [];
    this.active = true;
    this.toolsets.delete(key);
    this.toolsets.set(key, specs);
    while (this.toolsets.size > MAX_CACHED_TOOLSETS) {
      const oldestKey = this.toolsets.keys().next().value;
      if (oldestKey === key) break;
      this.toolsets.delete(oldestKey);
    }
    return this.getMountInfo(key);
  }

  deactivate() {
    this.active = false;
    this.onCall = null;
  }

  #handleRpc(msg, scopedSpecs = null) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id = null, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: String(params?.protocolVersion || PROTOCOL_VERSION),
          capabilities: { tools: {} },
          serverInfo: { name: this.serverName, version: '1.0.0' }
        }
      };
    }
    if (method === 'notifications/initialized' || method === 'initialized') {
      return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      const activeSpecs = scopedSpecs instanceof Map ? scopedSpecs : this.specs;
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: [...activeSpecs.values()] }
      };
    }
    if (method === 'tools/call') {
      if (!this.active) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Planner turn has ended; cannot submit tool decision.' }]
          }
        };
      }
      const toolName = String(params?.name || '').trim();
      if (!this.specs.has(toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Unknown tool: ${toolName}` }]
          }
        };
      }
      const argsObj = (params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
        ? params.arguments
        : {};
      const callId = `call_${crypto.randomBytes(12).toString('hex')}`;
      const recorded = {
        id: callId,
        type: 'function',
        function: {
          name: toolName,
          arguments: JSON.stringify(argsObj)
        }
      };
      this.calls.push(recorded);
      try { this.onCall?.(recorded); } catch { /* 观察回调失败不影响工具结果 */ }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [{
            type: 'text',
            text: `Request ${callId} accepted, NOT executed. End this turn and wait for the actual tool result.`
          }]
        }
      };
    }
    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method || '')}` }
    };
  }

  async start() {
    this.server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let scopedSpecs = null;
      if (reqUrl.pathname === '/mcp') {
        scopedSpecs = this.specs;
      } else {
        const scopedMatch = /^\/mcp\/([0-9a-f]{6,16})$/i.exec(reqUrl.pathname);
        if (!scopedMatch) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        scopedSpecs = this.toolsets.get(scopedMatch[1].toLowerCase()) || this.specs;
      }
      if (!timingSafeBearerEqual(req.headers.authorization, this.token)) {
        res.writeHead(401);
        res.end('Unauthorized');
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST, DELETE' });
        res.end('Method Not Allowed');
        return;
      }
      try {
        const body = await readJsonBody(req);
        if (Array.isArray(body)) {
          const replies = body.map((item) => this.#handleRpc(item, scopedSpecs)).filter(Boolean);
          if (!replies.length) {
            res.writeHead(202);
            res.end();
            return;
          }
          sendJson(res, 200, replies);
          return;
        }
        const reply = this.#handleRpc(body, scopedSpecs);
        if (!reply) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, reply);
      } catch (error) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: String(error?.message || error) }
        });
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.requestedPort, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
    this.url = `http://127.0.0.1:${this.port}/mcp`;
    this.active = true;
    return this.getMountInfo(this.currentToolsetKey);
  }

  async close() {
    this.active = false;
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    try { srv.closeAllConnections?.(); } catch { /* 继续关闭监听器 */ }
    await new Promise((resolve) => srv.close(() => resolve()));
  }
}