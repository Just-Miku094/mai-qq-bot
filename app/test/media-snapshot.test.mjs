import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  captureBilibiliSnapshot,
  createMomentCaptureBilibiliToolDef,
  extractBvidSync,
  loadSnapshotById,
  pruneExpiredSnapshots,
  saveSnapshot
} from '../src/social/media-snapshot.js';
import {
  buildDailyMomentUserPrompt,
  collectRecentEmotionalMoments,
  pickMomentFormat,
  pickMomentMood
} from '../src/llm/moment-style.js';
import { buildSocialToolDefs, resetSocialToolRateLimits } from '../src/social/social-tools.js';

function fakeJpeg(bytes = 2048) {
  const buf = Buffer.alloc(bytes, 0x22);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  return buf;
}

test('extractBvidSync and snapshot persistence enforce strict ID hygiene and path traversal protection', () => {
  assert.equal(extractBvidSync('BV1zh411i7QC'), 'BV1zh411i7QC');
  assert.equal(extractBvidSync('https://www.bilibili.com/video/BV14hULYmE3k/?spm_id=1'), 'BV14hULYmE3k');
  assert.equal(extractBvidSync('https://example.com/no-bv'), '');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-snap-test-'));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  const saved = saveSnapshot(fakeJpeg(), { tag: 'BV1zh411i7QC', title: '测试画面', bvid: 'BV1zh411i7QC' }, dir);
  assert.match(saved.snapshotId, /^snap_BV1zh411i7QC_[0-9a-f]{8}$/);
  const loaded = loadSnapshotById(saved.snapshotId, dir);
  assert.ok(loaded);
  assert.equal(loaded.meta.title, '测试画面');
  assert.ok(loaded.base64Uri.startsWith('base64://'));

  // Reject path traversal & bogus IDs
  assert.equal(loadSnapshotById('../etc/passwd', dir), null);
  assert.equal(loadSnapshotById('snap_../../evil', dir), null);
  assert.equal(loadSnapshotById('not_valid', dir), null);

  // Prune old entries
  const pruned = pruneExpiredSnapshots(dir, Date.now() + 48 * 3600_000);
  assert.equal(pruned, 1);
  assert.equal(loadSnapshotById(saved.snapshotId, dir), null);
});

test('captureBilibiliSnapshot extracts 720P frame via ffmpeg and falls back cleanly to cover when playurl has no durl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bili-snap-'));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  const mockFetch = async (url) => {
    if (url.includes('/finger/spi')) {
      return { statusCode: 200, body: JSON.stringify({ code: 0, data: { b_3: 'b3mock', b_4: 'b4mock' } }) };
    }
    if (url.includes('/web-interface/view')) {
      return {
        statusCode: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            title: '测试新番名场面',
            owner: { name: '测试UP' },
            duration: 120,
            cid: 998877,
            pic: 'http://i0.hdslb.com/bfs/archive/mock.jpg',
            stat: { view: 12345, like: 678 }
          }
        })
      };
    }
    if (url.includes('/player/playurl')) {
      return {
        statusCode: 200,
        body: JSON.stringify({
          code: 0,
          data: { durl: [{ url: 'https://upos-mock.bilivideo.com/test.mp4' }] }
        })
      };
    }
    return { statusCode: 404, body: '{}' };
  };

  let ffmpegCalled = false;
  const mockExecFile = async (_bin, args) => {
    ffmpegCalled = true;
    const outPath = args[args.length - 1];
    fs.writeFileSync(outPath, fakeJpeg(4096));
    return { stdout: '', stderr: '' };
  };

  const frameSnap = await captureBilibiliSnapshot({
    input: 'https://www.bilibili.com/video/BV1zh411i7QC',
    mode: 'frame',
    atPercent: 40,
    dataDir: dir,
    fetchImpl: mockFetch,
    validateUrlImpl: async (u) => u,
    execFileImpl: mockExecFile
  });
  assert.equal(ffmpegCalled, true);
  assert.equal(frameSnap.actualMode, 'frame');
  assert.equal(frameSnap.meta.seekSec, 48);
  assert.equal(frameSnap.meta.kind, 'bilibili_frame');

  // Fallback to cover when playurl returns no durl
  const coverSnap = await captureBilibiliSnapshot({
    input: 'BV1zh411i7QC',
    mode: 'frame',
    dataDir: dir,
    fetchImpl: async (url) => {
      if (url.includes('/player/playurl')) return { statusCode: 200, body: JSON.stringify({ code: 0, data: {} }) };
      return mockFetch(url);
    },
    fetchBinaryImpl: async () => ({ buffer: fakeJpeg(3000), contentType: 'image/jpeg' }),
    validateUrlImpl: async (u) => u,
    execFileImpl: mockExecFile
  });
  assert.equal(coverSnap.actualMode, 'cover');
  assert.equal(coverSnap.meta.kind, 'bilibili_cover');
  assert.match(coverSnap.fallbackReason, /高清封面/);
});

test('createMomentCaptureBilibiliToolDef registers snapshot in imageMap, marks inspected, and caps calls at 3', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-moment-snap-'));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  const ctx = {
    cfg: { allowImages: true },
    visionEnabled: true,
    snapshot: { imageMap: new Map() },
    inspectedImages: new Set(),
    signal: null
  };
  const tool = createMomentCaptureBilibiliToolDef({
    context: ctx,
    dataDir: dir,
    loadImageCandidate: async (id) => ({ dataUrl: `data:image/jpeg;base64,ZmFrZQ==`, id }),
    captureImpl: async () => saveSnapshot(fakeJpeg(), { tag: 'BV1zh411i7QC', title: '精彩帧', bvid: 'BV1zh411i7QC', seekSec: 25 }, dir)
  });

  const res = await tool.execute({ urlOrBvid: 'BV1zh411i7QC' });
  assert.ok(Array.isArray(res.content));
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.imageId, 'snap-1');
  assert.ok(ctx.inspectedImages.has('snap-1'));
  assert.ok(ctx.snapshot.imageMap.has('snap-1'));
  assert.equal(res.content[1].type, 'image_url');

  // 4th call blocked
  await tool.execute({ urlOrBvid: 'BV1zh411i7QC' });
  await tool.execute({ urlOrBvid: 'BV1zh411i7QC' });
  const capped = await tool.execute({ urlOrBvid: 'BV1zh411i7QC' });
  assert.equal(capped.isError, true);
});

test('pickMomentMood follows 40/25/20/15 weights and collectRecentEmotionalMoments extracts anonymized voice feelings', () => {
  assert.equal(pickMomentMood(() => 0.0).id, 'heart_diary');
  assert.equal(pickMomentMood(() => 0.39).id, 'heart_diary');
  assert.equal(pickMomentMood(() => 0.45).id, 'hobby_take');
  assert.equal(pickMomentMood(() => 0.70).id, 'playful_abstract');
  assert.equal(pickMomentMood(() => 0.92).id, 'sharp_moment');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-emo-db-'));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const now = Date.now();
  const db = new DatabaseSync(path.join(dir, 'messages.sqlite'));
  db.exec('CREATE TABLE messages (chat_key TEXT, id INTEGER, ts INTEGER, self INTEGER, text TEXT)');
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run(
    'private:1000011', 1, now - 3600_000, 1,
    '[语音8秒·我（02）温柔鼓励: ゆっくりでいいんだよ（台词大意：慢慢来嘛，没事的，你肯定可以成为很厉害的高手！）]'
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run(
    'group:2000022', 2, now - 1800_000, 1,
    '[语音6秒·俏皮嘲讽: ざぁこ（台词大意：杂鱼杂鱼臭杂鱼）]'
  );
  db.close();

  const moments = collectRecentEmotionalMoments(dir, { hours: 48, limit: 4, now });
  assert.equal(moments.length, 1);
  assert.match(moments[0], /慢慢来嘛/);
  assert.doesNotMatch(moments[0], /杂鱼/);

  const prompt = buildDailyMomentUserPrompt({
    nowText: '2026-12-11 20:00',
    dayKey: '2026-12-11',
    source: 'mixed',
    mood: pickMomentMood(() => 0.1),
    fmt: pickMomentFormat(() => 0.8),
    maxResearchCalls: 4,
    maxImages: 3,
    recentPosts: [],
    interests: { topics: ['动漫'], stances: ['直白'] },
    lifeFeedIdeas: [{ title: '鸣潮新剧情', source: 'bilibili', url: 'https://www.bilibili.com/video/BV1zh411i7QC' }],
    emotionalMoments: moments,
    groupsForPrompt: [],
    snapshotGroups: [],
    momentCandidates: [],
    imageCandidates: []
  });
  assert.match(prompt, /真情心绪日记/);
  assert.match(prompt, /capture_bilibili_frame/);
  assert.match(prompt, /近期真实心绪微光/);
});

test('social-tools exposes capture_media_snapshot and send_media_snapshot and enforces per-run send cap', async () => {
  resetSocialToolRateLimits();
  const defs = buildSocialToolDefs({ getTopology: () => null, getQzoneManager: () => null });
  const byName = new Map(defs.map((d) => [d.name, d]));
  assert.ok(byName.has('capture_media_snapshot'));
  assert.ok(byName.has('send_media_snapshot'));
  assert.ok('snapshotId' in byName.get('qzone_post_moment').parameters.properties);

  const saved = saveSnapshot(fakeJpeg(), { tag: 'BV1zh411i7QC', title: '群聊测试截图', bvid: 'BV1zh411i7QC' });
  const sentImgs = [];
  const mockCtx = {
    chatKey: 'group:1000011',
    kind: 'group',
    chatId: '1000011',
    session: { leaseId: 'lease-1', sent: [] },
    sender: {
      async sendImage(ck, img) {
        sentImgs.push({ ck, img });
        return { messageId: 12345 };
      }
    },
    emit: () => {}
  };

  try {
    const r1 = await byName.get('send_media_snapshot').execute(mockCtx, { snapshotId: saved.snapshotId });
    assert.equal(r1.isError, false);
    const r2 = await byName.get('send_media_snapshot').execute(mockCtx, { snapshotId: saved.snapshotId });
    assert.equal(r2.isError, false);
    const r3 = await byName.get('send_media_snapshot').execute(mockCtx, { snapshotId: saved.snapshotId });
    assert.equal(r3.isError, true);
    assert.equal(sentImgs.length, 2);
  } finally {
    // Cleanup test snapshot from default DATA_DIR
    try {
      const dir = path.join(path.resolve(process.env.QQ_AGENT_DATA_DIR || '/mnt/data/qq-agent/app/data'), 'media-snapshots');
      fs.rmSync(path.join(dir, `${saved.snapshotId}.jpg`), { force: true });
      fs.rmSync(path.join(dir, `${saved.snapshotId}.json`), { force: true });
    } catch {}
  }
});
