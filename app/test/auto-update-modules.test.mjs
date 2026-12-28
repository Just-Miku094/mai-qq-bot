import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { checkSource, checkInstallation, releaseTarget } from '../scripts/auto-update/policy.mjs';

test('updater modules are import-safe, small, reachable and acyclic', async () => {
  const dir = path.resolve(import.meta.dirname, '../scripts/auto-update');
  const files = fs.readdirSync(dir).filter(x => x.endsWith('.mjs')).map(n => path.join(dir, n));
  const entry = dir + '.mjs';
  const stack = new Set();
  const visited = new Set();
  function visit(file) {
    assert.ok(!stack.has(file), file);
    if (visited.has(file)) return;
    stack.add(file);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.trimEnd().split('\n').length <= (file === entry ? 250 : 500), file);
    for (const [, spec] of text.matchAll(/(?:from\s*|import\s*(?:\(\s*)?)['"](\.[^'"]+)['"]/g)) {
      const target = path.resolve(path.dirname(file), spec);
      if (target === entry || files.includes(target)) visit(target);
    }
    visited.add(file);
    stack.delete(file);
  }
  visit(entry);
  assert.deepEqual([...visited].sort(), [...files, entry].sort());
  const original = process.exitCode;
  const forbidden = () => assert.fail('import must not start an update');
  const save = new Map();
  try {
    for (const m of ['mkdirSync', 'writeFileSync', 'unlinkSync', 'rmSync', 'renameSync']) {
      save.set(m, fs[m]);
      fs[m] = forbidden;
    }
    for (const file of files) await import(pathToFileURL(file));
  } finally {
    for (const [m, fn] of save) fs[m] = fn;
  }
  assert.equal(process.exitCode, original);
});
test('only a selected release can enter checkout', () => {
  assert.equal(releaseTarget({ available: true, version: 'v3' }, 'v3'), '');
  assert.equal(releaseTarget({ reason: 'unknown-deployed', version: 'v3' }), 'v3');
  assert.equal(releaseTarget({ reason: 'compare-failed', version: 'v3' }), '');
  assert.throws(() => checkSource('local', 'main'));
  assert.throws(() => checkSource('https://github.com/example/repo.git', '../branch'));
  assert.throws(() => checkInstallation({service:'other'}, {service:'app'}));
});
