/* Celestite PWA Service Worker */

const CACHE_VERSION = "v2";
const STATIC_CACHE = `celestite-static-${CACHE_VERSION}`;
const READER_CACHE = `celestite-reader-${CACHE_VERSION}`;
const MAX_READER_ENTRIES = 50;
const MAX_CACHED_FILE_BYTES = 2 * 1024 * 1024;

function isStaticAssetPath(pathname) {
  return (
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/pdfjs/") ||
    pathname.startsWith("/ooxml/") ||
    pathname.startsWith("/grammars/") ||
    pathname.startsWith("/icons/") ||
    pathname === "/manifest.webmanifest"
  );
}

function isNeverCachedPath(pathname) {
  return (
    pathname === "/api/events" ||
    pathname.startsWith("/api/auth/") ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/notist-wasm/") ||
    pathname === "/sw.js"
  );
}

function isReaderCacheableApiPath(pathname) {
  return (
    pathname === "/api/workspace" ||
    pathname === "/api/capabilities" ||
    pathname === "/api/fs/list" ||
    pathname === "/api/fs/read" ||
    pathname === "/api/fs/index" ||
    pathname.startsWith("/api/files/")
  );
}

async function purgeReaderCache() {
  try {
    await caches.delete(READER_CACHE);
  } catch {
    // ignore
  }
}

async function trimCache(cache, maxEntries) {
  try {
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const excess = keys.length - maxEntries;
    for (let i = 0; i < excess; i += 1) {
      await cache.delete(keys[i]);
    }
  } catch {
    // ignore
  }
}

function cloneWithOfflineHeader(response) {
  const headers = new Headers(response.headers);
  headers.set("X-Celestite-Offline-Cache", "1");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleStaticCacheFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  if (cached) {
    return cached;
  }
  const response = await fetch(request);
  if (response.status === 401) {
    await purgeReaderCache();
    return response;
  }
  if (response.ok) {
    try {
      await cache.put(request, response.clone());
    } catch {
      // ignore quota errors
    }
  }
  return response;
}

function getCanonicalCacheRequest(request) {
  try {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/files/") && url.searchParams.has("v")) {
      url.searchParams.delete("v");
      return new Request(url.toString(), { method: "GET" });
    }
  } catch {
    // ignore invalid URL
  }
  return request;
}

async function handleReaderNetworkFirst(request) {
  const cache = await caches.open(READER_CACHE);
  const cacheKey = getCanonicalCacheRequest(request);
  try {
    const response = await fetch(request);
    if (response.status === 401) {
      await purgeReaderCache();
      return response;
    }
    if (response.ok && response.status === 200) {
      const lengthHeader = response.headers.get("content-length");
      const contentLength = lengthHeader
        ? Number.parseInt(lengthHeader, 10)
        : 0;
      if (
        !Number.isFinite(contentLength) ||
        contentLength <= MAX_CACHED_FILE_BYTES
      ) {
        try {
          await cache.put(cacheKey, response.clone());
          await trimCache(cache, MAX_READER_ENTRIES);
        } catch {
          // ignore quota errors
        }
      }
    }
    return response;
  } catch {
    const cached =
      (await cache.match(cacheKey)) || (await cache.match(request));
    if (cached) {
      return cloneWithOfflineHeader(cached);
    }
    return new Response(
      JSON.stringify({ error: "Offline and no cached copy available" }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Celestite-Offline-Cache": "1",
        },
      },
    );
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k !== STATIC_CACHE && k !== READER_CACHE)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "CLEAR_CACHES") {
    event.waitUntil(purgeReaderCache());
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  // Never intercept non-GET or Range requests
  if (request.method !== "GET" || request.headers.has("range")) {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) {
    return;
  }

  const { pathname } = url;

  if (isNeverCachedPath(pathname)) {
    return;
  }

  if (isStaticAssetPath(pathname)) {
    event.respondWith(handleStaticCacheFirst(request));
    return;
  }

  if (isReaderCacheableApiPath(pathname)) {
    event.respondWith(handleReaderNetworkFirst(request));
  }
});
