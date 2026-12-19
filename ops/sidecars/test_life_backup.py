import json
from pathlib import Path
import tarfile
import tempfile
import unittest

from life_backup import STATE, capture_life_state, verify_life_member


class LifeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.out = self.root / 'staged'
        self.state = self.root / STATE
        self.original = dict(version=1, activity='rest', subActivity='music_hum', startedAt=1,
                             endsAt=10000, updatedAt=20, events=[], hunger=40, cleanliness=68.5,
                             mood=70, energy=63)
        self.files = []

    def capture(self):
        return capture_life_state(self.root, self.out, lambda path, rel: self.files.append(rel))

    def test_missing_optional_and_incomplete(self):
        self.assertIsNone(self.capture())
        self.state.parent.mkdir()
        with self.assertRaises(FileNotFoundError):
            self.capture()

    def test_bad_data_and_links(self):
        self.state.parent.mkdir()
        for blob in ('{', '{}', json.dumps(dict(self.original, mood=float('nan'))),
                     json.dumps(dict(self.original, startedAt=11000)), 'x' * (2 * 1024 * 1024 + 1)):
            self.state.write_text(blob)
            with self.assertRaises(ValueError):
                self.capture()
        self.state.rename(self.root / 'unrelated')
        self.state.symlink_to(self.root / 'unrelated')
        with self.assertRaises(OSError):
            self.capture()
        self.assertFalse(self.files)

    def test_restore_exact_state_only(self):
        self.state.parent.mkdir()
        self.state.write_text(json.dumps(self.original))
        (self.state.parent / 'access.key').write_text('excluded')
        (self.state.parent / 'context.json').write_text('excluded')
        digest = self.capture()
        self.assertEqual(self.files, [STATE])
        self.assertEqual((self.out / STATE).read_bytes(), self.state.read_bytes())
        self.assertEqual((self.out / STATE).stat().st_mode & 0o777, 0o600)
        with tarfile.open(self.root / 'copy.tar.gz', 'w:gz') as archive:
            archive.add(self.out, arcname='test')
        with tarfile.open(self.root / 'copy.tar.gz', 'r:gz') as archive:
            self.assertEqual([m.name for m in archive if m.isfile()], ['test/' + STATE])
            verify_life_member(archive, 'test', digest)
            with self.assertRaises(ValueError):
                verify_life_member(archive, 'test', b'wrong')
            with self.assertRaises(ValueError):
                verify_life_member(archive, 'other', digest)


if __name__ == '__main__':
    unittest.main()
