// js/result.js: 投球結果の正規化・表示と、結果が良い投球との比較
import assert from 'node:assert/strict';
import { normalizeResult, resultLabel, resultBadge, isGoodResult, largestResultGroup, compareByResult } from '../js/result.js';

// 正規化: 範囲外・非整数は捨てる。ストライクにスペアは付かない
assert.deepEqual(normalizeResult({ pins: 10, spare: true }), { pins: 10, spare: false });
assert.deepEqual(normalizeResult({ pins: 7, spare: true }), { pins: 7, spare: true });
assert.deepEqual(normalizeResult({ pins: 0 }), { pins: 0, spare: false });
assert.equal(normalizeResult({ pins: 11 }), null);
assert.equal(normalizeResult({ pins: -1 }), null);
assert.equal(normalizeResult({ pins: 7.5 }), null);
assert.equal(normalizeResult(null), null);
assert.equal(normalizeResult('strike'), null);

// 表示
assert.equal(resultLabel({ pins: 10 }), 'ストライク');
assert.equal(resultLabel({ pins: 3, spare: true }), 'スペア(3本)');
assert.equal(resultLabel({ pins: 0 }), '0本(ガター)');
assert.equal(resultLabel({ pins: 8 }), '8本');
assert.equal(resultLabel(null), '');
assert.equal(resultBadge({ pins: 10 }), 'X');
assert.equal(resultBadge({ pins: 3, spare: true }), '/');
assert.equal(resultBadge({ pins: 8 }), '8');

// 良い結果: ストライク・スペア・9本以上
assert.equal(isGoodResult({ pins: 10 }), true);
assert.equal(isGoodResult({ pins: 9 }), true);
assert.equal(isGoodResult({ pins: 2, spare: true }), true);
assert.equal(isGoodResult({ pins: 8 }), false);
assert.equal(isGoodResult(null), false);

const rec = (pins, spare, metrics, extra = {}) => ({
  view: 'side', hand: 'right',
  report: { method: '3d', metrics: Object.entries(metrics).map(([key, value]) => ({ key, value })) },
  result: { pins, spare }, ...extra,
});

// 組分け: 撮影位置・利き手・測定方式が同じ組のうち、いちばん多い組だけを返す
{
  const side = [rec(10, false, {}), rec(9, false, {}), rec(7, false, {})];
  const rear = [rec(10, false, {}, { view: 'rear' }), rec(9, false, {}, { view: 'rear' })];
  const noResult = [{ view: 'side', hand: 'right', report: { method: '3d', metrics: [] }, result: null }];
  const missed = [rec(10, false, {}, { missed: true })];
  assert.equal(largestResultGroup([...rear, ...side, ...noResult, ...missed]).length, 3);
  assert.equal(largestResultGroup(noResult).length, 0);
}

// 比較: 良い投球とそれ以外が各3投以上で、差の大きい指標から並ぶ
{
  const good = [10, 9, 3].map((p, i) => rec(p, i === 2, { trunkLean: 30, slideKnee: 120 }));
  const other = [7, 8, 0].map((p) => rec(p, false, { trunkLean: 18, slideKnee: 118 }));
  const c = compareByResult([...good, ...other]);
  assert.equal(c.n, 6);
  assert.equal(c.goodN, 3);
  assert.equal(c.otherN, 3);
  assert.equal(c.items[0].key, 'trunkLean'); // 差12°(tol 4) > 膝の差2°(tol 8)
  assert.equal(c.items[0].goodDisplay, '30°');
  assert.equal(c.items[0].otherDisplay, '18°');
  assert.equal(c.items[0].diffDisplay, '+12°');
}
// どちらかが3投未満なら、件数だけ返して比べない
{
  const c = compareByResult([rec(10, false, { trunkLean: 30 }), rec(7, false, { trunkLean: 18 })]);
  assert.deepEqual([c.n, c.goodN, c.otherN, c.items.length], [2, 1, 1, 0]);
}
console.log('result OK');
