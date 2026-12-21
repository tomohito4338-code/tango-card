// 電波がなくても開けるように、アプリの画面を端末に持っておく。
// アプリのファイルを直したら、必ず VERSION を変える（変えないと、直したものが端末に届かない）。

const PREFIX = 'tango-card-';
const VERSION = `${PREFIX}20`;
const FILES = [
  './', 'index.html', 'app.css', 'app.js', 'logic.js', 'store.js', 'sync.js',
  'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png',
];

// 置き場所の途中（CDN）は、ファイルを10分ほどとっておくことがある。送った直後でも新しいものを受け取るように、
// 版の印をつけて頼み、元の名前でしまう
self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(VERSION)
      .then(c => Promise.all(FILES.map(async f => {
        const res = await fetch(new Request(`${f}${f.includes('?') ? '&' : '?'}v=${VERSION}`, { cache: 'reload' }));
        if (!res.ok) throw new Error(`${f} ${res.status}`);
        await c.put(f, res);
      })))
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
