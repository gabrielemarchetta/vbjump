// Service worker VBJump.
// Strategia "prima la rete": con connessione si usa sempre l'ultima versione
// pubblicata, senza rete si usa la copia in cache. Così gli aggiornamenti
// arrivano subito e non serve ricordarsi di cambiare il nome della cache.
const CACHE = 'vbjump-v6';
const CORE = [
  './',
  './index.html',
  './css/style.css',
  './js/db.js',
  './js/ui.js',
  './js/nav.js',
  './js/athletes.js',
  './js/analysis.js',
  './js/compare.js',
  './js/ranking.js',
  './js/training.js',
  './js/pdf.js',
  './js/timer.js',
  './js/settings.js',
  './js/calib_store.js',
  './js/session_group.js',
  './js/weekly_report.js',
  './manifest.json',
  './assets/icon-192.png',
  './assets/icon-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(CORE)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  // Solo i file dell'app: le librerie esterne (MediaPipe, jsPDF) vanno direttamente in rete
  if (new URL(e.request.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request).then(res => {
      if (res && res.status === 200) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
      }
      return res;
    }).catch(() =>
      caches.match(e.request, { ignoreSearch: true })
        .then(cached => cached || (e.request.mode === 'navigate' ? caches.match('./index.html') : undefined))
    )
  );
});
