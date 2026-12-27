// Generate a separate window-veto ablation. Keep all other candidates frozen.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

process.umask(0o077);
const [, , src, dst] = process.argv;
assert(src && dst, 'Usage: node guard.mjs <baseline-directory> <new-directory>');
const source = fs.realpathSync(src);
const dest = path.join(fs.realpathSync(path.dirname(dst)), path.basename(dst));
assert(!dest.startsWith(source + path.sep) && dest !== source);
const regular = name => {
  const stat = fs.lstatSync(name);
  assert(stat.isDirectory() || stat.isFile());
  return true;
};
const root = 'src/living-memory';
const read = file => fs.readFileSync(path.join(source, root, file), 'utf8');
const change = (raw, anchor, replacement) => {
  assert.equal(raw.split(anchor).length, 2, 'Source drift');
  return raw.replace(anchor, () => replacement);
};
const candidates = '    return { entries: entries.slice(0, maxItems + recentCount), vectorError, mode, ...(hit ? { evidence } : {}) };';
const code = {
  'evidence.js': "import { blocked } from './offline-guard.mjs';\n" + change(read('evidence.js'),
    'const readRows = at => sourceRows(',
    'const readRows = at => blocked(messageStore, chatKey, q, at) ? [] : sourceRows('),
  'focus.js': "import { allowed } from './offline-guard.mjs';\n" + change(read('focus.js'),
    '        const sources = speakerRows(card);',
    '        if (!allowed(card, messageStore, chatKey, [q])) continue;\n        const sources = speakerRows(card);'),
  'runtime.js': "import { allowed } from './offline-guard.mjs';\n" + change(read('runtime.js'),
    '        focus,\n        corroborate, scopeKeys:',
    '        focus,\n' +
    '        permitted: card => allowed(card.retrieval?.summaryOnly ? service.store.getMemory(card.id) : card,\n' +
    '          messageStore, chatKey, evidenceTrigger ? [evidenceTrigger] : triggerEntries),\n' +
    '        corroborate, scopeKeys:'),
  'service.js': change(change(read('service.js'),
    'async recall({ scopeKeys, query,',
    'async recall({ permitted = null, scopeKeys, query,'), candidates,
    '    if (permitted) entries = entries.filter(permitted);\n' +
    '    const visible = entries.slice(0, maxItems + recentCount);\n' +
    '    const hasEvidence = hit && visible.some(row => row.id === hit.id);\n' +
    '    return { entries: visible, vectorError, mode, ...(hasEvidence ? { evidence } : {}) };')
};
assert(!fs.existsSync(path.join(source, root, 'offline-rerank.mjs')));
fs.mkdirSync(dest, {mode: 0o700});
for (const name of ['src', 'roles', 'package.json']) {
  fs.cpSync(path.join(source, name), path.join(dest, name), {
    recursive: true, force: false, errorOnExist: true, filter: regular
  });
}
if (fs.existsSync(path.join(source, 'node_modules'))) {
  fs.symlinkSync(fs.realpathSync(path.join(source, 'node_modules')), path.join(dest, 'node_modules'), 'dir');
}
fs.copyFileSync(new URL('./window.mjs', import.meta.url), path.join(dest, root, 'offline-guard.mjs'),
  fs.constants.COPYFILE_EXCL);
for (const [name, text] of Object.entries(code)) fs.writeFileSync(path.join(dest, root, name), text);
