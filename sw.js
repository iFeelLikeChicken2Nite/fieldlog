// Fieldlog service worker: keeps the app, its map tiles, photos and Wikipedia answers available offline.
// App files: network first (updates arrive as soon as you're online), cache after a short wait on a weak signal.
// Map tiles and photos: cache first. Wikipedia / Wikidata / Commons answers: network first, cache when there's no signal.
const SHELL = 'roadlore-shell-v7';
const TILES = 'roadlore-tiles-ofm', IMGS = 'roadlore-img', API = 'roadlore-api', VOICEJS = 'roadlore-voicejs';
const LIMITS = {[TILES]:2500, [IMGS]:900, [API]:1500, [VOICEJS]:50};
const FILES = ['./', './index.html', './manifest.webmanifest', './vendor/leaflet/leaflet.js', './vendor/leaflet/leaflet.css', './vendor/maplibre/maplibre-gl.js', './vendor/maplibre/maplibre-gl.css', './vendor/maplibre/leaflet-maplibre-gl.js', './vendor/regions/regions.json', './icons/icon-192.png', './sounds/stamp-ink.mp3', './sounds/stamp-firmink.mp3', './sounds/stamp-wet.mp3', './sounds/stamp-page.mp3', './sounds/stamp-paper.mp3', './sounds/stamp-thud.mp3', './sounds/stamp-book.mp3'];

self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).catch(() => {})); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('roadlore-shell') && k !== SHELL || k === 'roadlore-tiles' || k === 'roadlore-tiles-carto').map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// OpenFreeMap: the style and TileJSON can change (new data versions), so they're network first; tiles, fonts and icons cache first
const isMapMeta = u => u.hostname === 'tiles.openfreemap.org' && (u.pathname.startsWith('/styles/') || /^\/planet\/?$/.test(u.pathname));
const isTile = u => u.hostname === 'tiles.openfreemap.org' && !isMapMeta(u);
const isImg = u => u.hostname === 'upload.wikimedia.org' || /(^|\.)openverse\.org$/.test(u.hostname) && u.pathname.includes('/thumb') || /\.(jpe?g|png|webp)$/i.test(u.pathname) && !u.pathname.includes('/w/api.php');
const isFont = u => u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com';
const isApi = u => /\.wikipedia\.org$/.test(u.hostname) && u.pathname.endsWith('/api.php') || u.hostname === 'commons.wikimedia.org' || u.hostname === 'www.wikidata.org' || u.hostname === 'query.wikidata.org' || u.hostname === 'api.openverse.org';

// a quick timeout so a weak signal ("one bar") falls back to the cache instead of hanging
const withTimeout = (p, ms) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), ms); p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); }); });

// keep each cache under its limit, dropping the oldest entries first
const trimming = {};
function trim(name){
  if (trimming[name]) return; trimming[name] = true;
  setTimeout(() => caches.open(name).then(async c => {
    const keys = await c.keys(), over = keys.length - LIMITS[name];
    if (over > 0) for (const k of keys.slice(0, over + Math.round(LIMITS[name] * 0.1))) await c.delete(k);
  }).catch(() => {}).finally(() => { trimming[name] = false; }), 5000);
}
async function put(name, req, res){
  if (!res || !res.ok || res.type === 'opaque') return;
  try { const c = await caches.open(name); await c.put(req, res); trim(name); } catch (e) {}
}
// pictures and tiles are fetched with CORS so the cache holds a real (not padded, opaque) copy
async function corsFetch(req){
  try { return await fetch(req.url, {mode:'cors', credentials:'omit', referrerPolicy:req.referrerPolicy || 'strict-origin-when-cross-origin'}); }
  catch (e) { return fetch(req); }
}
async function cacheFirst(name, req){
  const key = req.url;
  const hit = await caches.match(key, {cacheName:name});
  if (hit) return hit;
  const res = await corsFetch(req);
  put(name, key, res.clone());
  return res;
}
async function networkFirst(name, req, ms){
  const key = req.url;
  const net = fetch(req).then(res => { if (res.ok) put(name, key, res.clone()); return res; });
  try { return await withTimeout(net, ms); }
  catch (e) {
    const hit = await caches.match(key, {cacheName:name});
    if (hit) return hit;
    return net; // nothing saved: keep waiting for the network (or fail if there is none)
  }
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === self.location.origin && u.pathname.includes('/vendor/voices/')) {
    // the downloadable voices' code: kept in its own cache so app updates never drop it (they must work with no signal)
    e.respondWith(networkFirst(VOICEJS, req, 6000));
    return;
  }
  if (u.origin === self.location.origin) {
    e.respondWith(withTimeout(fetch(req), 5000).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(SHELL).then(c => c.put(req, copy)).catch(() => {}); }
      return res;
    }).catch(() => caches.match(req, {ignoreSearch:true}).then(hit => hit || caches.match('./index.html')).then(hit => hit || fetch(req))));
    return;
  }
  if (isMapMeta(u)) e.respondWith(networkFirst(TILES, req, 6000));
  else if (isTile(u)) e.respondWith(cacheFirst(TILES, req));
  else if (isImg(u)) e.respondWith(cacheFirst(IMGS, req));
  else if (isFont(u)) e.respondWith(cacheFirst(IMGS, req));
  else if (isApi(u)) e.respondWith(networkFirst(API, req, 8000));
});
