import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpToolMcpServer } from '../src/maibot/acp-mcp-server.js';
import {
  acpChatCompletion,
  buildAcpPromptBlocks,
  clearAcpSession,
  isAcpApi,
  isAllowedAcpToolPermission,
  normalizeAcpConfig
} from '../src/maibot/acp-client.js';
import { chatCompletion } from '../src/llm/llm.js';

function writeFakeAcpAgent(dir, { httpMcp = true } = {}) {
  const scriptPath = path.join(dir, `fake-acp-${httpMcp ? 'http' : 'stdio'}.mjs`);
  const code = `
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let closedSessions = [];
let createdCount = 0;
let resumedSessions = [];
let lastClientCaps = null;
let lastPrompt = null;
let selectedModel = null;

async function callHttpMcp(mount, body) {
  const headers = { 'content-type': 'application/json' };
  for (const h of mount.headers || []) headers[h.name] = h.value;
  const res = await fetch(mount.url, { method: 'POST', headers, body: JSON.stringify(body) });
  return res.json();
}

async function callStdioMcp(mount, reqs) {
  const env = { ...process.env };
  for (const e of mount.env || []) env[e.name] = e.value;
  const child = spawn(mount.command, mount.args || [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  const childRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const done = new Promise((resolve) => {
    childRl.on('line', (l) => {
      lines.push(JSON.parse(l));
      if (lines.length >= reqs.length) resolve();
    });
  });
  for (const r of reqs) child.stdin.write(JSON.stringify(r) + '\\n');
  await done;
  child.stdin.end();
  return lines;
}

let activeMcp = null;

rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    lastClientCaps = params.clientCapabilities;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true },
          mcpCapabilities: { http: ${httpMcp ? 'true' : 'false'} }
        }
      }
    }) + '\\n');
    return;
  }
  if (method === 'session/new') {
    createdCount += 1;
    activeMcp = (params.mcpServers || [])[0] || null;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: 'sess_' + createdCount,
        configOptions: [{ id: 'model', currentValue: 'default' }]
      }
    }) + '\\n');
    return;
  }
  if (method === 'session/resume') {
    resumedSessions.push(params.sessionId);
    activeMcp = (params.mcpServers || [])[0] || null;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { sessionId: params.sessionId }
    }) + '\\n');
    return;
  }
  if (method === 'session/set_config_option') {
    selectedModel = params.value;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n');
    return;
  }
  if (method === 'session/prompt') {
    lastPrompt = params.prompt;
    if (activeMcp) {
      if (activeMcp.type === 'http') {
        await callHttpMcp(activeMcp, { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} });
        await callHttpMcp(activeMcp, {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'send_message', arguments: { text: 'hello from mcp' } }
        });
      } else {
        await callStdioMcp(activeMcp, [
          { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} },
          {
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: { name: 'send_message', arguments: { text: 'hello via stdio shim' } }
          }
        ]);
      }
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } }
      }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              model: selectedModel,
              fsCap: lastClientCaps?.fs?.readTextFile,
              termCap: lastClientCaps?.terminal,
              hasImageBlock: lastPrompt.some((b) => b.type === 'image'),
              resumedCount: resumedSessions.length
            })
          }
        }
      }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: { usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 20, thinkingTokens: 10 } }
    }) + '\\n');
    return;
  }
  if (method === 'session/close') {
    closedSessions.push(params.sessionId);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n');
});
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

test('AcpToolMcpServer authenticates requests and records decisions without executing side effects', async () => {
  const srv = new AcpToolMcpServer([
    { type: 'function', function: { name: 'send_message', description: 'Send QQ message', parameters: { type: 'object' } } }
  ]);
  const info = await srv.start();
  try {
    const unauth = await fetch(info.url, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    const listRes = await fetch(info.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${info.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    });
    const listJson = await listRes.json();
    assert.equal(listJson.result.tools.length, 1);
    assert.equal(listJson.result.tools[0].name, 'send_message');

    const callRes = await fetch(info.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${info.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'send_message', arguments: { text: 'yo' } } })
    });
    const callJson = await callRes.json();
    assert.equal(callJson.result.isError, false);
    assert.match(callJson.result.content[0].text, /NOT executed/);
    assert.equal(srv.getToolCalls().length, 1);
    assert.equal(srv.getToolCalls()[0].function.name, 'send_message');
  } finally {
    await srv.close();
  }
});

test('normalizeAcpConfig strips --dangerously-skip-permissions and isAcpApi detects acp', () => {
  assert.equal(isAcpApi({ apiFormat: 'acp' }), true);
  assert.equal(isAcpApi({ baseUrl: 'acp://local' }), true);
  assert.equal(isAcpApi({ apiFormat: 'openai', baseUrl: 'http://127.0.0.1:8080/v1' }), false);
  const cfg = normalizeAcpConfig({
    acp: { command: 'agy', args: ['acp', '--dangerously-skip-permissions', '--disable-telemetry'] }
  });
  assert.equal(cfg.args.includes('--dangerously-skip-permissions'), false);
  assert.equal(cfg.freshSession, true);
});

test('isAllowedAcpToolPermission approves eager and lazy qq-agent-tools MCP calls while blocking host/foreign tools', () => {
  const srv = new AcpToolMcpServer([
    { type: 'function', function: { name: 'send_message', description: 'Send QQ message', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'send_voice', description: 'Send voice', parameters: { type: 'object' } } }
  ]);

  // Eager MCP tool names
  assert.equal(isAllowedAcpToolPermission({ name: 'mcp_qq-agent-tools_send_message' }, srv), true);
  assert.equal(isAllowedAcpToolPermission({ name: 'qq-agent-tools:send_voice' }, srv), true);
  assert.equal(isAllowedAcpToolPermission({ name: 'mcp_qq-agent-tools_unknown_tool' }, srv), false);

  // Lazy call_mcp_tool wrapper (agy Mendel lazy MCP loading)
  assert.equal(isAllowedAcpToolPermission({
    name: 'call_mcp_tool',
    args: { ServerName: 'qq-agent-tools', ToolName: 'send_message', Arguments: { messages: ['hi'] } }
  }, srv), true);
  assert.equal(isAllowedAcpToolPermission({
    name: 'call_mcp_tool',
    rawInput: { ServerName: '"qq-agent-tools"', ToolName: '"send_voice"', Arguments: {} }
  }, srv), true);
  assert.equal(isAllowedAcpToolPermission({
    name: 'call_mcp_tool',
    args: { ServerName: 'chrome-devtools', ToolName: 'send_message', Arguments: {} }
  }, srv), false);
  assert.equal(isAllowedAcpToolPermission({
    name: 'call_mcp_tool',
    args: { ServerName: 'qq-agent-tools', ToolName: 'exec_shell', Arguments: {} }
  }, srv), false);

  // Defensive schema read_file under ~/.gemini/.../mcp/qq-agent-tools/<tool>.json only
  assert.equal(isAllowedAcpToolPermission({
    name: 'read_file',
    args: { Path: '/home/ubuntu/.gemini/antigravity-cli/mcp/qq-agent-tools/send_message.json' }
  }, srv), true);
  assert.equal(isAllowedAcpToolPermission({
    name: 'read_file',
    args: { Path: '/mnt/data/qq-agent/data/config.json' }
  }, srv), false);
  assert.equal(isAllowedAcpToolPermission({
    name: 'read_file',
    args: { Path: '/home/ubuntu/.gemini/antigravity-cli/mcp/qq-agent-tools/../../config.json' }
  }, srv), false);

  // Built-in host tools must always be denied
  assert.equal(isAllowedAcpToolPermission({ name: 'run_command', args: { CommandLine: 'id' } }, srv), false);
  assert.equal(isAllowedAcpToolPermission({ name: 'write_file', args: { Path: '/tmp/x' } }, srv), false);
  assert.equal(isAllowedAcpToolPermission({ name: 'edit_file', args: { Path: '/tmp/x' } }, srv), false);
});

test('ACP v1 works over HTTP MCP, stdio MCP shim, native images, and llm.js chatCompletion', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-acp-test-'));
  const workDir = path.join(tmpDir, 'workspace');
  try {
    const httpFake = writeFakeAcpAgent(tmpDir, { httpMcp: true });
    const stdioFake = writeFakeAcpAgent(tmpDir, { httpMcp: false });
    const tools = [{ type: 'function', function: { name: 'send_message', description: 'send', parameters: { type: 'object' } } }];
    const messages = [
      { role: 'system', content: 'You are Zero Two.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
        ]
      }
    ];

    // 1. HTTP MCP mode (MaiBot dsh style)
    const r1 = await acpChatCompletion({
      api: {
        apiFormat: 'acp',
        model: 'gemini-4-hydrogen-medium',
        acp: { command: process.execPath, args: [httpFake], cwd: workDir, freshSession: true }
      },
      messages,
      tools
    });
    assert.equal(r1.choices[0].finish_reason, 'tool_calls');
    assert.equal(r1.choices[0].message.tool_calls[0].function.name, 'send_message');
    assert.equal(JSON.parse(r1.choices[0].message.tool_calls[0].function.arguments).text, 'hello from mcp');
    assert.equal(r1.choices[0].message.content, '');
    assert.equal(r1.usage.total_tokens, 150);

    // 1b. Plain-text turn without tools preserves message.content and verifies sandbox caps & image block
    const rPlain = await acpChatCompletion({
      api: {
        apiFormat: 'acp',
        model: 'gemini-4-hydrogen-medium',
        acp: { command: process.execPath, args: [httpFake], cwd: workDir, freshSession: true }
      },
      messages
    });
    const meta1 = JSON.parse(rPlain.choices[0].message.content);
    assert.equal(meta1.model, 'gemini-4-hydrogen-medium');
    assert.equal(meta1.fsCap, false);
    assert.equal(meta1.termCap, false);
    assert.equal(meta1.hasImageBlock, true);

    // 2. Stdio MCP shim mode (Antigravity agy acp style) routed via llm.js chatCompletion
    const r2 = await chatCompletion({
      messages,
      tools,
      overrides: {
        apiFormat: 'acp',
        baseUrl: 'acp://local',
        model: 'gemini-4-hydrogen-medium',
        acp: { command: process.execPath, args: [stdioFake], cwd: workDir, freshSession: true }
      }
    });
    assert.equal(r2.finishReason, 'tool_calls');
    assert.equal(JSON.parse(r2.message.tool_calls[0].function.arguments).text, 'hello via stdio shim');
    assert.equal(r2.message.reasoning_content, 'thinking...');

    // 3. buildAcpPromptBlocks handles plain text cleanly
    const blocks = buildAcpPromptBlocks([{ role: 'user', content: 'hi' }]);
    assert.equal(blocks.length, 2);
    clearAcpSession();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isAcpUpstreamVerificationChallenge detects synthetic 403 Verification Required text only on empty 0-token turns', async () => {
  const { isAcpUpstreamVerificationChallenge } = await import('../src/maibot/acp-client.js');
  assert.equal(isAcpUpstreamVerificationChallenge({ rawContentText: '⚠ Verification Required', toolCalls: [], usage: null }), true);
  assert.equal(isAcpUpstreamVerificationChallenge({ rawContentText: '⚠ Verification Required', toolCalls: [], usage: { prompt_tokens: 0 } }), true);
  assert.equal(isAcpUpstreamVerificationChallenge({ rawContentText: '⚠ Verification Required', toolCalls: [{ id: '1' }], usage: null }), false);
  assert.equal(isAcpUpstreamVerificationChallenge({ rawContentText: '⚠ Verification Required', toolCalls: [], usage: { prompt_tokens: 12000 } }), false);
  assert.equal(isAcpUpstreamVerificationChallenge({ rawContentText: '普通中文回复', toolCalls: [], usage: null }), false);
});
