import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acpChatCompletion, isAcpApi } from '../src/maibot/acp-client.js';

// 审计修复（2026-12-05）：ACP 权限闸门不能因为"没有 reject 选项"而落到 allow；
// 兜底模型不能继承 ACP 通道。

function writePermissionAgent(dir, toolName, options) {
  const script = path.join(dir, 'perm-agent.mjs');
  fs.writeFileSync(script, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let permReply = null;
let promptId = null;
let sessionId = 's1';
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 'perm-1') { permReply = msg.result; finish(); return; }
  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } }); return; }
  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: [] } }); return; }
  if (msg.method === 'session/prompt') {
    promptId = msg.id;
    send({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission',
      params: { sessionId, toolCall: { name: ${JSON.stringify(toolName)} }, options: ${JSON.stringify(options)} } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
function finish() {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(permReply) } } } });
  send({ jsonrpc: '2.0', id: promptId, result: { usage: { inputTokens: 1, outputTokens: 1 } } });
}
`, 'utf8');
  return script;
}

async function permissionOutcome(toolName, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-acp-perm-'));
  try {
    const script = writePermissionAgent(dir, toolName, options);
    const r = await acpChatCompletion({
      api: {
        apiFormat: 'acp', model: 'gemini-4-hydrogen',
        acp: { command: process.execPath, args: [script], cwd: path.join(dir, 'ws'), freshSession: true, timeoutMs: 15000 }
      },
      messages: [{ role: 'user', content: 'hi' }]
    });
    return JSON.parse(r.choices[0].message.content);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('ACP 权限闸门：宿主工具 + 只有 allow 选项 → 取消，绝不落到 allow', async () => {
  const out = await permissionOutcome('run_shell_command', [{ optionId: 'allow1', kind: 'allow_once' }]);
  assert.equal(out.outcome.outcome, 'cancelled');
});

test('ACP 权限闸门：宿主工具有 reject 选项 → 选 reject；自家 MCP 工具 → 选 allow', async () => {
  const options = [{ optionId: 'allow1', kind: 'allow_once' }, { optionId: 'rej1', kind: 'reject_once' }];
  const denied = await permissionOutcome('write_file', options);
  assert.deepEqual(denied.outcome, { outcome: 'selected', optionId: 'rej1' });
  const allowed = await permissionOutcome('mcp_qq-agent-tools_send_message', options);
  assert.deepEqual(allowed.outcome, { outcome: 'selected', optionId: 'allow1' });
});

test('源码守卫：兜底模型不继承 ACP 通道、事实核验开关读全局配置、心流观察不在死分支里', () => {
  const llm = fs.readFileSync('src/llm/llm.js', 'utf8');
  assert.match(llm, /const fromAcp = isAcpApi\(api\);/);
  assert.match(llm, /if \(fromAcp && !fbBase\) return null;/);
  const tools = fs.readFileSync('src/tools/tool-memory.js', 'utf8');
  assert.ok(!tools.includes('ctx.cfg?.maibot'), 'ctx 上没有 cfg，开关要读 getConfig()');
  const orch = fs.readFileSync('src/core/orchestrator.js', 'utf8');
  const at = orch.indexOf('observeIncoming');
  const claim = orch.indexOf('input = prepareWakeInput(');
  assert.ok(claim >= 0 && at > claim, '观察在领取后执行');
  assert.match(orch.slice(claim, at), /if \(lease\) \{\s*this\.getHeartFlow\?\.\(\)\?\.\s*$/,
    '观察由实际领取的租约触发，不能移回档位缺失分支');
  assert.equal(isAcpApi({ apiFormat: 'openai', baseUrl: 'https://api.deepseek.com/v1' }), false);
});

test('ACP 思考档位：识别 agy 的 thought_level 选项（不只认 effort）', () => {
  const src = fs.readFileSync('src/maibot/acp-client.js', 'utf8');
  assert.match(src, /o\?\.id === 'thought_level'/);
});
