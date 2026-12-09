#!/usr/bin/env python3
"""名片点赞自动回赞（Linux 复现版，对应 Windows 版 profile-like-back）

安全护栏（2026-12-05 审计加固）：
  - 仅在机器人 runtime.mode == "active" 且 runtime.paused != True 时运行
  - 夜间静默：仅在北京时间 09:30 ~ 23:00 运行（可通过 --ignore-window 覆盖调试）
  - 若开启 timeControl 且当前不在活跃窗，自动跳过
  - 跳过 deny.private 黑名单中的 QQ 号
  - 随机跳过概率（默认 20%，幂等接口下一轮自动补回）+ 每次回赞随机间隔 2.5~6.5 秒

用法：
  python3 profile-like-back.py --dry-run   只打印判断，不真发
  python3 profile-like-back.py             真发
"""
import json
import random
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

CFG = '/mnt/data/qq-agent/data/config.json'
RECEIPT_FILE = '/mnt/data/qq-agent/data/profile-likes-recent.json'
LIKE_PER_DAY = 10          # QQ 每天对同一人最多 10 次
MAX_PEOPLE_PER_RUN = 20    # 单次最多回赞多少人，防失控
ACTIVE_START_MIN = 9 * 60 + 30   # 09:30 CST
ACTIVE_END_MIN = 23 * 60         # 23:00 CST
SKIP_PROBABILITY = 0.20          # 20% 概率跳过本轮，打散节奏（今日点赞天然幂等）
DELAY_MIN_SEC = 2.5
DELAY_MAX_SEC = 6.5
DRY = '--dry-run' in sys.argv
IGNORE_WINDOW = '--ignore-window' in sys.argv
CN = timezone(timedelta(hours=8))


def hhmm_to_min(value):
    try:
        h, m = str(value).strip().split(':')
        hh, mm = int(h), int(m)
        if 0 <= hh <= 23 and 0 <= mm <= 59:
            return hh * 60 + mm
    except Exception:
        pass
    return None


def in_window(now_min, start_min, end_min):
    if start_min is None or end_min is None or start_min == end_min:
        return True
    if start_min < end_min:
        return start_min <= now_min < end_min
    return now_min >= start_min or now_min < end_min


def time_control_active(cfg, now_dt):
    tc = cfg.get('timeControl') or {}
    if not tc.get('enabled'):
        return True
    sched = tc.get('schedule') or {}
    windows = sched.get('windows') or []
    if not windows:
        return True
    now_min = now_dt.hour * 60 + now_dt.minute
    for w in windows:
        if not isinstance(w, dict):
            continue
        s = hhmm_to_min(w.get('start'))
        e = hhmm_to_min(w.get('end'))
        if s is not None and e is not None and in_window(now_min, s, e):
            return True
    return False



def record_likes_receipt(infos, me, since, liked_back_uins, now_dt):
    """原子落盘今日名片点赞足迹，供 SocialTopologyEngine 感知（绝不干扰主回赞）。"""
    try:
        import os
        day_key = now_dt.strftime('%Y-%m-%d')
        try:
            existing = json.load(open(RECEIPT_FILE, encoding='utf-8')).get('items') or []
        except Exception:
            existing = []
        by_key = {f"{it.get('dayKey')}:{it.get('uin')}": it for it in existing if it.get('uin')}
        now_ms = int(now_dt.timestamp() * 1000)
        for u in infos or []:
            uin = str(u.get('uin') or '').strip()
            if not uin or uin == str(me):
                continue
            latest = int(u.get('latestTime') or 0)
            if latest < since:
                continue
            k = f'{day_key}:{uin}'
            prev = by_key.get(k) or {}
            cnt = max(int(prev.get('count') or 0), int(u.get('count') or u.get('customId') or 1))
            already = int(u.get('bTodayVotedCnt') or 0) > 0
            by_key[k] = {
                'dayKey': day_key,
                'uin': uin,
                'nick': str(u.get('nick') or u.get('nickname') or prev.get('nick') or '')[:60],
                'count': cnt,
                'likedBack': bool(prev.get('likedBack')) or already or (uin in liked_back_uins),
                'ts': max(int(prev.get('ts') or 0), latest * 1000 if latest > 0 else now_ms)
            }
        items = sorted(by_key.values(), key=lambda x: int(x.get('ts') or 0), reverse=True)[:60]
        tmp = f'{RECEIPT_FILE}.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump({'version': 1, 'updatedAt': now_ms, 'items': items}, f, ensure_ascii=False, indent=2)
        os.chmod(tmp, 0o600)
        os.replace(tmp, RECEIPT_FILE)
    except Exception:
        pass


def load_config():
    return json.load(open(CFG, encoding='utf-8'))


def api(url, token, action, payload=None, timeout=20):
    req = urllib.request.Request(
        f'{url}/{action}',
        data=json.dumps(payload or {}).encode(),
        headers={'Content-Type': 'application/json', 'Authorization': f'Bearer {token}'},
        method='POST',
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def main():
    try:
        cfg = load_config()
    except Exception as exc:
        print(f'[回赞] 读取配置失败：{exc}', file=sys.stderr)
        return 1

    runtime = cfg.get('runtime') or {}
    if runtime.get('paused') is True:
        print('[回赞] 机器人当前已暂停（runtime.paused=true），跳过本轮')
        return 0
    if str(runtime.get('mode') or 'active') != 'active':
        print(f'[回赞] 机器人处于非活跃模式（mode={runtime.get("mode")}），跳过本轮')
        return 0

    now_dt = datetime.now(CN)
    now_min = now_dt.hour * 60 + now_dt.minute
    if not IGNORE_WINDOW and not in_window(now_min, ACTIVE_START_MIN, ACTIVE_END_MIN):
        print(f'[回赞] 夜间静默期（{now_dt.strftime("%H:%M")} CST，活跃窗 09:30-23:00），跳过本轮')
        return 0
    if not IGNORE_WINDOW and not time_control_active(cfg, now_dt):
        print('[回赞] 当前不在 timeControl 活跃窗口内，跳过本轮')
        return 0
    if not DRY and random.random() < SKIP_PROBABILITY:
        print('[回赞] 本轮随机跳过以平滑节奏（下次自动补齐）')
        return 0

    ob = cfg.get('onebot') or {}
    url = (ob.get('httpUrl') or 'http://127.0.0.1:3000').rstrip('/')
    token = ob.get('httpAccessToken') or ob.get('accessToken') or ''
    deny_private = {str(x) for x in ((cfg.get('deny') or {}).get('private') or [])}

    try:
        me = api(url, token, 'get_login_info').get('data', {}).get('user_id')
        data = api(url, token, 'get_profile_like').get('data', {})
    except Exception as exc:
        print(f'[回赞] OneBot 接口暂不可达（已安全退出）：{exc}')
        return 0
    infos = (data.get('favoriteInfo') or {}).get('userInfos') or []

    midnight = now_dt.replace(hour=0, minute=0, second=0, microsecond=0)
    since = int(midnight.timestamp())

    todo = []
    for u in infos:
        uin = u.get('uin')
        if not uin or str(uin) == str(me) or str(uin) in deny_private:
            continue
        latest = int(u.get('latestTime') or 0)
        voted = int(u.get('bTodayVotedCnt') or 0)
        if latest < since:          # 不是今天的点赞，不回
            continue
        if voted >= LIKE_PER_DAY:   # 今天已经点满了，跳过
            continue
        todo.append({'uin': uin, 'times': LIKE_PER_DAY - voted, 'voted': voted})

    random.shuffle(todo)
    todo = todo[:MAX_PEOPLE_PER_RUN]
    liked_back_uins = set()
    print(f'[回赞] 自己={me} 今日点赞者候选={len(todo)} 人  {"（DRY）" if DRY else ""}')
    for idx, t in enumerate(todo):
        if DRY:
            print(f'  将要回赞 {t["uin"]}：已给 {t["voted"]} 次，再补 {t["times"]} 次')
            continue
        try:
            api(url, token, 'send_like', {'user_id': t['uin'], 'times': t['times']})
            liked_back_uins.add(str(t['uin']))
            print(f'  已回赞 {t["uin"]} {t["times"]} 次')
        except Exception as exc:
            print(f'  回赞 {t["uin"]} 失败：{exc}')
        if idx + 1 < len(todo):
            time.sleep(random.uniform(DELAY_MIN_SEC, DELAY_MAX_SEC))
    if not DRY:
        record_likes_receipt(infos, me, since, liked_back_uins, now_dt)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
