import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-mem-assets-'));
process.env.QQ_AGENT_DATA_DIR = tmpDir;

const { setRuntimeConfig, DEFAULT_CONFIG } = await import('../src/core/config.js');
setRuntimeConfig({ ...structuredClone(DEFAULT_CONFIG) });

const {
  createMemoryAssetToolDefs,
  MAX_MEMORY_IMAGE_SEND_PER_RUN,
  loadMemoryAssetsManifest,
  searchMemoryAssets
} = await import('../src/tools/memory-assets.js');
const { buildToolDefs } = await import('../src/tools/tools-core.js');
const { experimentalToolClass } = await import('../src/pilots/experimental-tool-scheduler.js');

const assetsDir = path.join(tmpDir, 'memory', 'assets', 'feifan');
fs.mkdirSync(assetsDir, { recursive: true });
const TINY_JPG = Buffer.from([
  0xff,0xd8,0xff,0xe0,0x00,0x10,0x4a,0x46,0x49,0x46,0x00,0x01,0x01,0x01,0x00,0x48,
  0x00,0x48,0x00,0x00,0xff,0xdb,0x00,0x43,0x00,0x03,0x02,0x02,0x03,0x02,0x02,0x03,
  0x03,0x03,0x03,0x04,0x03,0x03,0x04,0x05,0x08,0x05,0x05,0x04,0x04,0x05,0x0a,0x07,
  0x07,0x06,0x08,0x0c,0x0a,0x0c,0x0c,0x0b,0x0a,0x0b,0x0b,0x0d,0x0e,0x12,0x10,0x0d,
  0x0e,0x11,0x0e,0x0b,0x0b,0x10,0x16,0x10,0x11,0x13,0x14,0x15,0x15,0x15,0x0c,0x0f,
  0x17,0x18,0x16,0x14,0x18,0x12,0x14,0x15,0x14,0xff,0xc0,0x00,0x0b,0x08,0x00,0x01,
  0x00,0x01,0x01,0x01,0x11,0x00,0xff,0xc4,0x00,0x14,0x00,0x01,0x00,0x00,0x00,0x00,
  0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x03,0xff,0xc4,0x00,0x14,
  0x10,0x01,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,
  0x00,0x00,0xff,0xda,0x00,0x08,0x01,0x01,0x00,0x00,0x3f,0x00,0x37,0xff,0xd9
]);
fs.writeFileSync(path.join(assetsDir, 'sample.jpg'), TINY_JPG);
fs.writeFileSync(path.join(tmpDir, 'memory', 'assets', 'manifest.json'), JSON.stringify({
  version: 1,
  assets: [
    { id: 'clip11_86', file: 'feifan/sample.jpg', title: '86 篮球场', tags: ['86', '篮球'], description: '可蕾娜与蕾娜' },
    { id: 'bad_escape', file: '../secret.jpg', title: '越界路径', tags: ['bad'], description: '不应读出' }
  ]
}));

test('view_memory_image & send_memory_image work safely and follow scheduler classification', async () => {
  const defs = buildToolDefs();
  assert.ok(defs.some((d) => d.name === 'view_memory_image'));
  assert.ok(defs.some((d) => d.name === 'send_memory_image'));
  assert.equal(experimentalToolClass('view_memory_image'), 'ordered-read');
  assert.equal(experimentalToolClass('send_memory_image'), 'ordered-action');

  const assets = loadMemoryAssetsManifest(tmpDir);
  assert.equal(assets.length, 2);
  assert.equal(searchMemoryAssets(assets, '86')[0].id, 'clip11_86');

  const ok = (data) => ({ content: JSON.stringify(data), isError: false });
  const err = (msg) => ({ content: msg, isError: true });
  const imageParts = (text, urls) => [{ type: 'text', text }, ...urls.map((url) => ({ type: 'image_url', image_url: { url } }))];
  const [viewTool, sendTool] = createMemoryAssetToolDefs({ ok, err, imageParts, dataDirFn: () => tmpDir });

  const listRes = JSON.parse((await viewTool.execute({}, {})).content);
  assert.equal(listRes.total, 2);

  const imgRes = await viewTool.execute({}, { query: '86 篮球' });
  assert.ok(Array.isArray(imgRes.content));
  assert.equal(imgRes.content[1].type, 'image_url');
  assert.match(imgRes.content[1].image_url.url, /^data:image\/jpeg;base64,/);

  const escRes = await viewTool.execute({}, { assetId: 'bad_escape' });
  assert.equal(escRes.isError, true);

  // Test send_memory_image
  const sentCalls = [];
  const ctx = {
    chatKey: 'group:123',
    session: { id: 's1', leaseId: 'lease1', sent: [] },
    sender: {
      sendImage: async (chatKey, img, opts) => {
        sentCalls.push({ chatKey, img, opts });
        return { message_id: 700 + sentCalls.length };
      }
    },
    emit: () => {}
  };
  const s1 = JSON.parse((await sendTool.execute(ctx, { query: '86' })).content);
  const s2 = JSON.parse((await sendTool.execute(ctx, { assetId: 'clip11_86' })).content);
  const s3 = await sendTool.execute(ctx, { assetId: 'clip11_86' });
  assert.equal(s1.sent, true);
  assert.equal(s2.sent, true);
  assert.equal(s3.isError, true);
  assert.equal(MAX_MEMORY_IMAGE_SEND_PER_RUN, 2);
  assert.equal(sentCalls.length, 2);
  assert.match(sentCalls[0].img.url, /^base64:\/\//);
  assert.equal(ctx.session.sent.length, 2);
  assert.equal((await sendTool.execute(ctx, { assetId: 'bad_escape' })).isError, true);
});
