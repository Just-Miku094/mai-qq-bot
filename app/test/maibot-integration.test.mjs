import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QzoneInteractionManager } from '../src/features/qzone-interactions.js';
import { updateConfig, getConfig } from '../src/core/config.js';
import { buildToolDefs } from '../src/tools/tools.js';

test('QzoneInteractionManager honors daytime activeHours and randomized 2-6h interval bounds', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-qzone-rand-'));
  const stateFile = path.join(tmpDir, 'qzone-state.json');
  const prevQzone = structuredClone(getConfig().qzoneInteractions);
  const prevRuntime = structuredClone(getConfig().runtime);

  try {
    updateConfig({
      runtime: { mode: 'active', paused: false },
      qzoneInteractions: {
        enabled: true,
        startupCatchup: false,
        activeHours: { start: '09:30', end: '23:00' },
        feedIntervalMinutes: 60,
        feedIntervalMinMinutes: 120,
        feedIntervalMaxMinutes: 360,
        replyIntervalMinutes: 5,
        replyIntervalMinMinutes: 30,
        replyIntervalMaxMinutes: 90,
        skipProbability: 0
      }
    });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    // 2026-12-05 03:00 CST = 2026-12-04T19:00:00Z (outside daytime window -> must defer to >= 09:30 CST)
    const nightMs = Date.parse('2026-12-04T19:00:00Z');
    const mgr = new QzoneInteractionManager({
      onebot: { selfId: '100002' },
      now: () => nightMs,
      random: () => 0.5, // +10min entry jitter on 09:30 CST
      stateFile,
      log: () => {}
    });
    mgr.start();
    t.mock.timers.tick(20000);
    await Promise.resolve();
    const st = mgr.status();
    mgr.stop();
    t.mock.timers.reset();
    // Should NOT have polled at 03:00 CST
    assert.equal(st.lastFeedPollAt, 0);
    // Next run should be ~09:40 CST (6.5h + 10min = ~6.67h after 03:00 CST)
    const waitHours = (st.nextRunAt - nightMs) / 3600000;
    assert.ok(waitHours >= 6.4 && waitHours <= 7.0, `expected wait ~6.5-6.8h to 09:30 CST, got ${waitHours}h`);
  } finally {
    t.mock.timers.reset();
    updateConfig({ qzoneInteractions: prevQzone, runtime: prevRuntime });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('memory_append tool enforces MaiBot PersonFactVerifier and rejects temporary/joking remarks', async () => {
  const defs = buildToolDefs();
  const appendTool = defs.find((d) => d.name === 'memory_append');
  assert.ok(appendTool);

  const appended = [];
  const ctx = {
    chatKey: 'group:123',
    cfg: { maibot: { factVerifier: { enabled: true } } },
    store: {
      recent: () => [{ senderId: '10001', senderName: '小明', text: '我是秦始皇v我50哈哈哈' }],
      activeMembers: () => [{ userId: '10001', name: '小明' }],
      findByMid: () => null
    },
    memory: {
      append: (_ck, _cat, content, meta) => {
        const entry = { content, ...meta };
        appended.push(entry);
        return entry;
      }
    }
  };

  const rTemp = await appendTool.execute(ctx, { category: 'memberImpression', userId: '10001', target: '小明', content: '今天打算去吃烧烤' });
  assert.equal(rTemp.isError, true);
  assert.match(rTemp.content, /人物事实核验拦截/);

  const rJoke = await appendTool.execute(ctx, { category: 'memberImpression', userId: '10001', target: '小明', content: '自称秦始皇哈哈哈' });
  assert.equal(rJoke.isError, true);
  assert.match(rJoke.content, /人物事实核验拦截/);

  const rValid = await appendTool.execute(ctx, { category: 'memberImpression', userId: '10001', target: '小明', content: '常玩鸣潮和崩铁，喜欢二次元机甲番' });
  assert.equal(rValid.isError, undefined);
  assert.equal(appended.length, 1);
});
