
const VERSION = "1.0.10";
const SHELL_CACHE = `ash-shell-v${VERSION}`;
const RUNTIME_CACHE = `ash-runtime-v${VERSION}`;
const COVER_CACHE = "ash-covers";

const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./css/style.css",
  "./manifest.webmanifest",
  "./js/app.js",
  "./js/auth.js",
  "./js/db.js",
  "./js/storage.js",
  "./js/sync.js",
  "./js/player.js",
  "./js/utils.js",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./icons/favicon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll(SHELL_ASSETS);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith("ash-") && name !== SHELL_CACHE && name !== RUNTIME_CACHE && name !== COVER_CACHE)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

async function notifyClients(message) {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of clients) client.postMessage(message);
}

self.addEventListener("sync", (event) => {
  if (event.tag !== "ash-sync") return;
  event.waitUntil(notifyClients({ type: "ash-background-sync", at: Date.now() }));
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "SKIP_WAITING") {
    self.skipWaiting();
  } else if (data.type === "CLEAR_CACHES") {
    event.waitUntil(
      (async () => {
        const names = await caches.keys();
        await Promise.all(names.filter((name) => name.startsWith("ash-")).map((name) => caches.delete(name)));
        await notifyClients({ type: "ash-cache-cleared" });
      })(),
    );
  }
});

function isApi(url) {
  return url.pathname.includes("/api/");
}

async function cacheFirst(request, cacheName) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(cacheName);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    return new Response(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#1b1b1e"/><circle cx="32" cy="32" r="16" fill="none" stroke="#3d3d42" stroke-width="2"/><circle cx="32" cy="32" r="4" fill="#4a4a50"/></svg>',
      { status: 200, headers: { "Content-Type": "image/svg+xml" } },
    );
  }
}

async function staleWhileRevalidate(request) {
  const cached = await caches.match(request);
  const network = fetch(request)
    .then(async (response) => {
      if (response.ok) {
        const cache = await caches.open(RUNTIME_CACHE);
        cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => null);
  if (cached) return cached;
  const response = await network;
  if (response) return response;
  return new Response("Офлайн: ресурс недоступен", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

async function networkFirstNavigation(request) {
  try {
    return await fetch(request);
  } catch {
    const cached = (await caches.match("./index.html")) || (await caches.match("./"));
    return (
      cached ||
      new Response("ASH офлайн: оболочка не закэширована", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      })
    );
  }
}

async function networkFirstJson(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(RUNTIME_CACHE);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    return new Response(JSON.stringify({ offline: true, error: "Сервер недоступен" }), {
      status: 503,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const path = url.pathname;

  if (path.includes("/api/tracks/") && (path.endsWith("/stream") || path.endsWith("/download"))) {
    return;
  }
  if (path.endsWith("/api/health")) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  if (isApi(url)) {
    if (path.includes("/api/albums/") && path.endsWith("/cover")) {
      event.respondWith(cacheFirst(request, COVER_CACHE));
      return;
    }
    if (path.includes("/api/library") || path.includes("/api/sync/manifest")) {
      event.respondWith(fetch(request));
      return;
    }
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});
