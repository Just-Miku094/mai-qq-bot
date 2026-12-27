import assert from 'node:assert/strict';
import test from 'node:test';
import { rerank } from './rerank.mjs';

const card = (id, summary, entity, score = 0.62) => ({
  id, summary, entities: [entity], keyFacts: [], content: '', retrieval: { score }
});
const a = card('a', '雨夜参观云港仓库展览，途中还逛了小吃街', '云港仓库', 0.63);
const b = card('b', '云港花园展览', '云港花园');
const args = {
  personal: true, groupTopic: false, minScore: 0.3,
  speakerRows: c => [{ text: c === b ? '云港花园（简称云园），今天看展览' : c.summary }],
  text: '我之前说过的云港·花园展览', query: { terms: ['云港','花园','展览'], text: '云港·花园展览' }
};
for (const mode of ['entity','bm25']) {
  const re = (cards, raw = {}) => rerank(cards, { ...args, ...raw, mode });
  test(mode + ' ranks existing candidates without changing their scores or mutating inputs', () => {
    const cards = [a, b];
    const copy = structuredClone(cards);
    const result = re(cards);
    assert.equal(result[0], b);
    assert.equal(result[1], a);
    assert.deepEqual(cards, copy);
  });
  test(mode + ' keeps identities, missing sources and protected summaries isolated', () => {
    for (const options of [
      { personal: false }, { groupTopic: true }, { speakerRows: () => [] },
      { speakerRows: c => [{ text: c.summary, quoted: true }] },
      { text: '我之前的云港·花园展览 72' }, { text: '不是，我记错了' }
    ]) {
      assert.deepEqual(re([a,b], options), [a,b]);
    }
    for (const flag of [{ summaryOnly: true }, { valueMatch: true }, { corroborated: true }, { score: 0.29 }]) {
      const x = { ...b, retrieval: { ...b.retrieval, ...flag } };
      assert.deepEqual(re([a, x]), [a, x]);
    }
    for (const content of ['风车 72','这是撤回的内容','一千']) {
      const x = { ...b, content };
      assert.deepEqual(re([a, x]), [a, x]);
    }
  });
}
test('entity needs an explicit source alias and a separate shared clue', () => {
  const options = { ...args, mode:'entity', query: { terms:['云园', '展览'], text:'云园展览' }, text:'我的云园展览' };
  assert.equal(rerank([a,b], options)[0], b);
  assert.equal(rerank([a,b], { ...options, speakerRows:c=>[{text:c.summary}] })[0], a);
  assert.equal(rerank([a,b], { ...options, query:{text:'云园',terms:['云园']} })[0], a);
});
