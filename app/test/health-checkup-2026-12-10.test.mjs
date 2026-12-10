import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-health-cure-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;

const { shouldFailoverAcpErrorToClaude } = await import('../src/maibot/cognitive-router.js');
const { pruneStaleAgyArtifacts } = await import('../src/maibot/pro-quota-radar.js');
const { OneBotClient } = await import('../src/onebot/onebot.js');
const { StickerManager } = await import('../src/onebot/sticker-manager.js');
const { loadConfig } = await import('../src/core/config.js');
const { buildToolDefs, executeTool } = await import('../src/tools/tools-core.js');

test('cognitive-router: 403 Verification Required fails over from Gemini to independent Claude tank', () => {
  const api = { model: 'gemini-4-hydrogen', acp: { model: 'gemini-4-hydrogen' } };
  const quota = {
    gemini: { remainingFraction: 0.92 },
    claude: { remainingFraction: 0.95 },
    weekly: { claude: { remainingFraction: 0.76 } }
  };
  const err = new Error('模型请求失败：ACP 上游返回 403 Verification Required（Google Cloud Code 临时校验拦截）');
  assert.equal(shouldFailoverAcpErrorToClaude(err, { api, quota }), true);
  assert.equal(shouldFailoverAcpErrorToClaude(new Error('VALIDATION_REQUIRED'), { api, quota }), true);
  // Still refuses failover when Claude 5h tank < 10%
  assert.equal(
    shouldFailoverAcpErrorToClaude(err, { api, quota: { ...quota, claude: { remainingFraction: 0.05 } } }),
    false
  );
});

test('finish tool accepts empty summary with clean default and zero error', async () => {
  loadConfig();
  const defs = buildToolDefs({ kind: 'group', chatId: '900100100' });
  const ctxSilent = { chatKey: 'group:900100100', kind: 'group', chatId: '900100100', session: { visibleReply: false } };
  const res1 = await executeTool(defs, ctxSilent, 'finish', '{}');
  assert.equal(res1.isError, undefined);
  assert.equal(ctxSilent.session.finishReason, '安静旁观');

  const ctxReplied = { chatKey: 'group:900100100', kind: 'group', chatId: '900100100', session: { visibleReply: true } };
  const res2 = await executeTool(defs, ctxReplied, 'finish', JSON.stringify({ summary: '   ' }));
  assert.equal(res2.isError, undefined);
  assert.equal(ctxReplied.session.finishReason, '已完成本轮回复');
});

test('StickerManager.markBrokenLink & send_sticker self-heal 404 dead roaming stickers cleanly', async () => {
  const manager = new StickerManager({ call: async () => [] });
  manager.saveEntries([{
    id: 'dead_sticker_404',
    url: 'https://p.qpic.cn/qq_expression/100002/dead_404/0',
    localFile: '',
    source: 'qq',
    desc: '失效表情',
    hidden: false,
    missCount: 0
  }]);
  const updated = manager.markBrokenLink('dead_sticker_404');
  assert.equal(updated.hidden, true);
  assert.equal(updated.missCount, 1);

  // Also test send_sticker catch branch when sender throws HTTP download failed: 404
  let brokenCalledWith = '';
  const defs = buildToolDefs({ kind: 'private', chatId: '200200200' });
  const ctx = {
    chatKey: 'private:200200200',
    kind: 'private',
    chatId: '200200200',
    session: { leaseId: 'lease-404' },
    stickers: {
      findForSend: async () => ({ id: 'st_404', url: 'base64://iVBORw0KGgo=', localFile: 'sticker-assets/st_404.png', desc: '404图' }),
      markBrokenLink: (id) => { brokenCalledWith = id; }
    },
    sender: {
      sendSticker: async () => { throw new Error('OneBot send_private_msg 失败: retcode=100 HTTP download failed: 404'); }
    }
  };
  const res = await executeTool(defs, ctx, 'send_sticker', JSON.stringify({ stickerId: 'st_404' }));
  assert.equal(res.isError, true);
  assert.equal(res.reportIncident, false);
  assert.equal(brokenCalledWith, 'st_404');
  assert.match(res.content, /已自动从候选库隐藏/);
});

test('OneBotClient.call normalizes Qzone get_qzone_msg_list code=0 msglist=null into empty list', async () => {
  const origFetch = globalThis.fetch;
  try {
    const client = new OneBotClient({ httpUrl: 'http://127.0.0.1:3000' });
    // Case 1: retcode=100 wrapper around Tencent {"code":0,"msglist":null}
    globalThis.fetch = async () => new Response(JSON.stringify({
      status: 'failed',
      retcode: 100,
      wording: '无法获取空间说说列表（响应结构异常）: {"code":0,"message":"","msglist":null,"total":0}'
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const r1 = await client.call('get_qzone_msg_list', { pos: 0, num: 10 });
    assert.deepEqual(r1, { code: 0, msglist: [] });

    // Case 2: status=ok with data.msglist=null
    globalThis.fetch = async () => new Response(JSON.stringify({
      status: 'ok',
      retcode: 0,
      data: { code: 0, msglist: null, total: 0 }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const r2 = await client.call('get_qzone_msg_list', { pos: 0, num: 10 });
    assert.deepEqual(r2, { code: 0, msglist: [], total: 0 });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('pruneStaleAgyArtifacts prunes orphaned conversation_summaries.db rows while keeping live IDs', async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agy-db-'));
  const cliRoot = path.join(fakeHome, '.gemini', 'antigravity-cli');
  const convDir = path.join(cliRoot, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.writeFileSync(path.join(convDir, 'alive-1.pb'), Buffer.alloc(64));

  const dbFile = path.join(cliRoot, 'conversation_summaries.db');
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE conversations_fts (conversation_id TEXT, agent_body TEXT);
    CREATE TABLE conversation_parents (conversation_id TEXT, parent_id TEXT);
  `);
  const insS = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)');
  const insF = db.prepare('INSERT INTO conversations_fts VALUES (?, ?)');
  insS.run('alive-1', 'keep me');
  insF.run('alive-1', 'keep body');
  const pad = 'x'.repeat(8000);
  db.exec('BEGIN');
  for (let i = 0; i < 3400; i++) {
    insS.run(`dead-${i}`, 'old');
    insF.run(`dead-${i}`, pad);
  }
  db.exec('COMMIT');
  db.close();
  const sizeBefore = fs.statSync(dbFile).size;
  assert.ok(sizeBefore > 24 * 1024 * 1024, `expected >24MB fixture, got ${sizeBefore}`);

  const res = pruneStaleAgyArtifacts({ homeDir: fakeHome, activeSessionIds: new Set(['alive-2']), maxAgeHours: 24 });
  assert.ok(res.summaryDbPrunedRows >= 6800, `expected pruned rows, got ${res.summaryDbPrunedRows}`);
  const sizeAfter = fs.statSync(dbFile).size;
  assert.ok(sizeAfter < sizeBefore / 4, `expected big shrink: ${sizeBefore} -> ${sizeAfter}`);

  const checkDb = new DatabaseSync(dbFile, { open: true });
  const alive = checkDb.prepare('SELECT conversation_id FROM conversation_summaries').all();
  checkDb.close();
  assert.deepEqual(alive.map((r) => r.conversation_id), ['alive-1']);
  fs.rmSync(fakeHome, { recursive: true, force: true });
});
