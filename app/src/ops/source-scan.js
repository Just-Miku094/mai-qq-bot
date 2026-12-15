import path from 'node:path';
import { exists, findJsFiles, readFileNormalized } from './shared.js';

// ───────────────────────── 未定义调用扫描（原 scan-undefined-calls.py） ─────────────────────────

const SCAN_GLOBALS = new Set(`console Math JSON Object Array String Number Boolean Date Promise Set Map WeakMap WeakSet Buffer
process setTimeout clearTimeout setInterval clearInterval setImmediate queueMicrotask
parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent fetch URL URLSearchParams
structuredClone BigInt RegExp Error TypeError RangeError SyntaxError Symbol AbortController AbortSignal
TextEncoder TextDecoder atob btoa globalThis performance crypto
Int32Array Uint8Array SharedArrayBuffer ArrayBuffer
FormData Blob Headers Response Request
if for while switch catch return typeof function await new delete void in of do else try throw case instanceof
yield super this null true false async static get set import export default class const let var new`.split(/\s+/).filter(Boolean));

// 已知误报（解构参数 / 动态 import / 全局对象），仅列出逐个确认过的。
const KNOWN_IGNORE = [
  'Agent', 'Proxy', 'resolve', 'reject', 'task', 'fn', 'send', 'sleep', 'operation',
  'isRetryable', 'random', 'resolveAtName', 'resolveReply', 'normalizeBehaviorProfile',
  'getConfigFn', 'allowSource', 'fetchFn',
  // 可注入的实现（测试里传假实现）：WebSocketImpl=WebSocket 构造器；nowFn=时间函数；perChunk=逐片转写回调；
  // onProgress=重建索引的进度回调；fetchImpl/statfs/notify=health-check 的注入点（测试不打真实网络/磁盘；解构参数默认值超出扫描器识别范围）
  'WebSocketImpl', 'nowFn', 'perChunk', 'onProgress', 'fetchImpl', 'statfs', 'notify'
];

const REGEX_PRECEDERS = new Set([...'(,=:[!&|?{};+-*%<>~^', '\n', '']);

// 把注释/字符串/模板串/正则替换成空白，保留换行；正则字面量按"前一个有效字符不是值"判定。
function blankSource(src) {
  const out = [];
  const length = src.length;
  let i = 0;
  let last = '';
  const emit = (chunk) => { out.push(chunk); };
  while (i < length) {
    const char = src[i];
    const next = i + 1 < length ? src[i + 1] : '';
    if (char === '/' && next === '/') {
      const end = src.indexOf('\n', i);
      i = end < 0 ? length : end;
      continue;
    }
    if (char === '/' && next === '*') {
      let end = src.indexOf('*/', i + 2);
      end = end < 0 ? length : end + 2;
      let newlines = 0;
      for (let k = i; k < end; k += 1) if (src[k] === '\n') newlines += 1;
      emit('\n'.repeat(newlines));
      i = end;
      continue;
    }
    if (char === '/' && (REGEX_PRECEDERS.has(last) || /\breturn\s*$/.test(src.slice(Math.max(0, i - 24), i)))) {
      let j = i + 1;
      let inClass = false;
      while (j < length) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '/' && !inClass) { j += 1; break; }
        else if (src[j] === '\n') break;
        j += 1;
      }
      emit(' '.repeat(Math.max(0, j - i)));
      last = '/';
      i = j;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char;
      let j = i + 1;
      while (j < length) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === quote) { j += 1; break; }
        if (quote === '`' && src[j] === '$' && j + 1 < length && src[j + 1] === '{') {
          let depth = 1;
          j += 2;
          while (j < length && depth) {
            if (src[j] === '{') depth += 1;
            else if (src[j] === '}') depth -= 1;
            j += 1;
          }
          continue;
        }
        j += 1;
      }
      // 保留引号本身：否则 import ... from '...' 的引号也会被抹掉，import 解析会落空。
      if (j - i >= 2) emit(src[i] + src.slice(i + 1, j - 1).replace(/[^\n]/g, ' ') + src[j - 1]);
      else emit(' '.repeat(Math.max(0, j - i)));
      last = quote;
      i = j;
      continue;
    }
    emit(char);
    if (char.trim() !== '') last = char;
    i += 1;
  }
  return out.join('');
}

// 运维命令在没有开发依赖时也会运行。这里只识别绑定位置，不能把默认值里的
// 调用当声明，也不能让一个函数注入的回调屏蔽另一个函数里的同名错误。
function localBindings(src) {
  const tokens = [...src.matchAll(/[A-Za-z_$][\w$]*|=>|\.\.\.|[^\s]/g)];
  const at = (i) => tokens[i]?.[0];
  const offset = (i) => tokens[i]?.index ?? src.length;
  const stack = [];
  const pairs = new Map();
  const locals = new Map();
  const opening = new Set(['(', '[', '{']);
  const closing = new Set([')', ']', '}']);
  const identifier = /^[A-Za-z_$][\w$]*$/;
  for (let i = 0; i < tokens.length; i++) {
    if (opening.has(at(i))) stack.push(i);
    if (closing.has(at(i)) && stack.length) pairs.set(stack.pop(), i);
  }
  // 越过嵌套表达式，逗号只在当前层分隔参数或属性。
  function nextComma(i, end) {
    while (i < end && at(i) !== ',' && at(i) !== ';') i = (pairs.get(i) ?? i) + 1;
    return i;
  }
  function remember(name, from, to) {
    if (!locals.has(name)) locals.set(name, []);
    locals.get(name).push([offset(from), offset(to)]);
  }
  function collect(open, from, to) {
    const end = pairs.get(open);
    for (let i = open + 1; i < end; i = nextComma(i, end) + 1) {
      if (at(i) === ',') continue;
      let value = i;
      if (at(value) === '...') value++;
      if (at(open) === '{' && at(value + 1) === ':') value += 2;
      if (at(value) === '{' || at(value) === '[') collect(value, from, to);
      else if (identifier.test(at(value) || '')) remember(at(value), from, to);
    }
  }
  const blocks = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = at(i);
    if (token === '{') blocks.push(i);
    if (token === '}') blocks.pop();
    if (['const', 'let', 'var'].includes(token) && ['{', '['].includes(at(i + 1))) {
      const block = blocks.at(-1);
      collect(i + 1, block ?? 0, pairs.get(block) ?? tokens.length);
    }
    if (token === '=>' && identifier.test(at(i - 1) || '')) {
      const end = at(i + 1) === '{' ? pairs.get(i + 1) : nextComma(i + 1, tokens.length);
      remember(at(i - 1), i - 1, end);
    }
    if (token !== '(' || !pairs.has(i)) continue;
    const after = pairs.get(i) + 1;
    const arrow = at(after) === '=>';
    if (!arrow && (at(after) !== '{' || ['if', 'switch', 'while', 'for', 'with'].includes(at(i - 1)))) continue;
    if (!arrow && identifier.test(at(i - 1) || '')) remember(at(i - 1), i - 1, i);
    const body = arrow ? after + 1 : after;
    const end = at(body) === '{' ? pairs.get(body) : nextComma(body, tokens.length);
    if (end !== undefined) collect(i, i, end);
  }
  return (name, pos) => locals.get(name)?.some(([start, end]) => start <= pos && pos < end);
}

function declaredNames(src) {
  const names = new Set();
  for (const match of src.matchAll(/\b(?:function|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const match of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const match of src.matchAll(/\bimport\s+([\s\S]*?)\s+from\s*['"]/g)) {
    for (const identifier of match[1].matchAll(/[A-Za-z_$][\w$]*/g)) names.add(identifier[0]);
  }
  for (const match of src.matchAll(/^\s*import\s+([A-Za-z_$][\w$]*)\s+from/gm)) names.add(match[1]);
  return names;
}

function makeLineCounter(src) {
  const newlines = [];
  for (let i = 0; i < src.length; i += 1) if (src[i] === '\n') newlines.push(i);
  return (index) => {
    let low = 0;
    let high = newlines.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (newlines[mid] < index) low = mid + 1;
      else high = mid;
    }
    return low + 1;
  };
}

function scanSourceFile(file, ignore) {
  const src = blankSource(readFileNormalized(file));
  const declared = declaredNames(src);
  const isLocal = localBindings(src);
  const lineAt = makeLineCounter(src);
  const missing = new Map();
  for (const match of src.matchAll(/(?<![\w$.#])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = match[1];
    if (declared.has(name) || isLocal(name, match.index) || SCAN_GLOBALS.has(name) || ignore.has(name)) continue;
    if (!missing.has(name)) missing.set(name, lineAt(match.index));
  }
  return missing;
}

function scanDirectory(dir, ignore) {
  const lines = [];
  let total = 0;
  if (!exists(dir)) return { lines, total, files: 0 };
  // 递归（src/ 按领域分了子目录）：漏掉子目录会让这个门禁静默只扫一部分代码
  const files = findJsFiles(dir);
  for (const name of files) {
    const missing = scanSourceFile(name, ignore);
    if (missing.size === 0) continue;
    total += missing.size;
    const items = [...missing.entries()]
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
      .map(([key, line]) => `${key}(第${line}行)`);
    lines.push(`${path.relative(dir, name).split(path.sep).join('/')} → ${items.join(', ')}`);
  }
  return { lines, total, files: files.length };
}

export { KNOWN_IGNORE, scanDirectory };
