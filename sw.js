/* Ledger offline support.
 *
 * What this does:
 *  - Keeps a copy of the app page and the libraries it loads (Tailwind, Chart.js, fonts), so the app opens
 *    with no internet.
 *  - With internet, the newest page always wins. If the signal is so weak that the page takes more than a few
 *    seconds, the saved copy opens instead and the fresh one is stored for next time.
 *
 * What this does NOT touch: your transactions. They live in the browser's own storage (localStorage),
 * which this file never reads or writes.
 *
 * If you ever change how this file works, bump VERSION so phones pick up the change cleanly.
 */
const VERSION = 'v1';
const PREFIX = 'ledger-offline-';
const CACHE = PREFIX + VERSION;
const SCOPE = self.registration.scope;              // e.g. https://name.github.io/budget/
const READY_URL = SCOPE + '__offline-ready';        // marker: "the page and every library are saved"
const SLOW_NETWORK_MS = 3500;

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => fetchInto(cache, SCOPE, { cache: 'reload' }))
      .catch(() => { /* no signal right now: the page itself will fill the cache on its next load */ })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // Carry anything saved by an older version across, then remove the old cache.
    const current = await caches.open(CACHE);
    const names = (await caches.keys()).filter(n => n.startsWith(PREFIX) && n !== CACHE);
    for (const name of names) {
      const old = await caches.open(name);
      for (const req of await old.keys()) {
        if (!(await current.match(req))) {
          const res = await old.match(req);
          if (res) await current.put(req, res);
        }
      }
      await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  const data = event.data || {};
  if (data.type === 'precache') event.waitUntil(precache(Array.isArray(data.urls) ? data.urls : []));
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || !/^https?:/.test(req.url)) return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(event));
  } else if (['script', 'style', 'font', 'image'].includes(req.destination)) {
    event.respondWith(staleWhileRevalidate(event));
  }
  // anything else (other sites' data, etc.) goes straight to the network, untouched
});

// ---------- helpers ----------

// A response that came through a redirect can't be used to answer a page load, so store a clean copy.
async function cleanResponse(res) {
  if (!res.redirected) return res;
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
}

async function fetchInto(cache, url, init) {
  const res = await fetch(new Request(url, init));
  if (!(res.ok || res.type === 'opaque')) throw new Error('Bad response ' + res.status + ' for ' + url);
  await cache.put(url, await cleanResponse(res));
  return res;
}

// Called by the page with the list of outside libraries it uses.
async function precache(items) {
  const cache = await caches.open(CACHE);
  const jobs = [{ url: SCOPE, init: { cache: 'reload' } }].concat(
    items.map(it => ({ url: it.url, init: { mode: it.cors ? 'cors' : 'no-cors' } }))
  );
  let allSaved = true;
  await Promise.all(jobs.map(async job => {
    if (await cache.match(job.url)) return;          // already saved; normal use keeps it fresh
    try { await fetchInto(cache, job.url, job.init); } catch (e) { allSaved = false; }
  }));
  if (allSaved) await cache.put(READY_URL, new Response('ok'));
}

// Pages: ask the network first (so updates arrive), fall back to the saved copy.
async function networkFirst(event) {
  const req = event.request;
  const isPage = req.mode === 'navigate';
  const key = isPage ? SCOPE : req.url;
  const cache = await caches.open(CACHE);

  const network = fetch(isPage ? new Request(req.url, { cache: 'no-cache' }) : req);
  const stored = network.then(async res => {
    const copy = res.ok ? res.clone() : null;        // clone first, before the page starts reading it
    if (copy) await cache.put(key, await cleanResponse(copy));
  }).catch(() => {});
  event.waitUntil(stored);

  const saved = await cache.match(key);
  if (!saved) return network;                        // nothing saved yet: just use the network

  try {
    return await Promise.race([
      network.then(res => { if (!res.ok) throw new Error('bad status'); return res; }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), SLOW_NETWORK_MS))
    ]);
  } catch (e) {
    return saved;                                    // offline, failing or very slow: open the saved copy
  }
}

// Libraries: use the saved copy straight away, refresh it quietly in the background.
async function staleWhileRevalidate(event) {
  const req = event.request;
  const cache = await caches.open(CACHE);
  const saved = await cache.match(req);

  const network = fetch(req);
  const stored = network.then(async res => {
    const copy = (res.ok || res.type === 'opaque') ? res.clone() : null;
    if (copy) await cache.put(req, copy);
  }).catch(() => {});
  event.waitUntil(stored);

  if (saved) return saved;
  return network;
}
