"""Small, synthetic input checks. Never read a live snapshot."""
import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from summarize import FLAGS, REAL, real, synthetic  # noqa: E402
from run import reduced  # noqa: E402


def row():
    empty = dict.fromkeys(REAL, 0)
    one = dict(empty, n=1, unjudged=1)
    timing = dict(n=1, p50=1, p95=1)
    return dict(split='dev', part='unlabeled', group=one, private=empty, features={},
                ratings=dict(reply=empty, weak=empty, unlabeled=one),
                warmMs=dict(timing, n=5), coldMs=timing, setupMs=timing,
                flags=[[False] * len(FLAGS)], peakRSSKiB=1, diskBytes=0, indexBytes=0)


class SchemaTests(unittest.TestCase):
    def test_allowlist(self):
        example = row()
        example['group']['extra'] = 'discard'
        example['path'] = 'discard'
        scores, resources, _ = real(example, 'dev', 'unlabeled')
        self.assertNotIn('discard', repr((scores, resources)))
        self.assertNotIn('flags', repr((scores, resources)))

    def test_bad_rows(self):
        for part in ({'features': {'unknownTag': {}}}, {'flags': []},
                     {'flags': [[True] * len(FLAGS)]}, {'peakRSSKiB': 'wrong'},
                     {'indexBytes': -1}, {'diskBytes': True}):
            with self.assertRaises(ValueError):
                real({**row(), **part}, 'dev', 'unlabeled')

    def test_warm_runs(self):
        r = copy.deepcopy(row())
        r['warmMs']['n'] = 4
        with self.assertRaises(ValueError):
            real(r, 'dev', 'unlabeled')

    def test_synthetic_split(self):
        with self.assertRaises(ValueError):
            synthetic(dict(split='dev'), 'holdout')

    def test_minimal_policy(self):
        sample = b'{"store":{"extra":"discard"},"livingMemory":{},"api":"discard"}'
        self.assertNotIn('discard', repr(reduced(sample)))


if __name__ == '__main__':
    unittest.main()
