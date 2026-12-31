/* global window, document, EventTarget, Response */
import { test, expect } from '@playwright/test';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block', reducedMotion: 'reduce' });

for (const width of [320, 390, 1280]) {
  test('备份完整校验与恢复双确认 / ' + width, async ({ page, baseURL }) => {
    const origin = new URL(baseURL).origin;
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(origin).hostname);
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
      const mock = window.backupTest = { calls: [], ready: false, mode: 'old', errors: [] };
      const file = { name: 'fixture.tar.gz.enc', sourceToken: 'a'.repeat(64), bytes: 1024, mtime: 100 };
      const marker = 'SYNTHETIC_UNTRUSTED';
      const fixture = {
        '/api/config': { api: { provider: 'demo', model: 'fixture', costGuideDismissed: true },
          ui: { refreshMs: 60000 }, allow: { groups: ['1'], private: [] } },
        '/api/status': { usage: {}, orchestrator: { mode: 'observe', model: 'fixture' }, onebot: { connected: false } },
        '/api/integrations/status': { services: [] }, '/api/auto-update/status': { enabled: false, status: 'disabled' },
        '/api/plugins/pending-count': { count: 0 }, '/api/vision/results': { results: {} },
        '/api/persona-templates': { templates: [] }, '/api/providers': { providers: [] },
        '/api/group-policy': { rows: [] }, '/api/chats': { chats: [] }, '/api/incidents': { incidents: [] }
      };
      window.EventSource = class extends EventTarget {
        constructor() { super(); mock.ready = true; }
        close() {}
      };
      window.fetch = async (url, opts = {}) => {
        const target = new URL(url, window.location.href);
        const api = target.pathname;
        if (target.origin !== window.location.origin || !api.startsWith('/api/')) throw Error('non-local request');
        if ((opts.method || 'GET') === 'GET') {
          if (api === '/api/backup/status') return Response.json({
            ok: true, files: [file], dir: 'fixture', keyExists: true,
            verification: mock.mode === 'old' ? undefined : 'full-v1', keyFileRequired: mock.mode === 'environment'
          });
          return Response.json(fixture[api] || {});
        }
        const body = JSON.parse(opts.body);
        if (opts.method !== 'POST' || !['/api/backup/verify', '/api/backup/restore'].includes(api)
          || body.file !== file.name || body.sourceToken !== file.sourceToken) {
          mock.errors.push('invalid request');
          throw Error('invalid request');
        }
        mock.calls.push([api, body.confirm === true]);
        if (api === '/api/backup/restore') return Response.json({ ok: true, status: 'queued', note: marker }, { status: 202 });
        if (mock.mode === 'error') return Response.json({ ok: false, code: 'schema', error: marker }, { status: 500 });
        if (mock.mode === 'slow') {
          const wait = Promise.withResolvers();
          mock.release = wait.resolve;
          await wait.promise;
        }
        return Response.json({ ok: true, verification: 'full-v1', count: 2, entries: 9, output: marker });
      };
    });
    await page.goto('/');
    await page.waitForFunction(() => window.backupTest.ready && !document.querySelector('#loading-overlay'));
    await page.evaluate(async () => (await import('/app.js')).switchTab('control'));
    const b = page.locator('#control-backup-status');
    const out = page.locator('#control-backup-output');
    const verify = b.locator('[data-backup-verify]');
    const restore = b.locator('[data-backup-restore]');
    const accept = page.locator('.model-modal-overlay:not(.closing) [data-confirm-accept]').last();
    const cancel = page.locator('.model-modal-overlay:not(.closing) [data-confirm-cancel]').last();
    const mode = next => page.evaluate(value => { window.backupTest.mode = value; }, next);
    const refresh = () => page.locator('#control-backup-refresh').click();
    await expect(b).toContainText('等待服务支持完整校验');
    await expect(verify).toHaveCount(0);
    await page.locator('#control-backup-run').click();
    await expect(out).toContainText('等待');
    await mode('environment');
    await refresh();
    await restore.click();
    await expect(out).toContainText('密钥文件');
    await mode('error');
    await refresh();
    await verify.click();
    await expect(out).toContainText('业务表');
    await mode('slow');
    await verify.click();
    await expect(verify).toBeDisabled();
    await mode('ok');
    await refresh();
    await expect(verify).toBeEnabled();
    await page.evaluate(() => window.backupTest.release());
    await expect(out).toHaveText('');
    await verify.click();
    await expect(out).toContainText('9 个条目和 2 个数据库');
    await restore.click();
    await cancel.click();
    await restore.click();
    await accept.click();
    await cancel.click();
    expect(await page.evaluate(() => window.backupTest.calls.length)).toBe(3);
    await restore.click();
    await accept.click();
    await accept.click();
    await expect(out).toContainText('恢复已排队');
    await expect(page.locator('body')).not.toContainText('SYNTHETIC_UNTRUSTED');
    const result = await page.evaluate(() => ({ calls: window.backupTest.calls, errors: window.backupTest.errors }));
    expect(result.calls).toEqual([['/api/backup/verify', false], ['/api/backup/verify', false],
      ['/api/backup/verify', false], ['/api/backup/restore', true]]);
    expect(result.errors).toEqual([]);
    expect(rejected).toEqual([]);
  });
}
