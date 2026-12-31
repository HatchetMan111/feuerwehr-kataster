// ============================================================
// Feuerwehr-Kataster – Service Worker (Einsatz-PWA)
// Strategie:
//   - App-Shell: vorab precachen, danach cache-first (versioniert)
//   - API (nur /api/points, /api/categories, /api/settings): network-first
//     mit Cache-Rückfall; getrennt in einem eigenen, beim Logout löschbaren
//     Cache. Verlauf/Login/Uploads werden NIE gecacht.
//   - Kartenkacheln: cache-first mit begrenztem Cache
//   - Navigation: network-first, offline auf /index.html zurückfallen
// ============================================================
const VERSION = 'v4';
const SHELL_CACHE = `kataster-shell-${VERSION}`;
const API_CACHE = 'kataster-api';
const TILE_CACHE = 'kataster-tiles';
const TILE_CACHE_MAX = 600;
const BASE = self.location.origin;

const APP_SHELL = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/manifest.webmanifest',
  '/vendor/leaflet/leaflet.css',
  '/vendor/leaflet/leaflet.js',
  '/vendor/leaflet/images/layers.png',
  '/vendor/leaflet/images/layers-2x.png',
  '/vendor/leaflet/images/marker-icon.png',
  '/vendor/leaflet/images/marker-icon-2x.png',
  '/vendor/leaflet/images/marker-shadow.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
];

const API_CACHEABLE = new Set(['/api/points', '/api/categories', '/api/settings']);
const NETWORK_FIRST = new Set(['/', '/index.html', '/style.css', '/app.js', '/manifest.webmanifest']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== SHELL_CACHE && key !== API_CACHE && key !== TILE_CACHE)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_API_CACHE') {
    event.waitUntil(caches.delete(API_CACHE));
  }
});

async function trimTileCache(cache) {
  const keys = await cache.keys();
  if (keys.length <= TILE_CACHE_MAX) return;
  const excess = keys.length - TILE_CACHE_MAX;
  await Promise.all(keys.slice(0, excess).map((key) => cache.delete(key)));
}

async function handleApi(request, url) {
  const key = BASE + url.pathname;
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(API_CACHE);
      // Schlüssel ist der reine Pfad (ohne Query), damit ein abgelaufenes
      // Token nicht zu doppelten Einträgen führt.
      cache.put(key, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cached = await caches.match(key);
    if (cached) return cached;
    return new Response(JSON.stringify({ error: 'Offline – keine gespeicherten Daten vorhanden.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

async function handleTile(request) {
  const cache = await caches.open(TILE_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) {
      await cache.put(request, response.clone());
      trimTileCache(cache).catch(() => {});
    }
    return response;
  } catch {
    // Offline und Kachel nicht im Cache: leere Antwort statt Fehler-Overlay
    return new Response('', { status: 504 });
  }
}

async function handleNetworkFirst(request, url) {
  const key = BASE + url.pathname;
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(SHELL_CACHE);
      cache.put(key, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cached = await caches.match(key);
    return cached || new Response('Offline – die App wurde noch nicht vollständig gespeichert.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function handleNavigation(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(SHELL_CACHE);
      cache.put(BASE + '/index.html', response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cached = await caches.match(BASE + '/index.html');
    return cached || new Response('Offline – die App wurde noch nicht vollständig gespeichert.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith('/api/')) {
    if (API_CACHEABLE.has(url.pathname)) {
      event.respondWith(handleApi(event.request, url));
    }
    return; // alle anderen API-Aufrufe: nie cachen, direkt ans Netz
  }

  if (url.pathname.startsWith('/uploads/')) return; // geschützte Fotos nie cachen

  if (url.pathname.startsWith('/tiles/')) {
    event.respondWith(handleTile(event.request));
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(handleNavigation(event.request));
    return;
  }

  // App-Dateien (HTML/CSS/JS/Manifest): network-first, damit Updates ohne
  // SW-Versionssprung ankommen; offline greift der Shell-Cache.
  if (NETWORK_FIRST.has(url.pathname)) {
    event.respondWith(handleNetworkFirst(event.request, url));
    return;
  }

  // Versioniertes Leaflet / Icons: cache-first, fehlende Einträge nachladen
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return response;
      });
    })
  );
});
