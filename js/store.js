// 1投球 = 動画 + 解析結果 + AIフィードバック を1レコードにして IndexedDB に保存する。お手本プリセットも同じ DB に置く。
const DB_NAME = 'bowlingform';
const THROWS = 'throws';
const PRESETS = 'presets';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(THROWS)) db.createObjectStore(THROWS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(PRESETS)) db.createObjectStore(PRESETS, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => resolve(result.result);
    t.onerror = () => reject(t.error);
  });
}

// 一覧用の索引とサムネイル。投球の記録(動画・骨格を含む)は1件が大きく、一覧のたびに全件を読むと、溜まるほど遅くなる。
// 録画の DB の形は変えず、別の DB に置く。中身は録画からいつでも作り直せる(消えても、壊れても、録画には影響しない)。
const METAS = 'metas';
const THUMBS = 'thumbs';
function indexTx(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('bowlingform-index', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(METAS, { keyPath: 'id' });
      req.result.createObjectStore(THUMBS);
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const t = db.transaction(store, mode);
      const result = fn(t.objectStore(store));
      t.oncomplete = () => { db.close(); resolve(result && result.result); };
      t.onerror = t.onabort = () => { db.close(); reject(t.error); };
    };
  });
}
const metaOf = (r) => ({
  id: r.id, date: r.date, missed: !!r.missed, liked: !!r.liked, view: r.view || 'side', hand: r.hand,
  valid: !!r.report && r.report.isValidThrow !== false, method: (r.report && r.report.method) || '2d'
});
const quiet = (p) => p.catch((e) => console.warn('索引を更新できませんでした(次に履歴を開いたときに直します)', e));

export async function putThrow(rec) {
  await tx(THROWS, 'readwrite', s => s.put(rec));
  await quiet(indexTx(METAS, 'readwrite', s => s.put(metaOf(rec))));
}
export async function removeThrow(id) {
  await tx(THROWS, 'readwrite', s => s.delete(id));
  await quiet(indexTx(METAS, 'readwrite', s => s.delete(id)));
  await quiet(indexTx(THUMBS, 'readwrite', s => s.delete(id)));
}

/** 全投球の、一覧に要る項目だけ(新しい順)。索引に抜けがあれば、その記録だけを1件ずつ読んで補う(初回は全件)。onProgress(済み, 全体) */
let listing = null;
export function listThrows(onProgress) {
  if (!listing) listing = readIndex(onProgress).finally(() => { listing = null; });
  return listing;
}
async function readIndex(onProgress) {
  let metas;
  try { metas = await indexTx(METAS, 'readonly', s => s.getAll()); }   // 索引を先に読む(あとから読むと、その間に増えた投球を「消えた」と見誤る)
  catch (e) { console.warn('索引を使えないので、記録を直接読みます', e); return (await allThrows()).map(metaOf); }
  const ids = new Set(await tx(THROWS, 'readonly', s => s.getAllKeys()));
  const known = new Set(metas.map((m) => m.id));
  const gone = metas.filter((m) => !ids.has(m.id)).map((m) => m.id);
  if (gone.length) {
    await quiet(indexTx(METAS, 'readwrite', s => { for (const id of gone) s.delete(id); }));
    await quiet(indexTx(THUMBS, 'readwrite', s => { for (const id of gone) s.delete(id); }));
  }
  const out = metas.filter((m) => ids.has(m.id));
  const missing = [...ids].filter((id) => !known.has(id));
  for (const [i, id] of missing.entries()) {
    if (onProgress) onProgress(i, missing.length);
    try {
      const r = await getThrow(id);
      if (!r) continue;
      out.push(metaOf(r));
      await quiet(indexTx(METAS, 'readwrite', s => s.put(metaOf(r))));
    } catch (e) { console.warn('読めない記録を飛ばしました', id, e); }   // 1件が壊れていても、ほかは出す
  }
  return out.sort((a, b) => b.date - a.date);
}

export const getThumb = (id) => indexTx(THUMBS, 'readonly', s => s.get(id));
export const putThumbs = (map) => indexTx(THUMBS, 'readwrite', s => { for (const [id, data] of Object.entries(map)) s.put(data, id); });
export const getThrow = (id) => tx(THROWS, 'readonly', s => s.get(id));
export const allThrows = async () => (await tx(THROWS, 'readonly', s => s.getAll())).sort((a, b) => b.date - a.date);

export const putPreset = (p) => tx(PRESETS, 'readwrite', s => s.put(p));
export const removePreset = (id) => tx(PRESETS, 'readwrite', s => s.delete(id));
export const getPreset = (id) => tx(PRESETS, 'readonly', s => s.get(id));
export const allPresets = async () => (await tx(PRESETS, 'readonly', s => s.getAll())).sort((a, b) => b.createdAt - a.createdAt);

export const settings = {
  get(key, def) {
    try { const v = localStorage.getItem('bf.' + key); return v === null ? def : JSON.parse(v); } catch { return def; }
  },
  remove(key) {
    try { localStorage.removeItem('bf.' + key); } catch { /* private mode */ }
  },
  set(key, value) {
    try { localStorage.setItem('bf.' + key, JSON.stringify(value)); } catch { /* private mode */ }
  }
};
