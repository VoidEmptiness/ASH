
const DB_VERSION = 1;
let dbName = "ash-db";

export const STORES = {
  tracks: "tracks",
  playlists: "playlists",
  playlistItems: "playlist_items",
  settings: "settings",
  queue: "sync_queue",
};

let dbPromise = null;

export function setDbUser(userId) {
  const next = `ash-db-u${Number(userId) || 0}`;
  if (next === dbName) return;
  dbName = next;
  dbPromise = null;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Транзакция IndexedDB отменена"));
  });
}

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("IndexedDB не поддерживается этим браузером"));
      return;
    }
    const request = indexedDB.open(dbName, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORES.tracks)) {
        const tracks = db.createObjectStore(STORES.tracks, { keyPath: "id" });
        tracks.createIndex("album_id", "album_id", { unique: false });
        tracks.createIndex("artist", "artist", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.playlists)) {
        db.createObjectStore(STORES.playlists, { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(STORES.playlistItems)) {
        const items = db.createObjectStore(STORES.playlistItems, { keyPath: "key" });
        items.createIndex("playlistId", "playlistId", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.settings)) {
        db.createObjectStore(STORES.settings, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(STORES.queue)) {
        db.createObjectStore(STORES.queue, { keyPath: "id", autoIncrement: true });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("IndexedDB заблокирована другой вкладкой"));
  });
  return dbPromise;
}

export async function dbGet(store, key) {
  const db = await openDB();
  const tx = db.transaction(store, "readonly");
  return requestToPromise(tx.objectStore(store).get(key));
}

export async function dbGetAll(store) {
  const db = await openDB();
  const tx = db.transaction(store, "readonly");
  return requestToPromise(tx.objectStore(store).getAll());
}

export async function dbGetAllByIndex(store, index, value) {
  const db = await openDB();
  const tx = db.transaction(store, "readonly");
  return requestToPromise(tx.objectStore(store).index(index).getAll(value));
}

export async function dbPut(store, value) {
  const db = await openDB();
  const tx = db.transaction(store, "readwrite");
  const result = requestToPromise(tx.objectStore(store).put(value));
  await txDone(tx);
  return result;
}

export async function dbDelete(store, key) {
  const db = await openDB();
  const tx = db.transaction(store, "readwrite");
  tx.objectStore(store).delete(key);
  await txDone(tx);
}

export async function dbClear(store) {
  const db = await openDB();
  const tx = db.transaction(store, "readwrite");
  tx.objectStore(store).clear();
  await txDone(tx);
}

export async function dbCount(store) {
  const db = await openDB();
  const tx = db.transaction(store, "readonly");
  return requestToPromise(tx.objectStore(store).count());
}

export async function replaceTracks(tracks) {
  const db = await openDB();
  const previous = await dbGetAll(STORES.tracks);
  const nextIds = new Set(tracks.map((track) => track.id));
  const removed = previous.filter((track) => !nextIds.has(track.id)).map((track) => track.id);

  const tx = db.transaction(STORES.tracks, "readwrite");
  const store = tx.objectStore(STORES.tracks);
  store.clear();
  for (const track of tracks) store.put(track);
  await txDone(tx);

  return removed;
}

export async function updateTrackFields(id, fields) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORES.tracks, "readwrite");
    const store = tx.objectStore(STORES.tracks);
    const getRequest = store.get(id);
    getRequest.onsuccess = () => {
      const current = getRequest.result;
      if (!current) {
        resolve(null);
        return;
      }
      const updated = { ...current, ...fields };
      store.put(updated);
      tx.oncomplete = () => resolve(updated);
      tx.onerror = () => reject(tx.error);
    };
    getRequest.onerror = () => reject(getRequest.error);
  });
}

export async function settingGet(key, fallback = null) {
  const record = await dbGet(STORES.settings, key);
  return record ? record.value : fallback;
}

export async function settingSet(key, value) {
  await dbPut(STORES.settings, { key, value });
}
