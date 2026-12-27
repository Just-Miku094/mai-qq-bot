// Build disposable, isolated source trees. No writes to the application.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

process.umask(0o077);
const [, , src, dst] = process.argv;
assert(src && dst, 'Usage: node build.mjs <app> <new-output-directory>');
const source = fs.realpathSync(src);
const dest = path.join(fs.realpathSync(path.dirname(dst)), path.basename(dst));
assert(!dest.startsWith(source + path.sep) && source !== dest, 'Output must be outside app');
const input = path.join(source, 'src');
const regular = name => {
  const stat = fs.lstatSync(name);
  assert(stat.isDirectory() || stat.isFile(), 'Refusing non-regular input');
  return true;
};
regular(input);
const focus = 'src/living-memory/focus.js';
const raw = fs.readFileSync(path.join(source, focus), 'utf8');
const anchor = 'for (const card of ranked.slice(0, 12)) {';
assert.equal(raw.split(anchor).length, 2, 'Unrecognized focus source');
const hook = 'import { rerank } from \'./offline-rerank.mjs\';\n';
fs.mkdirSync(dest, {mode: 0o700});
for (const mode of ['baseline', 'entity', 'bm25']) {
  const base = path.join(dest, mode);
  fs.mkdirSync(base);
  for (const name of ['src', 'roles', 'package.json']) {
    fs.cpSync(path.join(source, name), path.join(base, name), {
      recursive: true, force: false, errorOnExist: true, filter: regular
    });
  }
  if (fs.existsSync(path.join(source, 'node_modules'))) {
    fs.symlinkSync(fs.realpathSync(path.join(source, 'node_modules')), path.join(base, 'node_modules'), 'dir');
  }
  if (mode === 'baseline') continue;
  const adapted = "for (const card of rerank(ranked.slice(0, 12), { mode: '" + mode +
    "', speakerRows, personal, groupTopic, query, text, minScore: cfg.livingMemory?.autoInjectMinScore })) {";
  fs.copyFileSync(new URL('./rerank.mjs', import.meta.url), path.join(base, 'src/living-memory/offline-rerank.mjs'),
    fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(path.join(base, focus), hook + raw.replace(anchor, adapted));
}
