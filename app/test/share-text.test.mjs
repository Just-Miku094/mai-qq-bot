import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildShareText, cleanShareDesc } from '../src/tools/share-text.js';

test('cleanShareDesc strips Bilibili copyright boilerplate, raw URLs, and BV cross-links', () => {
  const dirty = '13集ED:BV1zh411i7QC 8-12.14集ED:BV1aq4y1n7G2 歌曲：トリカゴ 链接：https://music.163.com/#/song?id=123 仅用于个人学习交流，如有侵权请联系删除。 图';
  const cleaned = cleanShareDesc(dirty);
  assert.doesNotMatch(cleaned, /仅用于个人学习交流|如有侵权请联系删除|https?:\/\/|BV1/);
  assert.match(cleaned, /トリカゴ/);

  assert.equal(cleanShareDesc('仅用于个人学习交流，如有侵权请联系删除。图'), '');
});

test('buildShareText outputs clean card without boilerplate noise', () => {
  const out = buildShareText({
    source: 'bilibili',
    title: 'トリカゴ ED',
    up: 'DemoUP',
    duration: 221,
    desc: '仅用于个人学习交流，如有侵权请联系删除。图',
    url: 'https://www.bilibili.com/video/BV127iuBbEin'
  }, '刚刷到这首，顺手丢给你听');
  assert.doesNotMatch(out, /侵权/);
  assert.match(out, /DemoUP · 时长 3:41/);
  assert.match(out, /https:\/\/www\.bilibili\.com\/video\/BV127iuBbEin/);
  assert.match(out, /刚刷到这首，顺手丢给你听/);
});
