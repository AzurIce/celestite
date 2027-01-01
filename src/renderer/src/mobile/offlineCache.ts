import type { RenderedHeading } from "../notist/types";

export interface CachedRenderedDoc {
  path: string;
  html: string;
  title: string | null;
  headings: RenderedHeading[];
  fallback: boolean;
  cachedAt: number;
}

const DB_NAME = "celestite-reader-cache-v1";
const STORE_NAME = "rendered-docs";
const MAX_CACHED_DOCS = 50;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: "path" });
            store.createIndex("cachedAt", "cachedAt", { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

export async function getCachedRenderedDoc(
  path: string,
): Promise<CachedRenderedDoc | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(path);
      req.onsuccess = () =>
        resolve((req.result as CachedRenderedDoc | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putCachedRenderedDoc(
  entry: Omit<CachedRenderedDoc, "cachedAt">,
): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const writeEntry = () => {
        store.put({
          ...entry,
          cachedAt: Date.now(),
        } satisfies CachedRenderedDoc);

        const countReq = store.count();
        countReq.onsuccess = () => {
          const excess = countReq.result - MAX_CACHED_DOCS;
          if (excess <= 0) return;
          const idx = store.index("cachedAt");
          let deleted = 0;
          const cursorReq = idx.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor || deleted >= excess) return;
            cursor.delete();
            deleted += 1;
            cursor.continue();
          };
        };
      };

      if (entry.fallback) {
        const existingReq = store.get(entry.path);
        existingReq.onsuccess = () => {
          const existing = existingReq.result as CachedRenderedDoc | undefined;
          // Never overwrite a high-fidelity Notist snapshot with a degraded fallback snapshot.
          if (existing && !existing.fallback) {
            return;
          }
          writeEntry();
        };
        existingReq.onerror = () => {
          writeEntry();
        };
      } else {
        writeEntry();
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Purges both IndexedDB rendered-doc cache and Service Worker reader caches.
 * Invoked immediately on 401 unauthorized or explicit logout.
 */
export async function clearAllOfflineCaches(): Promise<void> {
  // 1. Clear IndexedDB store
  try {
    const db = await openCacheDb();
    if (db) {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    }
  } catch {
    // ignore
  }

  // 2. Ask active Service Worker to purge reader caches
  try {
    if (
      typeof navigator !== "undefined" &&
      "serviceWorker" in navigator &&
      navigator.serviceWorker.controller
    ) {
      navigator.serviceWorker.controller.postMessage({ type: "CLEAR_CACHES" });
    }
  } catch {
    // ignore
  }

  // 3. Also purge `celestite-reader-*` caches directly via Cache Storage API
  try {
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith("celestite-reader-"))
          .map((k) => caches.delete(k)),
      );
    }
  } catch {
    // ignore
  }
}
