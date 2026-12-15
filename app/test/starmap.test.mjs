import test from 'node:test';
import assert from 'node:assert/strict';
import { st6mFace, st6mSlerp, st6mQMatrix, st6mQTurn, st6mDot } from '../ui/pages/social-starmap-graph.js';

test('飞镜从任意方向将目标转到正前方，含反向和同向', () => {
  for (const p of [[1, 2, 3], [0, 0, -1], [0, 0, 1], [0.2, -0.7, 0]]) {
    for (const q of [[1, 0, 0, 0], st6mQTurn([0, 1, 0], -1.5)]) {
      const end = st6mFace(q, p);
      const m = st6mQMatrix(st6mSlerp(q, end, 1));
      assert.ok(Math.abs(st6mDot(m.slice(6), p) - Math.hypot(...p)) < 1e-8);
      assert.ok(Math.abs(Math.hypot(...st6mSlerp(q, end, 0.5)) - 1) < 1e-8);
    }
  }
});

test('四元数插值选择短弧，等价反号不引发翻转', () => {
  const q = [1, 0, 0, 0];
  assert.deepEqual(st6mSlerp(q, [-1, 0, 0, 0], 0.5), q);
  const mid = st6mSlerp(q, st6mQTurn([0, 1, 0], Math.PI * 1.5), 0.5);
  assert.ok(Math.abs(mid[0] - Math.cos(Math.PI / 8)) < 1e-8);
  assert.ok(mid[2] < 0);
});
