"""Compare both passes and produce only fixed-schema aggregate statistics."""
import json
import math
import os
import sys
from pathlib import Path

MODES = ('baseline', 'entity', 'bm25', 'guard', 'exact')
SCOPES = ('group', 'private')
REAL = ('n top1 top5 selected visible novelVisible anyPrompt anchored unjudged weak reply '
        'sourceMismatch recalledWindow unverifiedNumber').split()
FLAGS = [*REAL[1:7], *REAL[-3:]]
TAGS = set(('sameSpeakerEvidence olderDay numericForm titleOrLatin sourceTurn interruption '
            'addressed followup directQuote crossTurn').split())
TASKS = set(('direct chatter follow follow-tail foreign-turn expired-turn title short spaced latin mixed '
             'crowded part other-mentions quantity confirmation fullwidth unrelated-comment unsupported '
             'wrong-unit unknown collision multi other other-name cross revoked revoked-neighbor revoked-query '
             'no-origin number-changed revoked-number unrelated-revocation').split())
SYN = 'total positive negative top1 top5 selected1 selected5 visible rejected'.split()


def require(ok):
    if not ok:
        raise ValueError('Invalid replay or non-reproducible quality')


def read(file):
    require(file.resolve() == file and file.is_file() and not file.stat().st_mode & 0o077)
    return json.loads(file.read_text(encoding='utf8'))


def count(v):
    require(type(v) is int and 0 <= v <= 2 ** 43)
    return v


def counts(obj, names):
    return {k: count(obj[k]) for k in names}


def fraction(v):
    require(type(v) in (int, float) and math.isfinite(v) and 0 <= v < 10 ** 7)
    return v


def latency(d, expected):
    require(count(d['n']) == expected)
    if not expected:
        require(d['p50'] is None and d['p95'] is None)
        return dict(n=0, p50=None, p95=None)
    lo, hi = fraction(d['p50']), fraction(d['p95'])
    require(lo <= hi)
    return dict(n=expected, p50=lo, p95=hi)


def perf(row, n, synthetic):
    result = counts(row, ['peakRSSKiB', 'peakDiskBytes'] if synthetic else
                    ['peakRSSKiB', 'diskBytes', 'indexBytes'])
    result['coldMs'] = latency(row['coldMs'], n)
    result['warmMs'] = latency(row['warmMs'], n * (4 if synthetic else 5))
    if not synthetic:
        result['setupMs'] = latency(row['setupMs'], n)
    return result


def real(row, phase, series):
    require((row['split'], row['part']) == (phase, series))
    r = {s: counts(row[s], REAL) for s in SCOPES}
    size = sum(r[s]['n'] for s in SCOPES)
    r['ratings'] = {t: counts(row['ratings'][t], REAL) for t in ('reply', 'weak', 'unlabeled')}
    require(sum(v['n'] for v in r['ratings'].values()) == size)
    require(set(row['features']) <= TAGS)
    r['features'] = {k: counts(row['features'][k], REAL) for k in sorted(TAGS & row['features'].keys())}
    flags = row['flags']
    require(len(flags) == size)
    for f in flags:
        require(type(f) is list and len(f) == len(FLAGS) and all(type(b) is bool for b in f))
    for i, k in enumerate(FLAGS):
        require(sum(f[i] for f in flags) == sum(r[s][k] for s in SCOPES))
    return r, perf(row, size, False), flags


def scores(z):
    r = counts(z, SYN)
    r['risks'] = counts(z['risks'], ('other', 'withdrawn', 'number'))
    require(r['total'] == r['positive'] + r['negative'])
    require(r['top1'] <= r['top5'] <= r['positive'] and r['rejected'] <= r['negative'])
    return r


def synthetic(row, phase):
    require(row['split'] == ('hold' if phase == 'holdout' else 'dev'))
    a = row['audit']
    audit = counts(a, 'casesPerSplit sharedAuthor sharedChat sharedTopic timeOverlap'.split())
    require(not any(v for k, v in audit.items() if k != 'casesPerSplit'))
    require(fraction(a['maxAcrossDice']) < fraction(a['threshold']) == 0.7)
    result = {'audit': dict(audit, maxAcrossDice=a['maxAcrossDice'], threshold=0.7)}
    resource = {}
    for s in SCOPES:
        z = row[s]
        r = scores(z)
        require(set(z['features']) == TASKS)
        parts = [scores(z['features'][name]) for name in sorted(TASKS)]
        require(all(p['total'] == 1 for p in parts))
        for k in SYN:
            require(r[k] == sum(p[k] for p in parts))
        for k, value in r['risks'].items():
            require(value == sum(p['risks'][k] for p in parts))
        result[s] = r
        resource[s] = perf(z, r['total'], True)
    require(sum(result[s]['total'] for s in SCOPES) == audit['casesPerSplit'])
    return result, resource, [row[s]['features'] for s in SCOPES]


def phase_results(folder, phase):
    require((folder / 'finished').read_text().strip() == 'complete')
    audit = counts(read(folder / 'integrity.json'),
                   'questions timedCandidateMemberships independentlyBoundAnchors labeledSpeakers labeledScopes crossPairs'.split())
    summary = {'audit': audit}
    base = {}
    for mode in MODES:
        model = summary[mode] = {}
        for series in ('cases', 'unlabeled', 'synthetic'):
            runs = []
            for turn in (1, 2):
                row = read(folder / f'{mode}-{turn}-{series}.json')
                runs.append(synthetic(row, phase) if series == 'synthetic' else real(row, phase, series))
            (a, p, bits), (b, q, repeat) = runs
            require(a == b and bits == repeat)
            model[series] = dict(a, passes=[p, q])
            if series != 'synthetic':
                reference = base.setdefault(series, bits)
                require(len(bits) == len(reference))
                model[series]['changedQuestions'] = sum(x != y for x, y in zip(bits, reference))
    return summary


def combine(root):
    require(root.is_absolute() and root.resolve() == root and not root.stat().st_mode & 0o077)
    results = {p: phase_results(root / p, p) for p in ('dev', 'holdout')}
    expected = results['dev']['audit']
    require(expected == results['holdout']['audit'])
    require(expected['questions'] == sum(d['baseline'][series][s]['n'] for d in results.values()
                                         for series in ('cases', 'unlabeled') for s in SCOPES))
    return results


if __name__ == '__main__':
    os.umask(0o077)
    try:
        require(len(sys.argv) == 2)
        print(json.dumps(combine(Path(sys.argv[1])), separators=(',', ':'), allow_nan=False))
    except Exception:
        sys.exit('Aggregate refused. Check both completed passes, input permissions and invariants.')
