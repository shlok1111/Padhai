// Service worker: caches the app itself so it opens instantly and works offline.
// Your PDFs are NOT here — they live in IndexedDB.
// When you change any app file, bump VERSION so phones fetch the new version.
const VERSION = 'padhai-v13';
const SHELL = ['./', 'index.html', 'styles.css', 'app.js', 'manifest.webmanifest',
  'icon-192.png', 'icon-512.png', 'lib/pdf.min.js', 'lib/pdf.worker.min.js', 'lib/marked.min.js', 'lib/supabase.js', 'sync.js',
  'fonts/literata-latin-opsz-normal.woff2', 'fonts/literata-latin-opsz-italic.woff2', 'fonts/lexend-latin-wght-normal.woff2'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== 'padhai-inbox').map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  // Android share sheet → "Padhai" posts here. Stash the shared stuff, then open the app.
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) { e.respondWith(handleShare(e.request)); return; }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;   // APIs (dictionary, Gemini) go straight to network
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request)));
});

async function handleShare(req) {
  const fd = await req.formData();
  const cache = await caches.open('padhai-inbox');
  const id = Date.now();
  const meta = { title: fd.get('title') || '', text: fd.get('text') || '', url: fd.get('url') || '', files: [] };
  const files = fd.getAll('files');
  for (let k = 0; k < files.length; k++) {
    const f = files[k];
    if (!(f instanceof File) || !f.size) continue;
    const key = new URL(`inbox/${id}/${k}`, self.registration.scope).href;
    await cache.put(key, new Response(f, { headers: { 'content-type': f.type || 'application/octet-stream' } }));
    meta.files.push({ key, name: f.name, type: f.type, size: f.size });
  }
  await cache.put(new URL(`inbox/${id}/meta`, self.registration.scope).href, new Response(JSON.stringify(meta), { headers: { 'content-type': 'application/json' } }));
  return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
}
