/// <reference types="@sveltejs/kit" />
import { build, files, version } from '$service-worker';

// Create a unique cache name for this deployment
const CACHE = `cache-${version}`;

// Panel detector model and onnxruntime wasm are large and only needed once a user mines a card:
// skip the install-time precache, and keep them in a separate cache that survives deploys.
// Filled on first fetch. Both URLs are content-hashed by the build (worker `?url` imports), so new
// weights or a new onnxruntime are new entries. Not pruned: worker assets are absent from `build`,
// so superseded files stay until site data is cleared.
const LARGE_ASSETS_CACHE = 'mokuro-large-assets-v1';
const isLargeAsset = (path) => path.endsWith('.onnx') || path.endsWith('.wasm');

const ASSETS = [
  ...build, // the app itself
  ...files // everything in `static`
].filter((path) => !isLargeAsset(path));

// The app shell. SSR is off, so every page is this same HTML and the client router reads the URL.
// Precached with the version's assets so a new version never activates without it: before, the
// shell was only cached after an online load, and the deploy-time cache swap left a fresh install
// with no page to show offline ("Offline" 503).
const SHELL = '/';

// The shell's URL is not versioned, so a deploy landing mid-install (or a stale HTTP cache) could
// hand this worker another version's HTML, whose scripts are not in this cache. Bypass the HTTP
// cache and refuse the install unless the HTML starts this build's entry script.
const ENTRY = ASSETS.find((path) => path.includes('/_app/immutable/entry/start.'));

async function cacheShell(cache) {
  const response = await fetch(SHELL, { cache: 'reload' });
  const html = await response.clone().text();
  if (!response.ok || !ENTRY || !html.includes(ENTRY.slice(1))) {
    throw new Error('App shell is not from this build');
  }
  await cache.put(SHELL, response);
}

// Web workers and their chunks are emitted outside `build`. Their hashed URLs appear only inside
// the scripts that load them: an app chunk names a worker (`new URL("../workers/x-hash.js",
// import.meta.url)`), a worker names its chunks (`"./chunks/y-hash.js"`). Follow those references
// through the cached scripts and cache every worker file found. Without this a deploy drops them
// from the cache and the dictionary/import workers fail offline until the app is used online.
const WORKERS = '/_app/immutable/workers/';
const JS_REF = /["'](\.{1,2}\/[\w./-]+\.js)["']/g;

async function cacheWorkers(cache) {
  const seen = new Set();
  const queue = ASSETS.filter((path) => path.endsWith('.js'));
  while (queue.length) {
    const path = queue.pop();
    const text = await (await cache.match(path)).text();
    for (const [, ref] of text.matchAll(JS_REF)) {
      const url = new URL(ref, new URL(path, self.location.origin)).pathname;
      if (!url.startsWith(WORKERS) || seen.has(url)) continue;
      seen.add(url);
      // A quoted path is not always a file (zip.js's default "./core/web-worker-wasm.js" config):
      // skip what the server says does not exist. Any other failure fails the install.
      const response = await fetch(url);
      if (response.status === 404) continue;
      if (!response.ok) throw new Error(`Worker file ${url}: ${response.status}`);
      await cache.put(url, response);
      queue.push(url);
    }
  }
}

self.addEventListener('install', (event) => {
  // Fill a new cache with everything this version needs. All or nothing: if any request fails
  // (no internet, a dead network), install fails and the previous version keeps running from its
  // own cache untouched. A new version only ever replaces a cache it has fully downloaded.
  async function addFilesToCache() {
    const cache = await caches.open(CACHE);
    await cache.addAll(ASSETS);
    await cacheShell(cache);
    await cacheWorkers(cache);
  }

  event.waitUntil(addFilesToCache());

  // Don't call skipWaiting() here - we want to show an "Update Available" banner
  // and let the user choose when to update. skipWaiting will be triggered via
  // a message from the client when the user clicks "Update".
});

// Listen for messages from the client
self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  // Remove previous cached data from disk
  async function deleteOldCaches() {
    for (const key of await caches.keys()) {
      if (key !== CACHE && key !== LARGE_ASSETS_CACHE) await caches.delete(key);
    }
  }

  event.waitUntil(deleteOldCaches());

  // Take control of all clients immediately (don't wait for reload)
  self.clients.claim();
});

// Cross-origin hosts the service worker may still handle: small, fast
// requests whose responses are worth keeping in the offline cache (the
// Noto Sans JP webfont registered by src/lib/util/web-fonts.ts).
const CROSS_ORIGIN_CACHE_ALLOWLIST = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'];

self.addEventListener('fetch', (event) => {
  // ignore POST requests etc
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Never proxy cross-origin requests (external catalogs, Google Drive,
  // WebDAV, OneDrive, MEGA, ...) through the service worker. Firefox tears
  // down an idle service worker ~30s after respondWith() settles, which
  // aborts any large response body still streaming through it and surfaces
  // as "Error in input stream" / "A ServiceWorker intercepted the request and
  // encountered an unexpected error" (#177, #261). Not calling respondWith()
  // lets the browser perform the fetch natively with the SW out of the path.
  if (url.origin !== self.location.origin && !CROSS_ORIGIN_CACHE_ALLOWLIST.includes(url.origin)) {
    return;
  }

  // Same-origin API endpoints (the download proxies) stay out of the service worker, like
  // cross-origin downloads above: large streamed bodies must not depend on the SW staying alive.
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) {
    return;
  }

  async function respond() {
    // Never intercept Vite dev server module URLs.
    // A stale SW controlling localhost can otherwise cache/serve invalid module responses.
    const isViteDevModuleRequest =
      url.pathname.startsWith('/node_modules/') ||
      url.pathname.startsWith('/@vite/') ||
      url.pathname.startsWith('/@fs/') ||
      url.pathname.startsWith('/@id/') ||
      url.pathname.startsWith('/src/');
    if (isViteDevModuleRequest) {
      return fetch(event.request);
    }

    const cache = await caches.open(CACHE);

    // Large ML assets: cache-first, filled on first fetch (no size limit)
    if (isLargeAsset(url.pathname)) {
      const largeCache = await caches.open(LARGE_ASSETS_CACHE);
      const cachedResponse = await largeCache.match(event.request);
      if (cachedResponse) return cachedResponse;
      const response = await fetch(event.request);
      if (response.status === 200) {
        // Keeps the worker alive until the (large) body is stored; a failed put only loses the cache.
        event.waitUntil(largeCache.put(event.request, response.clone()).catch(() => {}));
      }
      return response;
    }

    // Opening the app: always the cached shell, never a network round trip first. On a network
    // with no real internet a request can hang instead of failing, which left the app blank.
    // Updates arrive through the service worker update flow, not through this response.
    // Only for paths one level deep: the shell's asset URLs are relative (`./_app/...`), so under
    // `/a/b` they would miss. Deeper paths keep the network-first path below.
    const shallow = url.pathname.lastIndexOf('/') === 0;
    if (event.request.mode === 'navigate' && shallow && !ASSETS.includes(url.pathname)) {
      const shell = await cache.match(SHELL);
      if (shell) return shell;
      // Not cached (a cache filled by an older worker): fall through to the network.
    }

    // `build`/`files` and the workers can always be served from the cache
    if (ASSETS.includes(url.pathname) || url.pathname.startsWith(WORKERS)) {
      const cachedResponse = await cache.match(url.pathname);
      if (cachedResponse) {
        return cachedResponse;
      }
      // If not in cache, fall through to network
    }

    // for everything else, try the network first, but
    // fall back to the cache if we're offline
    try {
      const response = await fetch(event.request);

      // Only cache successful (status 200) responses smaller than 10MB
      if (response.status === 200) {
        // Check response size before caching
        const contentLength = response.headers.get('content-length');
        const sizeInMB = contentLength ? parseInt(contentLength) / (1024 * 1024) : 0;

        // Only cache if smaller than 10MB
        if (sizeInMB < 10) {
          cache.put(event.request, response.clone());
        }
      }

      return response;
    } catch {
      const cachedResponse = await cache.match(event.request);
      // Return cached response or a basic offline response
      return (
        cachedResponse ||
        new Response('Offline', { status: 503, statusText: 'Service Unavailable' })
      );
    }
  }

  event.respondWith(respond());
});
