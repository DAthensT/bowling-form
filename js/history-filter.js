// 履歴の日付の絞り込み(DOM/外部依存なし)。日付は、UTC ではなく端末の時刻で数える。
const pad = (n) => String(n).padStart(2, '0');
export const dayKey = (date) => { const d = new Date(date); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

/** 期間の選択肢。日付そのもの('YYYY-MM-DD')も選べる */
export const RANGES = { all: 'すべての日', d7: '最近7日間', d30: '最近30日間' };
const RANGE_DAYS = { d7: 7, d30: 30 };

/** filter: 'all' | 'd7' | 'd30' | 'YYYY-MM-DD'。最近N日間は、今日を含めて数える */
export function filterByDate(items, filter, now = Date.now()) {
  if (RANGE_DAYS[filter]) {
    const n = new Date(now);
    const from = new Date(n.getFullYear(), n.getMonth(), n.getDate() - (RANGE_DAYS[filter] - 1)).getTime();
    return items.filter((r) => r.date >= from);
  }
  return filter === 'all' ? items : items.filter((r) => dayKey(r.date) === filter);
}

/** 投球のある日と件数: [[日付, 件数]](新しい日が先) */
export function dayCounts(items) {
  const map = new Map();
  for (const r of items) map.set(dayKey(r.date), (map.get(dayKey(r.date)) || 0) + 1);
  return [...map].sort((a, b) => (a[0] < b[0] ? 1 : -1));
}

/** 前の日(older)・次の日(newer)。投球のある日だけをたどる。日付を選んでいないときの「前の日」は、いちばん新しい日 */
export function neighborDays(days, filter) {
  const keys = days.map(([d]) => d);
  if (filter in RANGES) return { older: keys[0] || null, newer: null };
  return { older: keys.find((d) => d < filter) || null, newer: keys.filter((d) => d > filter).pop() || null };
}
