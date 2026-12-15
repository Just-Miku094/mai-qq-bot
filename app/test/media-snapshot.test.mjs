import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

// DATA_DIR 在模块求值时确定。即使单独运行本文件也不能读写部署数据。
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-snapshot-root-'));
process.env.QQ_AGENT_DATA_DIR = sandbox;
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
const {
  snapshotDiary,
  captureBilibiliSnapshot,
  createMomentCaptureBilibiliToolDef,
  extractBvidSync,
  loadSnapshotById,
  pruneExpiredSnapshots,
  saveSnapshot
} = await import('../src/social/media-snapshot.js');
const {
  buildDailyMomentUserPrompt,
  collectRecentEmotionalMoments,
  pickMomentFormat,
  pickMomentMood
} = await import('../src/llm/moment-style.js');
const { buildSocialToolDefs, resetSocialToolRateLimits } = await import('../src/social/social-tools.js');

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
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ } });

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
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ } });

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
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ } });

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
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ } });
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

  const r1 = await byName.get('send_media_snapshot').execute(mockCtx, { snapshotId: saved.snapshotId });
  assert.equal(r1.isError, false);
  const r2 = await byName.get('send_media_snapshot').execute(mockCtx, { snapshotId: saved.snapshotId });
  assert.equal(r2.isError, false);
  const r3 = await byName.get('send_media_snapshot').execute(mockCtx, { snapshotId: saved.snapshotId });
  assert.equal(r3.isError, true);
  assert.equal(sentImgs.length, 2);
});

test('默认精选排除暗帧与过曝，按邻近时间取重复词，日记不过期续存', async () => {
  const dir = fs.mkdtempSync(path.join(sandbox, 'diary-'));
  const attempts = [];
  let audioCalls = 0;
  const snap = await captureBilibiliSnapshot({
    input: 'BV1zh411i7QC', dataDir: dir, validateUrlImpl: async () => {},
    audioImpl: async () => { audioCalls++; },
    fetchImpl: async (url) => {
      const ok = (data) => ({ statusCode: 200, body: JSON.stringify({ code: 0, data }) });
      if (url.includes('/web-interface/view')) return ok({ duration: 100, cid: 55, title: '测试', subtitle: { list: [{ subtitle_url: '//aisubtitle.hdslb.com/sample' }] } });
      if (url.includes('playurl')) return ok({ durl: [{ url: 'https://example.com/video.mp4' }] });
      if (url.includes('aisubtitle')) return { statusCode: 200, body: JSON.stringify({ body: [60, 62].map((from) => ({ from, to: 64, content: '海豚' })) }) };
      if (url.includes('comment.bilibili')) return { statusCode: 200, body: '<d p="61,a">企鹅</d><d p="63,b">企鹅</d><d p="2,b">鲸鱼</d>' };
      return ok({});
    },
    execFileImpl: async (_, args) => {
      const sec = Number(args[args.indexOf('-ss') + 1]);
      attempts.push(sec);
      const gray = Buffer.alloc(64 * 36, sec === 35 ? 0 : 255);
      if (sec === 62) for (let i = 0; i < gray.length; i++) gray[i] = 45 + (i % 160);
      fs.writeFileSync(args.find((a) => a.endsWith('.gray')), gray);
      fs.writeFileSync(args.at(-1), fakeJpeg(2048));
    }
  });
  assert.deepEqual(attempts, [35, 62, 18]);
  assert.equal(audioCalls, 0);
  assert.equal(snap.meta.seekSec, 62);
  assert.deepEqual(snap.meta.terms, ['企鹅', '海豚']);
  const [item] = snapshotDiary(dir);
  assert.equal(item.sampled, 3);
  assert.equal(item.mediaSource, 'subtitle');
  assert.ok(!item.image && !item.url);
  assert.match(snapshotDiary(dir, item.id)[0].image, /^data:image\/jpeg;base64,/);
  assert.deepEqual(snapshotDiary(dir, '../other'), []);
  assert.deepEqual(snapshotDiary(dir, item.id, item.at + 86400000), []);
  assert.equal(fs.readdirSync(path.join(dir, 'media-snapshots')).length, 2);
});

test('字幕和弹幕不可用时不阻断选帧，不请求未知字幕站点', async () => {
  const { mediaHints, highlightTimes } = await import('../src/social/media-selection.js');
  const calls = [];
  const info = { subtitle: { list: [{ subtitle_url: 'https://unknown.example/sub' }] } };
  assert.deepEqual(await mediaHints(info, 8, 2, async (url) => { calls.push(url); throw new Error(); }), []);
  assert.deepEqual(calls, ['https://comment.bilibili.com/8.xml']);
  assert.deepEqual(highlightTimes(10, 3, true), [3]);
  assert.deepEqual(highlightTimes(600, 120, false), [120]);
});

test('匿名播放器字幕跳过坏轨道，只取时间窗口内中文正文，弹幕失败互不影响', async () => {
  const { mediaContext } = await import('../src/social/media-selection.js');
  const calls = [];
  const hints = await mediaContext({ bvid: 'BV1zh411i7QC' }, 2, 35, async (url) => {
    calls.push(url);
    if (url.includes('comment.')) throw new Error('offline');
    if (url.includes('/player/v2')) return { statusCode: 200, body: JSON.stringify({ data: { subtitle: { subtitles: [
      { lan: 'zh', subtitle_url: Object.assign(new URL('https://aisubtitle.hdslb.com/x'), { username: 'example', password: 'example' }).href },
      { lan: 'en', subtitle_url: '//i0.hdslb.com/en' },
      { lan: 'zh-CN', subtitle_url: '//aisubtitle.hdslb.com/zh' }
    ] } } }) };
    return { statusCode: 200, body: JSON.stringify({ body: [null, ...[1, 5, 33, 35].map((from) =>
      ({ from, to: from + 1, content: from < 10 ? '过去' : '海风' }))] }) };
  });
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1), 'https://aisubtitle.hdslb.com/zh');
  assert.deepEqual(hints, { source: 'subtitle', terms: ['海风'] });
});

test('本机音轨限定时长与输出，禁用和云服务不运行，静音和错误退还配额，成功共享会话上限', async () => {
  const { localMediaWords } = await import('../src/social/media-audio.js');
  const { resetAsrQuota } = await import('../src/tools/audio-transcribe.js');
  resetAsrQuota();
  const asr = { enabled: true, provider: 'local', localModel: process.execPath, localBin: process.execPath, maxPerHourPerChat: 1 };
  const calls = [];
  const options = {
    cfg: { asr }, ffmpeg: 'ffmpeg', url: 'https://video.example/sample', headers: '', sec: 12, chatKey: 'group:1',
    lock: (fn) => fn(), execFileImpl: async (_, args, opts) => {
      calls.push({ args, opts });
      return { stdout: Buffer.alloc(32000, 32) };
    },
    transcribe: async () => '海豚游泳 海豚跳跃。'
  };
  for (const patch of [{ enabled: false }, { provider: 'openai', apiKey: 'dummy' }, { localModel: path.join(sandbox, 'missing') }]) {
    assert.equal((await localMediaWords({ ...options, cfg: { asr: { ...asr, ...patch } } })).source, 'disabled');
  }
  assert.equal(calls.length, 0);
  const silent = async () => ({ stdout: Buffer.alloc(64000) });
  assert.equal((await localMediaWords({ ...options, execFileImpl: silent })).source, 'silent');
  assert.equal((await localMediaWords({ ...options, transcribe: async () => { throw new Error('private path'); } })).source, 'unavailable');
  const result = await localMediaWords(options);
  assert.deepEqual(result, { source: 'local', terms: ['海豚'] });
  const { args, opts } = calls.at(-1);
  assert.equal(args[args.indexOf('-ss') + 1], '8');
  assert.equal(args[args.indexOf('-t') + 1], '8');
  assert.equal(opts.maxBuffer, 256000);
  assert.equal(args.at(-1), 'pipe:1');
  assert.equal((await localMediaWords(options)).source, 'quota');
  assert.equal(calls.length, 2);
  const controller = new AbortController();
  await assert.rejects(localMediaWords({ ...options, chatKey: 'group:2', signal: controller.signal,
    transcribe: async () => { controller.abort(); return '海风'; }
  }), { name: 'AbortError' });
  assert.equal((await localMediaWords({ ...options, chatKey: 'group:2' })).source, 'local');
  resetAsrQuota();
});

test('指定时间的音轨与所选画面对齐，日记仅记录来源和热词，转写失败不丢帧，中止不保存', async () => {
  const dir = fs.mkdtempSync(path.join(sandbox, 'audio-'));
  const options = {
    input: 'BV1zh411i7QC', dataDir: dir, atSeconds: 22, chatKey: 'group:3', validateUrlImpl: async () => {},
    fetchImpl: async (url) => {
      const data = url.includes('/web-interface/view') ? { duration: 100, cid: 3, title: '测试' }
        : url.includes('playurl') ? { durl: [{ url: 'https://video.example/test' }] } : {};
      return { statusCode: 200, body: JSON.stringify({ code: 0, data }) };
    },
    execFileImpl: async (_, args) => fs.writeFileSync(args.at(-1), fakeJpeg(2048))
  };
  const result = await captureBilibiliSnapshot({ ...options, audioImpl: async ({ sec, chatKey }) => {
    assert.equal(sec, 22);
    assert.equal(chatKey, 'group:3');
    return { source: 'local', terms: ['海风'], text: '不可写入原文' };
  } });
  assert.equal(result.meta.mediaSource, 'local');
  assert.deepEqual(snapshotDiary(dir)[0].terms, ['海风']);
  assert.doesNotMatch(JSON.stringify(loadSnapshotById(result.snapshotId, dir).meta), /不可写入|video\.example/);
  const partial = await captureBilibiliSnapshot({ ...options, audioImpl: async () => { throw new Error('private path'); } });
  assert.equal(partial.actualMode, 'frame');
  assert.equal(partial.meta.mediaSource, 'unavailable');
  const cancel = new AbortController();
  await assert.rejects(captureBilibiliSnapshot({ ...options, signal: cancel.signal,
    audioImpl: async () => cancel.abort()
  }), { name: 'AbortError' });
  assert.equal(snapshotDiary(dir).length, 2);
});

test('字幕优先人工中文，坏轨道或无匹配时间时尝试备用，不重复抓取且最多两条', async () => {
  const { mediaContext } = await import('../src/social/media-selection.js');
  const track = (lan, file) => ({ lan, subtitle_url: '//aisubtitle.hdslb.com/' + file });
  const info = { subtitle: { list: [track('en', 'last'), track('ai-zh', 'backup'),
    track('zh-CN', 'first'), track('zh-CN', 'first'), { lan: 'zh', subtitle_url: 'not-a-url' }] } };
  for (const first of ['broken', 'distant', 'music', 'missing', 'good']) {
    const calls = [];
    const result = await mediaContext(info, 8, 40, async (url, opts) => {
      if (url.includes('comment.bilibili')) throw new Error('unavailable');
      assert.equal(opts.maxBytes, 512 * 1024);
      calls.push(new URL(url).pathname);
      const primary = url.endsWith('/first');
      if (primary && first === 'broken') return { statusCode: 200, body: '{' };
      if (primary && first === 'missing') return { statusCode: 404 };
      const from = primary && first === 'distant' ? 3 : 40;
      const content = primary ? (first === 'music' ? '♪' : '海风 海风') : '企鹅 企鹅';
      return { statusCode: 200, body: JSON.stringify({ body: [{ from, to: from + 2, content }] }) };
    });
    assert.deepEqual(calls, first === 'good' ? ['/first'] : ['/first', '/backup']);
    assert.deepEqual(result, { source: 'subtitle', terms: [first === 'good' ? '海风' : '企鹅'] });
  }
  const calls = [];
  await mediaContext(info, 8, 40, async (url) => { calls.push(new URL(url).pathname); throw new Error(); });
  assert.deepEqual(calls, ['/8.xml', '/first', '/backup']);
});

test('取消排队的截图会立即返回，且不会启动进程或让后续任务越过正在执行的任务', async () => {
  const dir = fs.mkdtempSync(path.join(sandbox, 'queue-'));
  const first = Promise.withResolvers();
  const release = Promise.withResolvers();
  const second = Promise.withResolvers();
  const starts = [];
  const capture = (id, signal) => captureBilibiliSnapshot({
    input: 'BV1zh411i7QC', dataDir: dir, atSeconds: 8, signal,
    validateUrlImpl: async () => { if (id === 2) second.resolve(); },
    fetchImpl: async (url) => ({ statusCode: 200, body: JSON.stringify({ code: 0,
      data: url.includes('playurl') ? { durl: [{ url: 'https://video.example/test' }] } : { duration: 40, cid: 3 } }) }),
    audioImpl: async () => ({ source: 'disabled', terms: [] }),
    execFileImpl: async (_, args) => {
      starts.push(id);
      if (id === 1) { first.resolve(); await release.promise; }
      fs.writeFileSync(args.at(-1), fakeJpeg(2048));
    }
  });
  const controller = new AbortController();
  const running = capture(1);
  await first.promise;
  const waiting = capture(2, controller.signal);
  await second.promise;
  await new Promise((resolve) => setImmediate(resolve));
  const next = capture(3);
  const stopped = assert.rejects(waiting, { name: 'AbortError' });
  controller.abort();
  let timer;
  try {
    await Promise.race([stopped, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('等待中的取消没有立即返回')), 1500);
    })]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(starts, [1]);
  } finally {
    clearTimeout(timer);
    release.resolve();
    await Promise.all([running, next]);
  }
  assert.deepEqual(starts, [1, 3]);
  assert.equal(snapshotDiary(dir).length, 2);
});

test('截图发送以发送器回执为准，兼容 OneBot 消息编号，界面刷新失败不误报', async () => {
  const defs = buildSocialToolDefs({ getTopology: () => null, getQzoneManager: () => null });
  const send = defs.find((d) => d.name === 'send_media_snapshot');
  const capture = defs.find((d) => d.name === 'capture_media_snapshot');
  const { snapshotId } = saveSnapshot(fakeJpeg(), { tag: 'receipt', title: '回执' });
  let calls = 0;
  const ctx = {
    chatKey: 'private:12', session: { sent: [] }, signal: AbortSignal.abort(),
    sender: { sendImage: async () => {
      calls++;
      if (calls === 1) throw new Error('timeout');
      return { message_id: 75 };
    } },
    emit: () => { throw new Error('ui'); }
  };
  assert.match((await capture.execute(ctx, {})).content, /尚未抓拍/);
  assert.match((await send.execute(ctx, { snapshotId })).content, /已取消/);
  assert.equal(calls, 0);
  ctx.signal = undefined;
  assert.match((await send.execute(ctx, { snapshotId })).content, /未确认/);
  assert.equal(ctx.session.sent.length, 0);
  assert.notEqual(ctx.session.visibleReply, true);
  const second = { ...ctx, session: { sent: [] } };
  const sent = await send.execute(second, { snapshotId });
  assert.equal(JSON.parse(sent.content).messageId, 75);
  assert.equal(second.session.sent[0].messageId, 75);
  assert.equal(second.session.visibleReply, true);
  assert.equal(calls, 2);
});
