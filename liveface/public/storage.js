// IndexedDB media store for uploaded photos (faces + backgrounds), with a localStorage fallback.
export const DB_NAME = 'liveface-media';
export const DB_VERSION = 1;
export const MEDIA_STORES = ['faces', 'bgs'];
export const LOCAL_PREFIX = 'liveface.media.';

function defaultLocal() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

export function hasIndexedDB(factory = (typeof indexedDB !== 'undefined' ? indexedDB : null)) {
  return !!(factory && typeof factory.open === 'function');
}

function requestP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export function openMediaDB({ factory = (typeof indexedDB !== 'undefined' ? indexedDB : null), name = DB_NAME, version = DB_VERSION, stores = MEDIA_STORES } = {}) {
  return new Promise((resolve, reject) => {
    if (!hasIndexedDB(factory)) { reject(new Error('IndexedDB unavailable')); return; }
    let req;
    try { req = factory.open(name, version); } catch (err) { reject(err); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of stores) if (!db.objectStoreNames || !db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

export function createMediaStore({ factory = (typeof indexedDB !== 'undefined' ? indexedDB : null), local = defaultLocal(), name = DB_NAME, version = DB_VERSION, stores = MEDIA_STORES } = {}) {
  let db = null;
  let mode = 'local';

  function localRead(store) {
    try {
      const raw = local && local.getItem(LOCAL_PREFIX + store);
      const arr = JSON.parse(raw || '[]');
      return Array.isArray(arr) ? arr.filter((e) => e && typeof e.id === 'string') : [];
    } catch { return []; }
  }

  function localWrite(store, entries) {
    try { if (local) local.setItem(LOCAL_PREFIX + store, JSON.stringify(entries)); } catch { /* quota */ }
  }

  async function init() {
    if (!hasIndexedDB(factory)) { mode = 'local'; return mode; }
    try {
      db = await openMediaDB({ factory, name, version, stores });
      mode = 'idb';
    } catch {
      db = null;
      mode = 'local';
    }
    return mode;
  }

  async function getAll(store) {
    if (mode === 'idb' && db) {
      try {
        const tx = db.transaction(store, 'readonly');
        const res = await requestP(tx.objectStore(store).getAll());
        return Array.isArray(res) ? res : [];
      } catch { return localRead(store); }
    }
    return localRead(store);
  }

  async function put(store, entry) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) return false;
    if (mode === 'idb' && db) {
      try {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(entry);
        await txDone(tx);
        return true;
      } catch { /* fall through to local copy */ }
    }
    const list = localRead(store).filter((e) => e.id !== entry.id);
    list.unshift(entry);
    localWrite(store, list);
    return true;
  }

  async function remove(store, id) {
    if (!id) return false;
    if (mode === 'idb' && db) {
      try {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).delete(id);
        await txDone(tx);
        return true;
      } catch { /* fall through */ }
    }
    localWrite(store, localRead(store).filter((e) => e.id !== id));
    return true;
  }

  // Load photos saved in IndexedDB; anything still in the old localStorage payload is moved over once.
  async function hydrate(store, legacy = []) {
    const legacyList = (Array.isArray(legacy) ? legacy : []).filter((e) => e && typeof e.id === 'string' && e.id);
    let stored = [];
    try { stored = await getAll(store); } catch { stored = []; }
    const have = new Set(stored.map((e) => e.id));
    const missing = legacyList.filter((e) => !have.has(e.id));
    for (const entry of missing) {
      try { await put(store, entry); } catch { /* keep going */ }
    }
    return { entries: missing.concat(stored), migrated: missing.length };
  }

  function close() {
    try { if (db && typeof db.close === 'function') db.close(); } catch { /* ignore */ }
    db = null;
  }

  return {
    get mode() { return mode; },
    get usingIDB() { return mode === 'idb' && !!db; },
    init, getAll, put, remove, hydrate, close,
  };
}
