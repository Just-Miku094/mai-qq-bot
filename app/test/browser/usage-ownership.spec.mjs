/* global document, window, EventTarget, Event, Response */
import { test, expect } from '@playwright/test';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

// Serve only static assets from the loopback harness. No login, real settings or bills.
async function setup(page, baseURL, width) {
  const origin = new URL(baseURL).origin;
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(origin).hostname);
  const rejected = [];
  page.on('pageerror', error => rejected.push(error.message));
  await page.setViewportSize({ width, height: 900 });
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === origin && req.method() === 'GET' && !url.pathname.startsWith('/api/')) return route.continue();
    rejected.push('unexpected network access');
    return route.abort();
  });
  await page.addInitScript(() => {
    const mock = window.usageTest = { errors: [] };
    const config = seq => ({
      api: { provider: 'provider-' + seq, model: 'fixture', baseUrl: 'https://model.invalid/v1',
        costGuideDismissed: true, temperature: 0.6 },
      ui: { refreshMs: 60000 }, allow: { groups: ['1'], private: [] }
    });
    const prices = seq => ({ source: seq, prices: [], aliases: {}, remote: {}, currentDetail: {}, channelFeeds: [] });
    mock.reply = (path, seq) => Response.json(mock.replies[path]?.(seq) ?? extra[path] ?? {}, { headers: {
      'X-Config-Revision': 'form-' + seq, 'X-Config-Protection': 'scoped-v1', 'X-Config-Device': 'prices'
    } });
    const status = seq => ({ usage: { runs: 100 + seq }, cost: { ledgerCost: 99 },
      orchestrator: { mode: 'observe', model: 'fixture' }, onebot: { connected: false } });
    const stats = seq => ({
      totals: { runs: seq, cost: seq },
      unpriced: { calls: 1, models: [{ model: 'fixture', vendor: 'demo', calls: 1 }] }
    });
    mock.replies = { '/api/config': config, '/api/model-prices': prices, '/api/status': status, '/api/usage/stats': stats };
    const extra = {
      '/api/chats': { chats: [] }, '/api/providers': { providers: [] },
      '/api/incidents': { incidents: [] }, '/api/persona-templates': { templates: [] },
      '/api/plugins/pending-count': { count: 0 }, '/api/vision/results': { results: {} }
    };
    window.EventSource = class extends EventTarget {
      constructor() { super(); mock.ready = true; }
      close() {}
    };
    window.fetch = (url, options = {}) => {
      const target = new URL(url, window.location.href);
      const path = target.pathname;
      if ((options.method || 'GET') !== 'GET' || target.origin !== window.location.origin || !path.startsWith('/api/')) {
        mock.errors.push('unexpected request');
        throw Error('only local fixture GETs allowed');
      }
      if (path === '/api/model-prices') {
        const token = options.headers?.['x-config-revision'] || '';
        if (!/^form-[0-9]+$/.test(token)) throw Error('unsigned prices');
        return Promise.resolve(mock.reply(path, Number(token.slice(5))));
      }
      if (mock.batch && path !== '/api/plugins/pending-count') {
        const gate = Promise.withResolvers();
        mock.batch.push({ url, path, gate });
        return gate.promise;
      }
      return Promise.resolve(mock.reply(path, 0));
    };
  });
  await page.goto('/');
  await page.waitForFunction(() => window.usageTest.ready && !document.querySelector('#loading-overlay'));
  return rejected;
}

for (const width of [320, 390, 1280]) {
  test('用量回执按页、范围和顺序归属，轮询保留价格草稿 · ' + width, async ({ page, baseURL }) => {
    const rejected = await setup(page, baseURL, width);
    const result = await page.evaluate(async () => {
      const { state } = await import('/core/state.js');
      const { switchTab } = await import('/app.js');
      const { loadUsageView } = await import('/pages/usage.js');
      const fake = window.usageTest;
      const el = selector => document.querySelector(selector);
      const runs = () => el('#usage-page [data-field="runs"]')?.textContent;
      const check = (ok, reason) => { if (!ok) throw Error(reason); };
      // Capture only this synchronous fan-out. Resolve in any order even if the caller stopped waiting.
      function begin(seq, action = 'force', mode = action) {
        const batch = fake.batch = [];
        let done;
        try {
          if (action === 'enter') switchTab('usage');
          else if (action.startsWith('#')) el(action).click();
          else done = loadUsageView({ force: action === 'force' });
        } finally { fake.batch = null; }
        const token = state.usageLoadToken;
        const paths = mode === 'skip' ? [] : ['/api/usage/stats?range=' + state.usageRange, '/api/status'];
        if (mode !== 'skip' && mode !== 'poll') paths.push('/api/config');
        check(batch.map(r => r.url).sort().join() === paths.sort().join(), 'unexpected GET batch ' + seq);
        return async (fail = '') => {
          // The price request can only begin after this batch's config GET.
          for (const { path, gate } of batch) {
            gate.resolve(path === fail
              ? Response.json({ error: 'failure-' + seq }, { status: 503 })
              : fake.reply(path, seq));
          }
          // Click handlers don't return their promises. Flush all fetch / JSON microtasks.
          await done;
          await new Promise(resolve => window.setTimeout(resolve, 0));
          // JSON decoding a second GET may yield to a later browser task.
          if (mode !== 'skip' && mode !== 'poll' && state.tab === 'usage' && state.usageLoadToken === token) {
            while (state.usageView?.loading) await new Promise(resolve => window.setTimeout(resolve, 0));
          }
        };
      }
      function snapshot(seq, range, source, current = source) {
        const cache = state.usageLastData;
        check(runs() === String(seq) && state.usageStats.totals.runs === seq, 'visible stats ' + seq);
        check(cache.range === range && cache.stats.totals.runs === seq && cache.st.usage.runs === seq + 100, 'cache ' + seq);
        check(el('#usage-page [data-field="cost"]').textContent === '¥' + seq + '.00', 'historical cost ' + seq);
        check(el('#usage-page [data-range].btn-primary').dataset.range === range, 'active interval ' + seq);
        check(cache.prices.source === source && state.modelPrices.source === current, 'prices ' + seq);
        check(state.config.api.provider === 'provider-' + current, 'config ' + seq);
      }

      const first = begin(1, 'enter');
      await begin(0, 'poll', 'skip')();
      await first();
      snapshot(1, '7', 1);
      const older = begin(2, '#usage-refresh-btn');
      const across = begin(3, '#usage-page [data-range="all"]');
      await across();
      await older();
      snapshot(3, 'all', 3);
      const latePoll = begin(4, 'poll');
      await begin(5, '#usage-page [data-range="7"]')();
      await latePoll();
      snapshot(5, '7', 5);

      const card = el('#runs-card');
      el('#usage-page [data-price-model]').click();
      const input = el('#price-dialog-in');
      input.value = '3.75';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const slow = begin(6, 'poll');
      await begin(7, 'poll')();
      await slow();
      snapshot(7, '7', 5);
      check(el('#price-dialog').open && input.value === '3.75' && el('#runs-card') === card, 'price editor replaced');
      el('#price-dialog-cancel').click();

      const stale = begin(8, 'force');
      await switchTab('settings');
      const reenter = begin(9, 'enter');
      snapshot(7, '7', 5, 0);
      await stale();
      snapshot(7, '7', 5, 0);
      await begin(0, 'poll', 'skip')();
      await reenter();
      snapshot(9, '7', 9);

      const failure = begin(10, '#usage-page [data-range="all"]');
      await switchTab('settings');
      const untouched = el('#usage-page').innerHTML;
      await failure('/api/status');
      check(el('#usage-page').innerHTML === untouched, 'stale failure changed hidden usage');
      await begin(11, 'enter')('/api/status');
      check(el('#usage-page').textContent.includes('failure-11'), 'current failure missing');
      await begin(12, 'poll', 'force')();
      snapshot(12, 'all', 12);

      const outdated = begin(13, 'force');
      await switchTab('settings');
      const draft = el('#cfg-temperature');
      draft.value = '0.4';
      draft.dispatchEvent(new Event('input', { bubbles: true }));
      check(state.settingsDirty === true, 'settings not dirty');
      const { config, modelPrices, usageLastData, usageStats } = state;
      await outdated();
      check(state.config === config && state.modelPrices === modelPrices && config.api.provider === 'provider-0',
        'late data replaced settings objects');
      check(state.usageLastData === usageLastData && state.usageStats === usageStats, 'late data replaced cache');
      check(state.settingsDirty && draft.value === '0.4' && el('#cfg-temperature') === draft, 'lost settings draft');
      return fake.errors;
    });
    expect(result).toEqual([]);
    expect(rejected).toEqual([]);
  });
}
