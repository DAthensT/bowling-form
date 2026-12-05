// 投球結果(倒したピン数とスペアかどうか)の記録と、結果が良かった投球との比較(DOM/外部依存なし)。
//
// 結果は投球の記録(動画を含む IndexedDB のレコード)には書かず、いいねと同じく
// localStorage に { id: { pins, spare } } で持つ。記録を書き直すと、iPhone の Safari では
// 再生中の動画が壊れることがあるため(main.js の likes を参照)。
//
// 「結果が良い投球」= ストライク、スペア、または 9 本以上倒した投球。
// 1投目と2投目が混ざる前提で、スペアは倒した本数によらず良い結果として扱う。
import { SPECS } from './analyzer.js';

export const RESULT_MIN_EACH = 3; // 良い/それ以外、それぞれ最低これだけ集まったら比べる

/** 入力を { pins: 0..10, spare: boolean } にそろえる。使えない入力は null。 */
export function normalizeResult(input) {
  if (!input || typeof input !== 'object') return null;
  const pins = Number(input.pins);
  if (!Number.isInteger(pins) || pins < 0 || pins > 10) return null;
  return { pins, spare: pins < 10 && input.spare === true };
}

export function resultLabel(result) {
  const r = normalizeResult(result);
  if (!r) return '';
  if (r.pins === 10) return 'ストライク';
  if (r.spare) return `スペア(${r.pins}本)`;
  if (r.pins === 0) return '0本(ガター)';
  return `${r.pins}本`;
}

/** 履歴のマスに出す短い印 */
export function resultBadge(result) {
  const r = normalizeResult(result);
  if (!r) return '';
  if (r.pins === 10) return 'X';
  if (r.spare) return '/';
  return String(r.pins);
}

export function isGoodResult(result) {
  const r = normalizeResult(result);
  return !!r && (r.pins >= 9 || r.spare);
}

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const fmt = (key, v) => v.toFixed(SPECS[key].digits) + SPECS[key].unit;

/**
 * 結果が記録された投球を、撮影位置・利き手・測定方式が同じ組ごとに分け、
 * いちばん投球数が多い組だけを返す(違う条件の数値を混ぜて比べない)。
 * records: [{ view, hand, report, result }]
 */
export function largestResultGroup(records) {
  const groups = new Map();
  for (const r of records) {
    if (!r || r.missed || !r.report || r.report.isValidThrow === false || !normalizeResult(r.result)) continue;
    const key = `${r.view || 'side'}|${r.hand || 'right'}|${r.report.method || '2d'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  let best = [];
  for (const g of groups.values()) if (g.length > best.length) best = g;
  return best;
}

/**
 * 結果が良い投球とそれ以外で、各指標の平均を比べる。
 * records は同じ条件(撮影位置・利き手・測定方式)のものだけを渡すこと。
 * 戻り値: { n, goodN, otherN, items: [{ key, title, goodDisplay, otherDisplay, diffDisplay }] }
 * items は、指標ごとの許容幅(tol)で割った差が大きい順。どちらかが RESULT_MIN_EACH 未満なら空。
 */
export function compareByResult(records) {
  const withResult = records.filter((r) => r && r.report && normalizeResult(r.result));
  const good = withResult.filter((r) => isGoodResult(r.result));
  const other = withResult.filter((r) => !isGoodResult(r.result));
  const out = { n: withResult.length, goodN: good.length, otherN: other.length, items: [] };
  if (good.length < RESULT_MIN_EACH || other.length < RESULT_MIN_EACH) return out;

  const values = (list, key) => list
    .map((r) => (r.report.metrics.find((m) => m.key === key) || {}).value)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  for (const key of Object.keys(SPECS)) {
    const gv = values(good, key), ov = values(other, key);
    if (gv.length < RESULT_MIN_EACH || ov.length < RESULT_MIN_EACH) continue;
    const goodAvg = mean(gv), otherAvg = mean(ov);
    const diff = goodAvg - otherAvg;
    out.items.push({
      key,
      title: SPECS[key].title,
      goodDisplay: fmt(key, goodAvg),
      otherDisplay: fmt(key, otherAvg),
      diffDisplay: (diff > 0 ? '+' : '') + fmt(key, diff),
      strength: Math.abs(diff) / SPECS[key].tol,
    });
  }
  out.items.sort((a, b) => b.strength - a.strength);
  for (const i of out.items) delete i.strength;
  return out;
}
