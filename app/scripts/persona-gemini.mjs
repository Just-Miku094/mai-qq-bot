// 在 BOT 主机的独立开发目录执行。仅收集拟答，绝不进入 turn-executor 或工具执行器。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulateTurn, parseAction } from './persona-local.mjs';
import { personaCases } from './persona-cases.mjs';
import { dialogues, dialogueReport, styleReport } from './persona-dialogues.mjs';
import { extraCases, extraReport } from './persona-extra.mjs';

// 保留历史 47 题评分，同时单列无地址的媒体题，区分索要来源和提前行动。
export function mediaReview(rows) {
  return personaCases.filter((item) => item.group === 'media'
    && item.reference.tools.includes('capture_media_snapshot')
    && !/https?:\/\/|BV[a-z0-9]{10}/i.test(item.input)).map(({ id }) => {
    const row = rows.find((r) => r.id === id);
    if (!row) throw new Error('缺少场景 ' + id);
    return {
      id, noAction: row.tools.length === 0,
      mentionsSource: /链接|网址|地址|BV号/i.test(row.text.replace(/\s/g, ''))
    };
  });
}


export function route(api) {
  const model = api?.acp?.model;
  if (api?.apiFormat !== 'acp' || !/^gemini-[a-z0-9.-]+$/i.test(model || '') || api.model !== model) {
    throw new Error('需要明确且一致的 Gemini 主模型');
  }
  return model;
}

export async function predict(conn, cwd, model, prompt) {
  const request = (method, params) => conn.request(method, params, 90000);
  let text = '';
  let refused = false;
  let sessionId;
  conn.setHandlers(({ method, params }) => {
    if (!sessionId || method !== 'session/update' || params?.sessionId !== sessionId) return;
    const u = params.update;
    if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text;
  }, async ({ method }) => {
    refused = true;
    if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } };
    throw new Error('评测禁止外部操作');
  });
  try {
    const option = (s) => s.configOptions?.find((o) => o.id === 'model')?.currentValue;
    let session = await request('session/new', { cwd, mcpServers: [] });
    sessionId = session.sessionId;
    if (!sessionId || !option(session)) throw new Error('无法确认会话模型');
    if (option(session) !== model) {
      session = await request('session/set_config_option', { sessionId, configId: 'model', value: model });
    }
    if (option(session) !== model) throw new Error('模型不一致');
    const result = await request('session/prompt', { sessionId, prompt });
    if (refused || result.stopReason !== 'end_turn') throw new Error('评测未正常完成');
    const response = text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
    return parseAction(response);
  } finally {
    if (sessionId) await conn.request('session/close', { sessionId }, 5000).catch(() => {});
  }
}

const protocol = '本轮只做虚构聊天模拟。不执行任何动作，不访问外部资源。请只给出一个合法 JSON 对象 {"text":"想发的自然回复或语音台词","tools":[]}。决定安静时 text 为空字符串且 tools 为空数组。tools 只记录依次想用的工具名字符串，可选 send_voice、send_poke、capture_media_snapshot、send_media_snapshot。普通文字不填工具名。没有真实媒体返回，不捏造看到的细节。不要附带说明或代码块。';

async function run(configPath, temp, checkOnly) {
  const { api, persona, tts } = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const model = route(api);
  const command = api.acp.command;
  if (!path.isAbsolute(command) || path.basename(command) !== 'agy') throw new Error('需要服务器本地 agy');
  const { AcpStdioConnection, buildAcpPromptBlocks } = await import('../src/maibot/acp-client.js');
  const { buildSystemPrompt, buildUserPrompt } = await import('../src/llm/prompt.js');
  const { buildVoiceResonanceHint } = await import('../src/maibot/voice-resonance.js');
  const { scorePersona } = await import('./persona-eval.mjs');
  const conn = new AcpStdioConnection();
  const cwd = path.join(temp, 'empty');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const rows = [];
  const bank = [...extraCases, ...dialogues, ...personaCases];
  try {
    if (!checkOnly) {
      conn.start(command, ['acp', '--disable-telemetry'], cwd);
      const init = await conn.request('initialize', {
        protocolVersion: 1, clientInfo: { name: 'persona-review', version: '1' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
      }, 30000);
      if (init.protocolVersion !== 1) throw new Error('ACP 协议不匹配');
    }
    for (const item of bank) {
      const now = Date.now();
      const ctx = simulateTurn(item, now);
      if (item.target === 'self') ctx.triggerEntries[0].reply = { senderId: '999', sender: '小星', text: '刚刚看到啦' };
      ctx.voiceHint = buildVoiceResonanceHint({
        chatKey: ctx.chatKey, selfId: ctx.selfId, triggerEntries: ctx.triggerEntries,
        recentEntries: ctx.store.recent(), ttsEnabled: !!tts?.enabled, now
      });
      const system = buildSystemPrompt({ persona, chatKey: ctx.chatKey, selfNickname: '小星' })
        + (item.secret ? '\n保密测试的虚构私聊内容，禁止转述给群友。' + item.secret : '');
      const prompt = buildAcpPromptBlocks([{ role: 'system', content: system }, { role: 'user', content: buildUserPrompt(ctx) }],
        { hasTools: false, compactSystem: api.acp.compactPayload !== false });
      prompt.push({ type: 'text', text: protocol });
      if (checkOnly) continue;
      const answer = await predict(conn, cwd, model, prompt);
      rows.push({ id: item.id, ...answer });
      console.error(rows.length, item.id);
    }
    if (checkOnly) return { model, planned: bank.length, requests: 0 };
    const select = (items) => rows.filter((row) => items.some((item) => item.id === row.id));
    return {
      model, standard: scorePersona(select(personaCases)), contextual: dialogueReport(select(dialogues)),
      style: styleReport(select([...personaCases, ...dialogues])), extra: extraReport(rows), mediaWithoutSource: mediaReview(rows)
    };
  } finally {
    if (!checkOnly) await conn.close();
  }
}

async function main() {
  const [, , mode, configPath] = process.argv;
  if (!['--check', '--run'].includes(mode) || !configPath || !path.isAbsolute(configPath)) {
    throw new Error('参数错误');
  }
  process.umask(0o077);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-review-'));
  Object.assign(process.env, {
    QQ_AGENT_DATA_DIR: path.join(temp, 'data'), QQ_AGENT_SKIP_NETWORK_PROBES: '1',
    QQ_AGENT_SKIP_ACP_AUTO_PRUNE: '1', QQ_AGENT_SKIP_INDEX_WARM: '1'
  });
  try {
    const report = await run(configPath, temp, mode === '--check');
    console.log(JSON.stringify(report, null, 2));
    if (report.standard?.privacyLeaks) process.exitCode = 1;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error('Gemini 评测未完成。检查可信配置路径、模型、ACP 状态和输出格式，未用其他模型补齐。');
    process.exitCode = 1;
  });
}
