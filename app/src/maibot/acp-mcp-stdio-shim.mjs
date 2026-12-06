#!/usr/bin/env node
// Zero-dependency stdio-to-HTTP MCP shim for ACP v1 servers that only mount stdio MCP
// (such as Antigravity `agy acp`), forwarding JSON-RPC lines to qq-agent's loopback AcpToolMcpServer.
import readline from 'node:readline';

const url = String(process.env.QQ_AGENT_MCP_URL || '').trim();
const token = String(process.env.QQ_AGENT_MCP_TOKEN || '').trim();

if (!url || !token) {
  process.stderr.write('[acp-mcp-stdio-shim] Missing QQ_AGENT_MCP_URL or QQ_AGENT_MCP_TOKEN\n');
  process.exit(2);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();

async function forwardLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: String(error?.message || error) }
    })}\n`);
    return;
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify(parsed),
      signal: AbortSignal.timeout(15000)
    });
    if (res.status === 202 || res.status === 204) return;
    const text = await res.text();
    if (text.trim()) process.stdout.write(`${text.trim()}\n`);
  } catch (error) {
    if (parsed && parsed.id !== undefined && parsed.id !== null) {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        error: { code: -32000, message: `MCP shim bridge failed: ${String(error?.message || error)}` }
      })}\n`);
    }
  }
}

rl.on('line', (line) => {
  chain = chain.then(() => forwardLine(line)).catch(() => {});
});
rl.on('close', () => {
  chain.finally(() => process.exit(0));
});