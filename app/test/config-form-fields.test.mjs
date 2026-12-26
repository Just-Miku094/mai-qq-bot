import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareConfigPatch } from '../src/console/config/prepare-patch.js';

const options = { stableJson: JSON.stringify, getBoundServerHost: () => 'localhost' };

test('preparing a form never overwrites server-owned controls or changes the audit snapshot', () => {
  const current = {
    persona: { roleText: 'hello', changedAt: 100 },
    api: { acp: { args: ['saved'], env: { A: 'first', B: 'second' } } },
    mcp: { servers: [
      { id: 'a', args: ['value A'], env: { EXAMPLE: 'env A' } },
      { id: 'b', args: ['value B'], env: { EXAMPLE: 'env B' } }
    ] },
    webSearch: { providers: [{ id: 'a', apiKey: 'sample A' }, { id: 'b', apiKey: 'sample B' }] }
  };
  const original = structuredClone(current);
  const body = {
    server: { token: 'ignored', hasToken: true, port: 3210 },
    runtime: { paused: true }, modelReplacement: { cursor: 7 },
    persona: { roleText: 'hello', changedAt: 1 },
    api: { acp: { args: ['******'], env: { A: '******', B: '' } } },
    mcp: { __replace__: { servers: [
      { id: 'b', args: ['******'], env: { EXAMPLE: '******' } },
      { id: 'a', args: ['edited'], env: {} }
    ] } },
    webSearch: { providers: [{ id: 'b', hasApiKey: true }, { id: 'a', apiKey: 'new value' }] }
  };
  const { patch } = prepareConfigPatch(body, current, options);
  assert.deepEqual(current, original);
  assert.deepEqual(patch.server, { port: 3210 });
  assert.ok(!('runtime' in patch) && !('modelReplacement' in patch));
  assert.deepEqual(patch.persona, { roleText: 'hello' });
  assert.deepEqual(patch.api.acp, { args: ['saved'], env: { A: 'first', B: '' } });
  assert.deepEqual(patch.mcp.__replace__.servers, [
    { id: 'b', args: ['value B'], env: { EXAMPLE: 'env B' } },
    { id: 'a', args: ['edited'], env: {} }
  ]);
  assert.deepEqual(patch.webSearch.providers, [
    { id: 'b', apiKey: 'sample B' }, { id: 'a', apiKey: 'new value' }
  ]);
});

for (const [section, field] of [['api', 'extraBody'], ['api', 'thinkingParams'], ['imageGen', 'extraBody']]) {
  test(section + '.' + field + ' preserves masked values through nested array edits', () => {
    const current = { [section]: { [field]: { headers: [{ Authorization: 'saved' }], count: 1 } } };
    const body = { [section]: { __replace__: {
      [field]: { __replace__: { headers: [{ hasAuthorization: true }], count: 2 } }
    } } };
    const { patch } = prepareConfigPatch(body, current, options);
    assert.deepEqual(patch[section].__replace__[field].__replace__, {
      headers: [{ Authorization: 'saved' }], count: 2
    });
    assert.equal(current[section][field].count, 1);
  });
}
