// 電波がなくても開けるように、アプリの画面を端末に持っておく。
// アプリのファイルを直したら、必ず VERSION を変える（変えないと、直したものが端末に届かない）。

const PREFIX = 'tango-card-';
const VERSION = `${PREFIX}11`;
const FILES = [
  './', 'index.html', 'app.css', 'app.js', 'logic.js', 'store.js', 'sync.js',
  'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(VERSION)
      .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith(PREFIX) && k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || !url.href.startsWith(self.registration.scope) || url.pathname.startsWith('/mock/')) return;
  e.respondWith(
    caches.open(VERSION)
      .then(c => c.match(e.request, { ignoreSearch: true }))
      .then(hit => hit || fetch(e.request)),
  );
});
