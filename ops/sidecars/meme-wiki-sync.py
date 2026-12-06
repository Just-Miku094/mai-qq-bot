#!/usr/bin/env python3
"""梗wiki（cnmeme.wiki）增量同步：把新词条学进本机梗池 data/memes-wiki.json

用法：
  python3 sync.py                # 增量同步
  python3 sync.py --full         # 无视已有游标，重新扫最近 N 页
  python3 sync.py --rebuild      # 清空池子重建（改了字段结构时用）
  python3 sync.py --max-pages 5  # 限制扫描页数（默认 6，每页最多 30 条）

设计要点：
- 只依赖标准库（服务器上不装包）。
- 列表接口不带 q 时按 updated_at 倒序，所以"翻到全是已知词条"就可以停，增量很便宜。
- 词条 → {term, aliases, meaning, tags, slug, updatedAt}；meaning 截断到 220 字，控体积。
- 原子写入（tmp + rename），权限 600，和 memes.json 同目录。
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = 'https://cnmeme.wiki'
OUT = '/mnt/data/qq-agent/data/memes-wiki.json'
MAX_ENTRIES = 1200         # 池子上限：超出丢「最久没学到」的（不是按词条更新时间，老梗更需要）
MAX_MEANING = 480
PAGE_LIMIT = 30            # 站点硬上限：limit <= 30（默认 20），写大了直接 422
UA = 'CNMemeWikiPlugin/1.0 (+https://cnmeme.wiki)'   # 站点文档要求：别用 Python-urllib 默认 UA，会被 CF 403
# 每页/每条之间的礼貌间隔（站点会 503/429 限流，宁可慢一点）
PAGE_GAP = 0.4


def http_json(url, timeout=25, tries=4):
    """带退避重试：站点会偶发 503 / 429 限流，一次性失败不该让整轮同步中断。"""
    last = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': 'application/json'})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode('utf-8', 'replace'))
        except urllib.error.HTTPError as exc:
            last = exc
            if exc.code not in (429, 500, 502, 503, 504):
                raise
        except Exception as exc:      # 网络抖动、超时
            last = exc
        time.sleep(1.5 * (attempt + 1) ** 2)   # 1.5s / 6s / 13.5s
    raise last


def strip_html(html):
    text = re.sub(r'(?is)<(script|style)[^>]*>.*?</\1>', ' ', html or '')
    text = re.sub(r'(?i)</(p|div|li|h[1-6]|br)>', '\n', text)
    text = re.sub(r'<[^>]+>', '', text)
    text = (text.replace('&nbsp;', ' ').replace('&amp;', '&').replace('&lt;', '<')
            .replace('&gt;', '>').replace('&quot;', '"').replace('&#39;', "'"))
    text = re.sub(r'[ \t\u3000]+', ' ', text)
    text = re.sub(r'\n{2,}', '\n', text)
    return text.strip()


def load_pool():
    try:
        with open(OUT, encoding='utf-8') as fh:
            data = json.load(fh)
        entries = data.get('entries') or []
        return {
            'version': data.get('version', 1),
            'source': data.get('source', BASE),
            'syncedAt': data.get('syncedAt', 0),
            'entries': [e for e in entries if isinstance(e, dict) and e.get('slug')],
        }
    except FileNotFoundError:
        return {'version': 1, 'source': BASE, 'syncedAt': 0, 'entries': []}


def save_pool(pool):
    entries = pool['entries']
    if len(entries) > MAX_ENTRIES:
        entries.sort(key=lambda e: int(e.get('learnedAt') or 0))
        pool['entries'] = entries[-MAX_ENTRIES:]
    os.makedirs(os.path.dirname(OUT), mode=0o700, exist_ok=True)
    tmp = f'{OUT}.{os.getpid()}.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        json.dump(pool, fh, ensure_ascii=False, indent=1)
        fh.write('\n')
    os.chmod(tmp, 0o600)
    os.replace(tmp, OUT)


def split_sections(text):
    """把词条正文按「来源/用法/演化…」小节切开 —— 接梗靠的是「用法」那节。"""
    heads = ('来源', '用法', '演化', '背景', '示例', '相关', '梗的用法', '怎么用')
    out, cur, buf = {}, None, []
    for line in text.split('\n'):
        s = line.strip()
        if s in heads:
            if cur:
                out[cur] = ' '.join(buf).strip()
            cur, buf = s, []
        elif cur:
            buf.append(s)
    if cur:
        out[cur] = ' '.join(buf).strip()
    return out


def compose_meaning(text, limit=None):
    """把 来源 + 用法 拼成一条释义（只有来源时退回纯截断）。"""
    limit = limit or MAX_MEANING
    secs = split_sections(text)
    src = secs.get('来源', '')
    use = secs.get('用法', '')
    # 各自配额：来源只留背景，把篇幅留给「用法」（接梗靠它）
    if src and use:
        return trim_meaning(f"来源：{src[:180]}｜用法：{use}", limit)
    if use:
        return trim_meaning(f'用法：{use}', limit)
    return trim_meaning(text, limit)

def trim_meaning(text, limit=MAX_MEANING):
    """截断时尽量断在句末，别把定义切在半句话中间。"""
    text = re.sub(r'\s+', ' ', text).strip()
    if len(text) <= limit:
        return text
    head = text[:limit]
    cut = max(head.rfind('。'), head.rfind('！'), head.rfind('？'), head.rfind('；'))
    if cut >= limit * 0.5:
        return head[:cut + 1]
    return head.rstrip() + '…'


def to_entry(item, detail=None):
    src = detail or item
    title = str(src.get('title') or item.get('title') or '').strip()
    if not title:
        return None
    slug = str(src.get('slug') or item.get('slug') or '').strip()
    raw_text = strip_html(src.get('content_html') or '') or str(src.get('summary') or '')
    meaning = compose_meaning(raw_text)
    if not meaning:
        return None
    # 只用真正的 aliases 参与匹配：keywords 里常混着"英雄联盟""T1"这种泛词，
    # 拿来当别名会让一句普通闲聊也把某条梗的释义拽进来（2026-11-13 实测踩到）。
    aliases = []
    for name in list(src.get('aliases') or []):
        name = str(name or '').strip()
        if name and name != title and 2 <= len(name) <= 24 and name not in aliases:
            aliases.append(name)
    return {
        'slug': slug,
        'term': title[:40],
        'aliases': aliases[:5],
        'keywords': [str(k)[:24] for k in (src.get('keywords') or [])][:30],
        'meaning': meaning,
        'usage': meaning.split('｜用法：', 1)[1] if '｜用法：' in meaning else (meaning[3:] if meaning.startswith('用法：') else ''),
        'tags': [str(t)[:12] for t in (src.get('tags') or [])][:8],
        'updatedAt': str(src.get('updated_at') or item.get('updated_at') or ''),
        'learnedAt': int(time.time()),
    }


def main():
    args = sys.argv[1:]
    full = '--full' in args
    max_pages = 6
    if '--max-pages' in args:
        try:
            max_pages = max(1, int(args[args.index('--max-pages') + 1]))
        except Exception:
            pass

    pool = load_pool()
    if '--rebuild' in args:
        print('[梗wiki] --rebuild：清空现有池子重建')
        pool = {'version': 1, 'source': BASE, 'syncedAt': 0, 'entries': []}
    known = {e['slug']: str(e.get('updatedAt') or '') for e in pool['entries']}
    print(f'[梗wiki] 已有 {len(known)} 条，开始同步（max_pages={max_pages} full={full}）')

    added = updated = scanned = pages = 0
    offset = 0
    stop = False
    first_page_err = None
    for page_idx in range(max_pages):
        url = f'{BASE}/api/v1/public/memes?limit={PAGE_LIMIT}&offset={offset}'
        try:
            data = http_json(url)
        except Exception as exc:
            if page_idx == 0 and added == 0 and updated == 0:
                first_page_err = exc
            else:
                print(f'[梗wiki] 列表请求失败（offset={offset}）：{exc}')
            break
        items = data.get('items') or []
        pages += 1
        if not items:
            break
        fresh_in_page = 0
        for item in items:
            scanned += 1
            slug = str(item.get('slug') or '').strip()
            upd = str(item.get('updated_at') or '')
            if not slug:
                continue
            if slug in known and known[slug] >= upd:
                continue
            fresh_in_page += 1
            try:
                detail = http_json(f'{BASE}/api/v1/public/memes/' + urllib.parse.quote(slug)).get('item')
            except Exception:
                detail = None
            entry = to_entry(item, detail)
            if not entry:
                continue
            if slug in known:
                for i, old in enumerate(pool['entries']):
                    if old['slug'] == slug:
                        pool['entries'][i] = entry
                        updated += 1
                        break
                else:
                    pool['entries'].append(entry)
                    added += 1
            else:
                pool['entries'].append(entry)
                added += 1
            known[slug] = upd
            time.sleep(PAGE_GAP)   # 轻手一点，别把站点打疼
        if not data.get('has_more'):
            stop = True
            break
        # 整页都是已知词条 → 说明已经追到上次同步的位置，后面都是旧的
        if fresh_in_page == 0 and not full:
            stop = True
            break
        # 每页落盘一次：中途被杀/断网也不会把这一轮学到的全丢掉
        save_pool(pool)
        print(f'[梗wiki] 进度 offset={offset + PAGE_LIMIT} 新增 {added} 更新 {updated} 池内 {len(pool["entries"])}')
        time.sleep(PAGE_GAP)
        offset += PAGE_LIMIT

    if first_page_err is not None and pages == 0:
        print(f'[offline-safe] 上游不可达，保留本地现有梗池 ({len(pool["entries"])} 条)：{first_page_err}')
        return

    pool['syncedAt'] = int(time.time())
    save_pool(pool)
    print(f'[梗wiki] 完：扫描 {scanned} 条 / {pages} 页，新增 {added}，更新 {updated}，'
          f'池内共 {len(pool["entries"])} 条；输出 {OUT}（stop={stop}）')


if __name__ == '__main__':
    main()
