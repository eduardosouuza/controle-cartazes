const CACHE = 'cartazes-v16';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './config.js',
  './app.js',
  './manifest.webmanifest',
  './icon.svg',
];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  if (
    e.request.url.includes('cdnjs.cloudflare.com') ||
    e.request.url.includes('cdn.jsdelivr.net') ||
    e.request.url.includes('.supabase.co')
  ) {
    return;
  }
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((r) => {
        if (r && r.ok) {
          const c = r.clone();
          caches.open(CACHE).then((cache) => cache.put(e.request, c));
        }
        return r;
      })
      .catch(() => caches.match(e.request))
  );
});
