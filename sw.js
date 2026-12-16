// Retire the schedule only on the former GitHub Pages installation.
const root = new URL(self.registration.scope);
const revision = 'move-20261216-v1';
const cacheName = 'vogy:' + root.pathname + ':' + revision;
const page = new URL('index.html', root).href;
const localFiles = [
  'vogy-shy-v1.webp', 'icon-vogy-v2-192.png',
  'campus-light-C8bUGEUN.webp', 'campus-light-rUwitn5F.webp',
  'campus-Djk2zZbu.webp', 'campus-dark-0WHZ1MQn.webp',
  'roboto-cyrillic-wght-normal-fOt7epNf.woff2',
  'roboto-latin-wght-normal-ccAYIvAh.woff2'
].map(name => new URL(name, root).href);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    // Avoid installing an older cached index during a rolling Pages deployment.
    const response = await fetch(page + '?v=' + revision, {cache: 'reload'});
    if (!response.ok || !(await response.clone().text()).includes('href="https://myvogy.ru/"')) {
      throw new Error('Migration page not yet available');
    }
    await cache.put(page, response);
    await Promise.allSettled(localFiles.map(url => cache.add(url)));
    await self.skipWaiting();
  })());
});

// The previous Vogy client already reloads when its worker changes.
// Do not clear any student data or other GitHub Pages storage.
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return;
  const path = url.pathname.slice(root.pathname.length);
  const isStart = request.mode === 'navigate' && (path === '' || path === 'index.html');
  if (!isStart && !localFiles.includes(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    return await cache.match(isStart ? page : url.href) || fetch(request);
  })());
});
