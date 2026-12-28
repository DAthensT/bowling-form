// 履歴の日付の絞り込みのテスト
import assert from 'node:assert/strict';
import { filterByDate, dayCounts, neighborDays, dayKey } from '../js/history-filter.js';

const at = (y, m, d, h = 12, mi = 0) => new Date(y, m - 1, d, h, mi).getTime();
const now = at(2026, 12, 28, 15);
const items = [at(2026, 12, 28, 0, 1), at(2026, 12, 27, 23, 59), at(2026, 12, 22, 0, 0), at(2026, 12, 21, 23, 59), at(2026, 11, 29), at(2026, 11, 28)].map((date, id) => ({ id, date }));
const ids = (f) => filterByDate(items, f, now).map((r) => r.id);

assert.deepEqual(ids('all'), [0, 1, 2, 3, 4, 5]);
assert.deepEqual(ids('d7'), [0, 1, 2], '今日を含む7日間');
assert.deepEqual(ids('d30'), [0, 1, 2, 3, 4]);
assert.deepEqual(ids('2026-12-28'), [0], '日付は端末の時刻で区切る(0:01)');
assert.deepEqual(ids('2026-12-27'), [1], '日付は端末の時刻で区切る(23:59)');
assert.equal(dayKey(at(2026, 1, 5)), '2026-01-05');

const days = dayCounts([...items, { id: 9, date: at(2026, 12, 28, 9) }]);
assert.deepEqual(days[0], ['2026-12-28', 2]);
assert.deepEqual(neighborDays(days, 'all'), { older: '2026-12-28', newer: null });
assert.deepEqual(neighborDays(days, '2026-12-22'), { older: '2026-12-21', newer: '2026-12-27' });
assert.deepEqual(neighborDays(days, '2026-11-28'), { older: null, newer: '2026-11-29' });
assert.deepEqual(neighborDays([], 'all'), { older: null, newer: null });
console.log('history OK');
