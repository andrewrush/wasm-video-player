// Service Worker for WASM Video Player
// Стратегия: network-first (онлайн всегда свежая версия), кеш — запасной вариант офлайн.
const CACHE_NAME = 'wasm-video-player-v32';
const FILES_TO_CACHE = [
  './', './index.html', './css/style.css', './js/app.js', './js/webgl-filters.js',
  './js/ffmpeg/ffmpeg.js', './js/ffmpeg/814.ffmpeg.js',
  './js/ffmpeg/ffmpeg-core.js', './js/ffmpeg/ffmpeg-core.wasm'
];
self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(FILES_TO_CACHE))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const names = await caches.keys();
    const hadOld = names.some(n => n !== CACHE_NAME);
    await Promise.all(names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n)));
    await self.clients.claim();
    // Если это обновление (был старый кеш), перезагружаем открытые вкладки,
    // чтобы они сразу получили свежий app.js вместо закешированного старого.
    if (hadOld) {
      try {
        const clients = await self.clients.matchAll({ type: 'window' });
        clients.forEach(c => {
          const p = c.navigate(c.url);
          if (p && p.catch) p.catch(() => {});
        });
      } catch (_) {}
    }
  })());
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // HTML/JS/CSS перепроверяем с сервером (no-cache = условный запрос),
  // чтобы не отдать старый app.js из HTTP-кеша; wasm/крупные файлы — как обычно.
  const revalidate = req.mode === 'navigate' || /\.(?:html|js|css)$/i.test(url.pathname) || url.pathname.endsWith('/');
  e.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const fresh = await fetch(revalidate
        ? new Request(req.url, { cache: 'no-cache', credentials: 'same-origin' })
        : req);
      if (fresh && fresh.status === 200 && !req.headers.has('range')) {
        cache.put(req, fresh.clone()).catch(() => {});
      }
      return fresh;
    } catch (err) {
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const shell = await cache.match('./index.html');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
