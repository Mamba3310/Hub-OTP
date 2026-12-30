import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaStore, DB_NAME, MEDIA_STORES, LOCAL_PREFIX, hasIndexedDB } from '../public/storage.js';

function fakeLocal() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

function fakeIDB() {
  const dbs = new Map();
  const request = (fn) => {
    const req = {};
    queueMicrotask(() => {
      try { req.result = fn(); if (req.onsuccess) req.onsuccess(); } catch (err) { req.error = err; if (req.onerror) req.onerror(); }
    });
    return req;
  };
  return {
    _dbs: dbs,
    open(name, version) {
      const req = {};
      queueMicrotask(() => {
        let db = dbs.get(name);
        if (!db) {
          const stores = new Map();
          db = {
            name, version,
            objectStoreNames: { contains: (s) => stores.has(s) },
            createObjectStore(s) { stores.set(s, new Map()); return {}; },
            transaction(storeName) {
              const data = stores.get(storeName);
              const tx = { oncomplete: null, onerror: null, onabort: null };
              tx.objectStore = () => ({
                getAll: () => request(() => [...data.values()]),
                put: (v) => { data.set(v.id, v); queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); }); return request(() => undefined); },
                delete: (id) => { data.delete(id); queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); }); return request(() => undefined); },
              });
              return tx;
            },
            close() {},
          };
          dbs.set(name, db);
          req.result = db;
          if (req.onupgradeneeded) req.onupgradeneeded();
        } else req.result = db;
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
  };
}

const face = (id, name = id) => ({ id, name, dataUrl: 'data:image/jpeg;base64,' + id });

test('hydrate moves legacy photos into IndexedDB once and reads them back', async () => {
  const factory = fakeIDB();
  const store = createMediaStore({ factory, local: fakeLocal() });
  assert.equal(hasIndexedDB(factory), true);
  assert.equal(await store.init(), 'idb');
  assert.equal(store.usingIDB, true);

  const first = await store.hydrate('faces', [face('u1', 'Me'), face('u2', 'Friend')]);
  assert.equal(first.migrated, 2);
  assert.deepEqual(first.entries.map((e) => e.id), ['u1', 'u2']);

  // second hydrate: already in DB, nothing migrated again
  const second = await store.hydrate('faces', [face('u1', 'Me'), face('u2', 'Friend')]);
  assert.equal(second.migrated, 0);
  assert.equal(second.entries.length, 2);

  // persisted: a fresh store over the same factory sees the photos without any legacy payload
  const store2 = createMediaStore({ factory, local: fakeLocal() });
  await store2.init();
  const third = await store2.hydrate('faces', []);
  assert.equal(third.migrated, 0);
  assert.deepEqual(third.entries.map((e) => e.id).sort(), ['u1', 'u2']);
  assert.equal(third.entries[0].name, 'Me');
});

test('put, getAll and remove work per store and keep stores separate', async () => {
  const store = createMediaStore({ factory: fakeIDB(), local: fakeLocal() });
  await store.init();
  assert.equal(await store.put('faces', face('f1')), true);
  assert.equal(await store.put('bgs', { id: 'b1', name: 'Bg', dataUrl: 'x' }), true);
  assert.equal(await store.put('faces', null), false);
  assert.equal((await store.getAll('faces')).length, 1);
  assert.equal((await store.getAll('bgs')).length, 1);
  assert.equal(await store.remove('faces', 'f1'), true);
  assert.equal((await store.getAll('faces')).length, 0);
  assert.equal((await store.getAll('bgs')).length, 1, 'deleting a face leaves backgrounds alone');
});

test('hydrate merges newer legacy entries ahead of entries already in the DB', async () => {
  const factory = fakeIDB();
  const store = createMediaStore({ factory, local: fakeLocal() });
  await store.init();
  await store.put('faces', face('old'));
  const res = await store.hydrate('faces', [face('new'), face('old')]);
  assert.equal(res.migrated, 1);
  assert.deepEqual(res.entries.map((e) => e.id), ['new', 'old']);
  assert.equal((await store.getAll('faces')).length, 2);
});

test('falls back to localStorage when IndexedDB is missing or fails to open, keeping existing photos', async () => {
  const local = fakeLocal();
  local.setItem(LOCAL_PREFIX + 'faces', JSON.stringify([face('local1')]));
  const noIDB = createMediaStore({ factory: null, local });
  assert.equal(hasIndexedDB(null), false);
  assert.equal(await noIDB.init(), 'local');
  const res = await noIDB.hydrate('faces', [face('legacy2')]);
  assert.equal(res.migrated, 1);
  assert.deepEqual(res.entries.map((e) => e.id).sort(), ['legacy2', 'local1']);
  assert.equal(await noIDB.put('faces', face('local3')), true);
  assert.equal(await noIDB.put('bgs', face('bg1')), true);
  assert.equal((await noIDB.getAll('faces')).length, 3);
  assert.equal((await noIDB.getAll('bgs')).length, 1);
  await noIDB.remove('faces', 'legacy2');
  assert.equal((await noIDB.getAll('faces')).some((e) => e.id === 'legacy2'), false);

  const broken = { open() { throw new Error('blocked'); } };
  const failing = createMediaStore({ factory: broken, local: fakeLocal() });
  assert.equal(await failing.init(), 'local');
  assert.equal(failing.usingIDB, false);
  assert.equal((await failing.hydrate('bgs', [{ id: 'b0', dataUrl: 'x' }])).entries.length, 1);
});

test('store constants stay stable so upgrades keep reading old data', () => {
  assert.equal(DB_NAME, 'liveface-media');
  assert.deepEqual(MEDIA_STORES, ['faces', 'bgs']);
});
