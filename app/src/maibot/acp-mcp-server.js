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
export class AcpToolMcpServer {
  constructor(tools = [], { port = 0, serverName = 'qq-agent-tools', onCall = null, compact = true } = {}) {
    this.onCall = typeof onCall === 'function' ? onCall : null;
    this.specs = openAiToolsToMcpSpecs(tools, { compact });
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

  #handleRpc(msg) {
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
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: [...this.specs.values()] }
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
      try { this.onCall?.(recorded); } catch {}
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
      if (reqUrl.pathname !== '/mcp') {
        res.writeHead(404);
        res.end('Not Found');
        return;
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
          const replies = body.map((item) => this.#handleRpc(item)).filter(Boolean);
          if (!replies.length) {
            res.writeHead(202);
            res.end();
            return;
          }
          sendJson(res, 200, replies);
          return;
        }
        const reply = this.#handleRpc(body);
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
    return {
      httpMount: {
        type: 'http',
        name: this.serverName,
        url: this.url,
        headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }]
      },
      port: this.port,
      url: this.url,
      token: this.token
    };
  }

  async close() {
    this.active = false;
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    try { srv.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => srv.close(() => resolve()));
  }
}