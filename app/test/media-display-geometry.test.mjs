import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { assertImageGeometry } from '../src/tools/media-geometry.js';
import { convertVideoToStoryboard } from '../src/tools/image-downsample.js';

const codecs = ['ffmpeg', 'ffprobe'].every(name => spawnSync(name, ['-version'], { stdio: 'ignore' }).status === 0);

for (const [width, height, x, y] of [[32, 4096, 1, 1], [320, 240, 2, 1], [320, 240, 1, 2], [64, 512, 1, 4]]) {
  test('storyboard fits display pixels ' + [width, height, x, y].join('x'), { skip: !codecs }, async () => {
    const input = spawnSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=red:size=' + width + 'x' + height + ':rate=4:duration=2',
      '-vf', 'setsar=' + x + '/' + y, '-threads', '1', '-c:v', 'mpeg4',
      '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'
    ]);
    assert.equal(input.status, 0);
    const inspect = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=sample_aspect_ratio',
      '-of', 'default=noprint_wrappers=1:nokey=1', 'pipe:0'], { input: input.stdout, encoding: 'utf8' });
    assert.equal(inspect.stdout.trim(), x + ':' + y);
    const { buffer, meta } = await convertVideoToStoryboard(input.stdout);
    assert.equal(meta.width, width);
    assert.equal(meta.height, height);
    const size = assertImageGeometry(buffer);
    const w = size.width / meta.cols, h = size.height / meta.rows;
    assert.ok(w >= 2 && w <= 640 && h >= 2 && h <= 768);
    const ratio = width * x / (height * y);
    const expectedWidth = Math.min(640, 768 * ratio);
    const expectedHeight = Math.min(768, 640 / ratio);
    assert.ok(Math.abs(w - expectedWidth) < 2 && Math.abs(h - expectedHeight) < 2,
      'actual ' + w + 'x' + h + ', expected ' + expectedWidth + 'x' + expectedHeight);
  });
}
