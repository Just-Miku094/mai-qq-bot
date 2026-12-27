"""Read-only cross-check of a local freeze; no source strings in the output."""
import json
import os
import re
import sqlite3
import sys
import unicodedata
from contextlib import closing
from pathlib import Path


def check(ok):
    if not ok:
        raise ValueError('Freeze invariant')


def compact(text):
    return ' '.join(text.split())


def mark(text):
    data = unicodedata.normalize('NFKC', compact(text)).lower()
    data = re.sub(r'@\S+', '', data)
    data = re.sub(r'\d+', '#', data)
    return ''.join(x for x in data if x == '#' or x.isalpha())


def overlap(left, right):
    if not left or not right:
        return False
    if left == right:
        return True
    if min(len(left), len(right)) < 4:
        return False
    if left in right or right in left:
        return True
    if min(len(left), len(right)) / max(len(left),len(right)) < 0.65:
        return False
    a = set(zip(left, left[1:]))
    b = set(zip(right, right[1:]))
    return 2 * len(a & b) / (len(a) + len(b)) >= 0.76


def validated(path):
    s = path.stat()
    check(path.is_file() and not path.is_symlink() and s.st_nlink == 1)
    check(s.st_uid == os.getuid() and not s.st_mode & 0o077)
    return path


def open_db(p):
    db = sqlite3.connect(validated(p).as_uri() + '?mode=ro&immutable=1', uri=True)
    db.execute('PRAGMA query_only=ON')
    db.execute('PRAGMA temp_store=MEMORY')
    db.row_factory = sqlite3.Row
    check(db.execute('PRAGMA quick_check').fetchone()[0] == 'ok')
    return db


def read(d, file):
    return json.loads(validated(d / file).read_text('utf-8'))


def audit(d, messages, memory):
    cases = read(d, 'cases.json')
    unlabelled = read(d, 'unlabeled.json')
    aggregate = read(d, 'aggregate.json')
    check(all(x['label'] in ('weak', 'reply') for x in cases))
    check(all(x['label'] == 'unlabeled' and not x['anchors'] and not x['expected'] and
              x['sourceId'] is None for x in unlabelled))
    cards = {r['id']:r for r in memory.execute("SELECT * FROM memories WHERE status='active'")}
    versions = {r['memory_id']:r for r in memory.execute('SELECT * FROM memory_versions ORDER BY version')}
    last = messages.execute('SELECT max(ts) FROM messages').fetchone()[0]
    day = 86400000
    observed = dict(dev=[], holdout=[])
    checked = set()
    pools = 0
    anchors = 0
    actors = set()
    chat_keys = set()

    for x in cases + unlabelled:
        split, key, index, user = x['split'], x['chatKey'], x['id'], x['senderId']
        check((key, index) not in checked)
        checked.add((key,index))
        def row(local_id):
            m = messages.execute('SELECT * FROM messages WHERE chat_key=? AND id=?', (key, local_id)).fetchone()
            check(m and m['state'] == 'acked' and m['event_kind'] == 'message')
            return m
        q = row(index)
        check(not q['self'] and x['ts'] == q['ts'] and x['text'] == q['text'])
        check(user == q['sender_id'] and x['senderName'] == q['sender_name'])
        check(x['mid'] == q['mid'] and (json.loads(q['reply']) if q['reply'] else None) == x['reply'])
        check(len(x['pool']) == len(set(x['pool'])) > 0 and set(x['expected']).issubset(x['pool']))
        for cid in x['pool']:
            card = cards[cid]
            check(card['scope_key'] == key and not card['archived_at'])
            check(not card['expires_at'] or q['ts'] < card['expires_at'])
            stamp = json.loads(card['source_json'])['createdAt']
            check(0 < stamp <= card['created_at'] <= card['updated_at'] < q['ts'])
            check(0 < versions[cid]['created_at'] < q['ts'])
            pools += 1
        prior = x['context']
        ids = [item['id'] for item in prior]
        check(len(prior) <= 3 and ids == sorted(set(ids)))
        for item in prior:
            r = row(item['id'])
            check(item['text'] == r['text'] and item['senderId'] == r['sender_id'])
            check(item['ts'] == r['ts'] < q['ts'] and item['id'] < index)
        own = re.sub(r'^\[引用[^\]]*\]', '', q['text'])
        normalized = [mark(own)] + [mark(r['text']) for r in prior]
        if x['reply']:
            original = messages.execute("SELECT * FROM messages WHERE chat_key=? AND mid=?", (
                key, x['reply']['messageId'])).fetchall()
            check(len(original) == 1)
            ref = row(original[0]['id'])
            check(ref['id'] < index and ref['ts'] < q['ts'] and ref['text'] == x['reply']['text'])
            normalized.append(mark(ref['text']))
        if x['label'] != 'unlabeled':
            actors.add(user)
            chat_keys.add(key)
            check(len(x['expected']) == 1)
            source = row(x['sourceId'])
            card = cards[x['expected'][0]]
            trace = json.loads(card['source_json'])
            t = trace['createdAt']
            check(source['id'] < index and not source['self'] and not source['reply'])
            check(t - 1800000 <= source['ts'] <= t and q['ts'] - source['ts'] >= 600000)
            check(source['sender_id'] == user and source['sender_name'] == q['sender_name'])
            check([p for p in json.loads(card['participants_json']) if p and p != '机器人'] == [q['sender_name']])
            ambiguous = messages.execute(
                'SELECT 1 FROM messages WHERE chat_key=? AND sender_name=? AND NOT self '
                'AND sender_id IS NOT ? AND ts BETWEEN ? AND ? LIMIT 1',
                (key, q['sender_name'], user, t - 1800000, t)).fetchone()
            check(not ambiguous)
            if 'sourceTurn' in x['features'] or x['label'] == 'reply':
                source_lines = []
                for turn_id in trace['turnIds']:
                    rec = memory.execute('SELECT * FROM turns WHERE id=? AND scope_key=? AND created_at<=?',
                                         (turn_id, key, t)).fetchone()
                    if rec:
                        source_lines.extend(json.loads(rec['payload_json'])['lines'])
                check(any(line['role']=='user' and line['senderId']==user and line['ts']==source['ts'] and
                          line['senderName']==q['sender_name'] and compact(source['text'])==line['text']
                          for line in source_lines))
            if x['label'] == 'reply':
                check(x['reply'] and x['reply']['messageId'] == source['mid'])
            details = [card['summary'], card['content']] + json.loads(card['key_facts_json'])
            for anchor in x['anchors']:
                check(anchor in source['text'] and any(anchor in field for field in details))
                check(anchor not in own and not any(anchor in r['text'] for r in prior))
                anchors += 1
            normalized.extend([mark(source['text']), mark(card['summary'])])
        observed[split].append((x, normalized))

    for a, ta in observed['dev']:
        for b, tb in observed['holdout']:
            check(a['chatKey'] != b['chatKey'] and a['senderId'] != b['senderId'])
            check(a['ts'] < b['ts'] <= last)
            check(not any(overlap(i,j) for i in ta for j in tb))
    for label, data, sample in [('kept', cases, ('reply','weak')), ('unlabeled', unlabelled, ('unlabeled',))]:
        for split in observed:
            for kind in ('group','private'):
                for mark_type in sample:
                    check(aggregate[label][split][kind].get(mark_type, 0) ==
                          sum(1 for x in data if (x['kind'],x['split'],x['label']) == (kind,split,mark_type)))
    check(not messages.total_changes and not memory.total_changes)
    return dict(questions=len(checked), timedCandidateMemberships=pools, independentlyBoundAnchors=anchors,
                labeledSpeakers=len(actors), labeledScopes=len(chat_keys), crossPairs=len(observed['dev'])*len(observed['holdout']))


if __name__ == '__main__':
    try:
        d = Path(sys.argv[1])
        check(d.is_absolute() and d.resolve() == d and not d.stat().st_mode & 0o077)
        with closing(open_db(d/'messages.sqlite')) as messages, closing(open_db(d/'living-memory.sqlite')) as memory:
            print(json.dumps(audit(d, messages, memory)))
    except Exception:
        sys.exit('Invalid input or inconsistent freeze; no private details printed.')
