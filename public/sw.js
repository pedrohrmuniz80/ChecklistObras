/* Guarda a "casca" do app no aparelho para ele abrir sem internet.
 * Os dados (vistorias e fotos) não passam por aqui: quem cuida é o Firestore. */
const CACHE = 'vistoriapro-casca-v1';
const NAV_TIMEOUT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const manifest = await (await fetch('/asset-manifest.json', { cache: 'no-store' })).json();
    const files = Object.values(manifest.files).filter(f => !f.endsWith('.map') && f !== '/index.html');
    await cache.addAll(['/', '/manifest.json', '/logo192.png', ...files]);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(n => n !== CACHE).map(n => caches.delete(n)));
    await self.clients.claim();
  })());
});

// Abre sempre a versão mais nova; se a rede falhar ou demorar, usa a guardada.
const openPage = async (request) => {
  const cache = await caches.open(CACHE);
  const network = fetch(request).then((res) => {
    if (res.ok) cache.put('/', res.clone());
    return res;
  });
  network.catch(() => {});
  const saved = await cache.match('/');
  if (!saved) return network;
  const timeout = new Promise(resolve => setTimeout(() => resolve(saved), NAV_TIMEOUT_MS));
  return Promise.race([network.catch(() => saved), timeout]);
};

const openAsset = async (request) => {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(request);
  if (saved) return saved;
  const res = await fetch(request);
  if (res.ok) cache.put(request, res.clone());
  return res;
};

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') event.respondWith(openPage(request));
  else if (url.pathname.startsWith('/static/')) event.respondWith(openAsset(request));
});
