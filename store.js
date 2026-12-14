// スマホ（パソコン）の中に記録を残す。電波がなくても、ここまでは必ず残る。

function openDb(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 2);
    req.onupgradeneeded = () => {
      for (const [box, keyPath] of [['events', 'i'], ['kv', 'k'], ['pics', 'id']]) {
        if (!req.result.objectStoreNames.contains(box)) req.result.createObjectStore(box, { keyPath });
      }
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = req.onblocked = () => reject(req.error);
  });
}

function readAll(db, name) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(name).objectStore(name).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function openStore({ name = 'tango-card', memoryOnly = false } = {}) {
  const events = new Map();
  const kv = new Map();
  const pics = new Map(); // 端末に残せないときだけ使う
  let db = null;
  if (!memoryOnly) {
    try {
      db = await openDb(name);
      for (const e of await readAll(db, 'events')) events.set(e.i, e);
      for (const r of await readAll(db, 'kv')) kv.set(r.k, r.v);
    } catch {
      db = null;
    }
  }

  function write(name, rows) {
    if (!db || !rows.length) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(name, 'readwrite');
      const os = tx.objectStore(name);
      for (const r of rows) os.put(r);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }

  return {
    persistent: Boolean(db),
    events: () => [...events.values()],
    pending: () => [...events.values()].filter(e => !e.s),
    get: k => kv.get(k),
    set(k, v) {
      kv.set(k, v);
      return write('kv', [{ k, v }]);
    },
    async clear() {
      events.clear();
      kv.clear();
      if (!db) return;
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['events', 'kv'], 'readwrite');
        tx.objectStore('events').clear();
        tx.objectStore('kv').clear();
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    },
    // 意味の紙面。数が多いので、使うときに1枚ずつ読む
    async addPics(rows) {
      if (!db) for (const r of rows) pics.set(r.id, r);
      await write('pics', rows);
    },
    pic(id) {
      if (!db) return Promise.resolve(pics.get(id)?.blob ?? null);
      return new Promise(resolve => {
        const req = db.transaction('pics').objectStore('pics').get(id);
        req.onsuccess = () => resolve(req.result?.blob ?? null);
        req.onerror = () => resolve(null);
      });
    },
    // s は「置き場所に送ったか」。この端末の中だけで使い、送るときは外す
    add(e) {
      const row = { ...e, s: 0 };
      events.set(e.i, row);
      return write('events', [row]);
    },
    merge(list) {
      const rows = list.filter(e => !events.get(e.i)?.s).map(e => ({ ...e, s: 1 }));
      for (const r of rows) events.set(r.i, r);
      return write('events', rows);
    },
    markSent(ids) {
      const rows = ids.map(i => events.get(i)).filter(Boolean).map(e => ({ ...e, s: 1 }));
      for (const r of rows) events.set(r.i, r);
      return write('events', rows);
    },
  };
}
