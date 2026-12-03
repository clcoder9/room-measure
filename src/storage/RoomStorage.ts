import type { SavedRoomRecord } from '../measurement/RoomManager';

const DB_NAME = 'spatialmeasure_db';
const DB_VERSION = 1;
const STORE_SAVED_ROOMS = 'saved_rooms';

function openRoomDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_SAVED_ROOMS)) {
          db.createObjectStore(STORE_SAVED_ROOMS, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadAllRoomsFromIDB(): Promise<SavedRoomRecord[]> {
  const db = await openRoomDB();
  if (!db) return [];

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_SAVED_ROOMS, 'readonly');
      const store = tx.objectStore(STORE_SAVED_ROOMS);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as SavedRoomRecord[]) : [];
        rows.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
        resolve(rows);
      };
      req.onerror = () => resolve([]);
      tx.oncomplete = () => db.close();
      tx.onabort = () => db.close();
    } catch {
      db.close();
      resolve([]);
    }
  });
}

export async function saveRoomToIDB(record: SavedRoomRecord): Promise<boolean> {
  const db = await openRoomDB();
  if (!db) return false;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_SAVED_ROOMS, 'readwrite');
      const store = tx.objectStore(STORE_SAVED_ROOMS);
      store.put(record);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      db.close();
      resolve(false);
    }
  });
}

export async function deleteRoomFromIDB(id: string): Promise<boolean> {
  const db = await openRoomDB();
  if (!db) return false;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_SAVED_ROOMS, 'readwrite');
      const store = tx.objectStore(STORE_SAVED_ROOMS);
      store.delete(id);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      db.close();
      resolve(false);
    }
  });
}
