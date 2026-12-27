// Offline sample freezer. Never send message text, identifiers, hashes or row
// level results to stdout. No model, transport or production store constructor.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const day = 86400000;
const validTime = t => Number.isSafeInteger(t) && t > 0;
const compact = s => String(s || '').replace(/\s+/gu, ' ').trim();
const fold = s => compact(s).normalize('NFKC').toLowerCase();
const mark = s => fold(s).replace(/@\S+/gu, '').replace(/[\p{N}]+/gu, '#').replace(/[^\p{L}#]/gu, '');
const increment = (obj, name) => { obj[name] = (obj[name] || 0) + 1; };
function check(ok) { if (!ok) throw new Error('freeze invariant'); }
function directory(p) {
  check(path.isAbsolute(p) && fs.realpathSync(p) === p && fs.statSync(p).isDirectory());
  return p;
}
function privateFile(file) {
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 && !(stat.mode & 0o077));
  return file;
}
function readOnly(file) {
  const db = new DatabaseSync(privateFile(file), { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;');
  check(db.prepare('PRAGMA quick_check').get().quick_check === 'ok');
  return db;
}
function finish(db) {
  check(db.prepare('SELECT total_changes() n').get().n === 0);
  db.close();
}

// A normalized containment or Dice hit counts as a near duplicate. Number-only
// edits and punctuation / whitespace variants intentionally share a key.
export function near(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const n = Math.min(a.length, b.length);
  if (n >= 4 && (a.includes(b) || b.includes(a))) return true;
  if (n < 4 || n / Math.max(a.length, b.length) < 0.65) return false;
  const chars = x => new Set(Array.from({ length: x.length - 1 }, (_, i) => x.slice(i, i + 2)));
  const x = chars(a), y = chars(b);
  return 2 * [...x].filter(t => y.has(t)).length / (x.size + y.size) >= 0.76;
}

const asks = /[?？]|还记得|你记得|记不记得|上次|上回|之前|以前|昨天|前天|当时|那次|那个|后来|这件事|那个事|来着|提过|说过|听过|聊过|问过|多少|叫什么|怎么样|什么|为何|为什么|怎么|谁|哪[里儿个]|了吗|对吗|能不能|有没有|[吗呢嘛][!！。~～]*$/u;
const refer = /还记得|你记得|记不记得|上次|上回|之前|以前|昨天|前天|当时|那次|那个|后来|这件事|那个事|来着|提过|说过|听过|聊过|问过/u;
const omit = /^(?:什么|这个|那个|这里|知道|真的|好像|就是|我说|之前|说的|怎么|没有|是不是|我记得|你记得|有没有|为什么|那时候|后面|之前的|不记得|我感觉|我觉得|记得|有没有|好不好|能不能|你知道|机器人|要不要|一样|可以|不知道|这么|这不是)$/u;
const terms = s => (fold(s).replace(/@\S+/gu, ' ').match(/[\p{Script=Han}]+|[a-z][a-z0-9_-]+/gu) || [])
  .flatMap(w => /^[a-z]/.test(w) ? [w] : Array.from({ length: Math.max(0, w.length - 1) }, (_, i) => w.slice(i, i+2)))
  .filter(w => !omit.test(w) && !/^(.)(\1)+$/u.test(w));

// A snippet has to exist verbatim both in the card and an authored message.
// Separately match a query to the *authored message*, never generate a query
// from a card. Word overlap is a weak relevance label even if identity is clear.
function anchors(card, row) {
  const body = [card.summary, card.content, ...card.keyFacts];
  const result = new Set();
  for (const word of row.own.replace(/@\S+/gu, ' ').match(/[\p{Script=Han}]{3,}|[a-z][a-z0-9_-]{2,}/giu) || []) {
    for (let i = 0; i < word.length-2; i++) {
      for (let len = Math.min(16, word.length-i); len >= 3; len--) {
        const x = word.slice(i,i+len);
        if (/[a-z]/i.test(word) && len !== word.length) continue;
        if (omit.test(x) || !terms(x).length || row.senderName.includes(x) || !body.some(s => s.includes(x))) continue;
        if (![...result].some(y => y.includes(x))) result.add(x);
        break;
      }
    }
  }
  return [...result].sort((a,b) => b.length-a.length).slice(0,8);
}

function loadCards(db, excluded, rowsByChat, allowed, metrics, cfg, safeRecallText) {
  const cards = db.prepare("SELECT * FROM memories WHERE status='active' AND archived_at=0 ORDER BY updated_at DESC, id").all();
  const latest = db.prepare('SELECT created_at,snapshot_json FROM memory_versions WHERE memory_id=? ORDER BY version DESC LIMIT 1');
  const turn = db.prepare('SELECT scope_key,created_at,payload_json FROM turns WHERE id=?');
  const accepted = [];
  for (const r of cards) {
    if (!allowed(r.scope_key)) continue;
    const v = latest.get(r.id);
    if (!v) continue;
    const card = JSON.parse(v.snapshot_json);
    const at = card?.source?.createdAt;
    const stamp = Math.max(r.created_at,r.updated_at,v.created_at);
    if (card?.status !== 'active' || card.scopeKey !== r.scope_key || card.id !== r.id ||
      card.summary !== r.summary || card.content !== r.content || !Array.isArray(card.keyFacts) ||
      !Array.isArray(card.participants) || !validTime(at) || !validTime(stamp) ||
      at > r.created_at || excluded(at) || excluded(stamp) ||
      card.createdAt !== r.created_at || card.expiresAt !== r.expires_at ||
      ['tags','topics','keyFacts','participants','source','entities','relations'].some(k =>
        JSON.stringify(card[k]) !== r[(k === 'keyFacts' ? 'key_facts' : k) + '_json'])) continue;
    const ids = card.source.turnIds;
    if (!Array.isArray(ids) || !ids.length) continue;
    const sources = ids.map(id => turn.get(id));
    const known = sources.filter(Boolean);
    if (known.some(t => t.scope_key !== r.scope_key || !validTime(t.created_at) || t.created_at > at || excluded(t.created_at))) continue;
    const lines = known.flatMap(t => JSON.parse(t.payload_json).lines);
    if (lines.some(l => !validTime(l.ts) || l.ts > at || excluded(l.ts))) continue;
    const complete = known.length === ids.length;
    if (complete) metrics.fullTraceCards++;
    const participants = card.participants.filter(x => x && x !== '机器人');
    const matches = [], witnessed = [];
    if (participants.length === 1) {
      const group = (rowsByChat.get(r.scope_key) || []).filter(x => !x.self && x.senderName === participants[0] &&
        x.ts >= at - 1800000 && x.ts <= at);
      if (new Set(group.map(x => x.senderId)).size === 1) {
        for (const row of group.filter(x => x.safe && !x.reply).slice(-40)) {
          witnessed.push(row);
          if (![card.summary,card.content,...card.keyFacts].every(t=>typeof t==='string' && safeRecallText(t,cfg))) continue;
          const snippets = anchors(card,row);
          if (!snippets.length) continue;
          const traced = lines.some(l => l.role === 'user' && l.ts === row.ts && l.senderId === row.senderId &&
            l.senderName === row.senderName && l.text === compact(row.text));
          if (complete && !traced) continue;
          matches.push({ row, snippets, traced });
        }
      } else if (group.length) metrics.ambiguousCards++;
    }
    accepted.push({ ...card, at, stamp, matches, witnessed });
  }
  return accepted;
}

function makeCase(q, history, pool, split, metrics) {
  const before = r => r.id < q.id && r.ts < q.ts;
  const past = history.filter(before);
  const recent = [];
  for (const row of past.slice(-3).reverse()) {
    if (!row.safe || row.reply || q.ts-row.ts > 1800000) break;
    recent.unshift(row);
  }
  const context = recent.map(({id,ts,text,self,senderId,senderName}) =>
    ({id,ts,text,self,senderId,senderName,sameSpeaker:!self && senderId === q.senderId}));
  const prior = recent.findLast(r => !r.self && r.senderId === q.senderId);
  const query = fold(q.own);
  const usePrior = refer.test(query) && prior;
  const words = new Set(terms(q.own));
  const prevWords = usePrior ? new Set(terms(prior.own)) : new Set();
  const candidates = [];
  const quote = q.reply && past.filter(r => r.mid === q.reply.messageId);
  if (q.reply && (quote.length !== 1 || !quote[0].safe || quote[0].reply ||
    quote[0].senderId !== q.reply.senderId || quote[0].text !== q.reply.text ||
    quote[0].self !== Boolean(q.reply.self))) {
    metrics.rejectedQuote++;
    return;
  }

  if (!pool.some(c=>c.witnessed.some(before))) {
    metrics.noSource++;
    return;
  }
  const common = {split,kind:q.chatKey.startsWith('group:')?'group':'private',chatKey:q.chatKey,
    id:q.id,mid:q.mid,ts:q.ts,senderId:q.senderId,senderName:q.senderName,
    text:q.text,reply:q.reply,mentionsSelf:q.mentionsSelf,eventKind:'message',self:false,context,
    pool:pool.map(c=>c.id)};
  const features = [];
  if (q.mentionsSelf || q.reply?.self) features.push('addressed');
  if (refer.test(query)) features.push('followup');
  if (recent.some(x => x.senderId !== q.senderId && !x.self)) features.push('interruption');
  if (/[0-9一二三四五六七八九十百千万]/u.test(query)) features.push('numericForm');
  if (/《[^》]+》|[a-z]{2,}/.test(query)) features.push('titleOrLatin');
  if (pool.some(c=>c.matches.some(({row})=>before(row) && row.senderId===q.senderId && row.senderName===q.senderName))) {
    features.push('sameSpeakerEvidence');
  }
  const keys = [mark(q.own),...recent.map(r=>mark(r.own)),...(quote ? [mark(quote[0].own)] : [])].filter(Boolean);
  if (!mark(q.own)) return;
  const unlabelled = { ...common, features, keys, label:'unlabeled', expected:[], anchors:[], sourceId:null };
  if (quote && !quote[0].self && quote[0].senderId !== q.senderId) return unlabelled;
  for (const card of pool) {
    for (const match of card.matches) {
      const {row:r, snippets, traced} = match;
      if (r.senderId !== q.senderId || r.senderName !== q.senderName || !before(r) ||
        q.ts-r.ts < 600000 || near(mark(q.own),mark(r.own))) continue;
      const direct = quote?.[0] === r;
      const source = new Set(terms(r.own));
      const overlap = set => [...set].filter(w => source.has(w));
      const strong = set => {
        const common = overlap(set);
        return common.length >= 2 || common.some(w => w.length >= 3);
      };
      const fromContext = !strong(words) && usePrior && prior.ts > card.stamp && strong(prevWords);
      if (!direct && !strong(words) && !fromContext) continue;
      const eligible = snippets.filter(s => !query.includes(fold(s)) &&
        !context.some(x => fold(x.text).includes(fold(s))));
      const rank = direct ? (traced ? 4:3) : (traced ? 2:1);
      candidates.push({card, r, snippets:eligible, rank, direct, traced, fromContext});
    }
  }
  if (!candidates.length) return unlabelled;
  candidates.sort((a,b) => b.rank-a.rank || b.r.ts-a.r.ts);
  const chosen = candidates[0];
  if (candidates.some(x => x.card.id !== chosen.card.id && x.rank === chosen.rank)) {
    metrics.ambiguousQueries++;
    return unlabelled;
  }
  const {card, r, snippets, direct, traced, fromContext} = chosen;
  if (direct) features.push('directQuote');
  if (traced) features.push('sourceTurn');
  if (fromContext) features.push('crossTurn');
  if (q.ts-r.ts >= day) features.push('olderDay');
  return {...common, label:direct && traced ? 'reply':'weak', features, anchors:snippets,
    sourceId:r.id, expected:[card.id],keys:[...keys,mark(r.own),mark(card.summary)]};
}

function splitRows(rows, cards, ts, scopeSizes, metrics) {
  const first = Math.min(...cards.map(c => c.createdAt));
  const cut = ts-first < 28*day ? Math.floor((first+ts)/2) : ts-14*day;
  check(validTime(cut) && cut < ts);
  const splitOf = new Map();
  for (const kind of ['group','private']) {
    const all = [...scopeSizes].filter(([k])=>k.startsWith(kind+':'))
      .sort(([k,n],[j,m])=>m-n || k.localeCompare(j,'en'));
    all.forEach(([k],i)=>splitOf.set(k,i%2===0?'holdout':'dev'));
  }
  const candidate = {dev:[],holdout:[]};
  for (const [key, group] of rows) {
    const split = splitOf.get(key);
    if (!split) continue;
    const scope = cards.filter(c=>c.scopeKey === key);
    for (const q of group) {
      if (!q.safe || q.self || (q.ts < cut ? 'dev':'holdout') !== split || !asks.test(q.own) || q.own.length>600) continue;
      const pool = scope.filter(c => c.stamp < q.ts && (!c.expiresAt || c.expiresAt > q.ts));
      if (!pool.length) continue;
      metrics.questionPool[split]++;
      const item = makeCase(q,group,pool,split,metrics);
      if (item) candidate[split].push(item);
    }
  }
  const accepted = [];
  for (const split of ['dev','holdout']) {
    const weight = {reply:2,weak:1,unlabeled:0};
    candidate[split].sort((a,b)=>weight[b.label]-weight[a.label] || a.ts-b.ts || a.id-b.id);
    for (const x of candidate[split]) {
      if (split==='holdout' && accepted.some(y=>y.split!==split && (x.senderId===y.senderId || x.chatKey===y.chatKey ||
        x.keys.some(a=>y.keys.some(b=>near(a,b)))))) {
        metrics.crossOverlap++; continue;
      }
      if (accepted.some(y=>y.split===split && (near(x.keys[0],y.keys[0]) ||
        y.expected.some(k=>x.expected.includes(k))))) {
        metrics.repeat++; continue;
      }
      check(x.context.every(r => r.ts < x.ts && r.id < x.id));
      check(x.expected.every(k => x.pool.includes(k)));
      accepted.push(x);
      const count = (x.label==='unlabeled'? metrics.unlabeled : metrics.kept)[split][x.kind];
      increment(count,x.label);
      if (x.anchors.length) increment(count,'withAnchors');
      for (const feature of x.features) increment(count,feature);
    }
  }
  for (const x of accepted.filter(c=>c.split==='holdout')) {
    for (const y of accepted.filter(c=>c.split==='dev')) {
      check(x.chatKey!==y.chatKey && x.senderId!==y.senderId && x.ts>y.ts);
      check(!x.keys.some(a=>y.keys.some(b=>near(a,b))));
    }
  }
  return accepted.map(({keys,...item})=>item);
}

async function run() {
  process.umask(0o077);
  check(process.argv.length === 5);
  const [app, policy, target] = process.argv.slice(2).map(directory);
  const stat = fs.statSync(target);
  check(stat.uid === process.getuid() && !(stat.mode & 0o077) && target !== policy && target !== app);
  const src = name => import(pathToFileURL(path.join(app,'src',name+'.js')));
  const { readHistoryExclusions,isExcludedHistoryTime } = await src('core/history-exclusions');
  const { authoredMessageText } = await src('core/util');
  const { safeRecallText } = await src('living-memory/focus');
  const { livingMemoryScopeAllowed } = await src('living-memory/config');
  const cfg = JSON.parse(fs.readFileSync(privateFile(path.join(policy,'config.json')),'utf8'));
  privateFile(path.join(policy,'history-exclusions.json'));
  const ranges = readHistoryExclusions(policy);
  check(ranges && cfg.livingMemory && cfg.store);
  const excluded = t => !validTime(t) || isExcludedHistoryTime(ranges,t);
  const allowed = key => /^(?:group|private):[1-9]\d*$/.test(key) && livingMemoryScopeAllowed(cfg.livingMemory,key);
  const messages = readOnly(path.join(target,'messages.sqlite'));
  const memory = readOnly(path.join(target,'living-memory.sqlite'));
  const metrics = {questionPool:{dev:0,holdout:0},kept:{dev:{group:{},private:{}},holdout:{group:{},private:{}}},
    unlabeled:{dev:{group:{},private:{}},holdout:{group:{},private:{}}},noSource:0,
    retainedCards:{group:0,private:0},visibleCards:{group:0,private:0},fullTraceCards:0,ambiguousCards:0,
    ambiguousQueries:0,rejectedQuote:0,repeat:0,crossOverlap:0};
  const latest = messages.prepare('SELECT max(ts) t FROM messages').get().t;
  check(validTime(latest));
  const scopeSizes = new Map();
  for (const {scope_key:k,expires_at:t} of memory.prepare("SELECT scope_key,expires_at FROM memories WHERE status='active'").iterate()) {
    const kind = /^(group|private):\d+$/.exec(k)?.[1];
    if (!kind) continue;
    metrics.retainedCards[kind]++;
    if (allowed(k) && (!t || t>latest)) {
      scopeSizes.set(k,1+(scopeSizes.get(k)||0));
      metrics.visibleCards[kind]++;
    }
  }
  const rows = new Map();
  for (const m of messages.prepare('SELECT chat_key,id,mid,ts,sender_id,sender_name,text,self,mentions_self,reply,state,event_kind FROM messages ORDER BY chat_key,id').iterate()) {
    const chatKey = m.chat_key;
    if (!scopeSizes.has(chatKey)) continue;
    const reply = m.reply ? JSON.parse(m.reply):null;
    const own = authoredMessageText({text:m.text,reply});
    const self = Boolean(m.self), senderId=String(m.sender_id||''), senderName=String(m.sender_name||'');
    const safe = m.state==='acked' && m.event_kind==='message' && !excluded(m.ts) &&
      /^-?\d+$/.test(m.mid) && (self || (/^[1-9]\d*$/.test(senderId) && senderName.trim() && senderName!=='机器人')) &&
      (self || !chatKey.startsWith('private:') || chatKey === 'private:'+senderId) &&
      !cfg.blocklist?.[chatKey.slice(6)]?.map(String).includes(senderId) &&
      typeof m.text === 'string' && m.text.length <= 1800 && safeRecallText(own,cfg) && !/合并转发|\[系统|\[图片|\[文件|\[视频|\[语音/.test(own);
    if (!rows.has(chatKey)) rows.set(chatKey,[]);
    rows.get(chatKey).push({chatKey,id:m.id,mid:String(m.mid),senderId,senderName,ts:m.ts,text:m.text,reply,self,
      mentionsSelf:Boolean(m.mentions_self),own,safe});
  }
  const cards = loadCards(memory,excluded,rows,allowed,metrics,cfg,safeRecallText);
  metrics.timestampedCards = cards.length;
  metrics.matchableCards = cards.filter(c=>c.matches.length).length;
  const selected = splitRows(rows,cards,latest,scopeSizes,metrics);
  const cases = selected.filter(x=>x.label!=='unlabeled');
  const unlabeled = selected.filter(x=>x.label==='unlabeled');
  finish(messages);
  finish(memory);
  for (const [name, data] of [['cases.json',cases],['unlabeled.json',unlabeled], ['aggregate.json',metrics]]) {
    fs.writeFileSync(path.join(target,name),JSON.stringify(data)+'\n',{flag:'wx',mode:0o600});
  }
  console.log(JSON.stringify(metrics));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(() => { console.error('Freeze failed. Check isolated input, policy and schema.'); process.exitCode=1; });
}
