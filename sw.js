// Keeps the app itself on the device, so it opens without internet. Songs are stored separately.
const NAME = 'count-four-2f675a22b7', FILES = ['./', 'index.html', 'engine.js', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(NAME).then(c => c.addAll(FILES)))); // a new version waits until the app is closed, never mid-service
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n.startsWith('count-four-') && n !== NAME).map(n => caches.delete(n))))));
self.addEventListener('fetch', e => { if (e.request.method === 'GET') e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request))); });
