import { describe, it, expect, vi, beforeAll } from 'vitest';

type FetchHandler = (event: {
  request: Pick<Request, 'url' | 'method' | 'mode'>;
  respondWith: (p: Promise<Response> | Response) => void;
}) => void;
type InstallHandler = (event: { waitUntil: (p: Promise<unknown>) => void }) => void;

let fetchHandler: FetchHandler;
let installHandler: InstallHandler;
let shellHtml = '<script>import("./_app/immutable/entry/start.js")</script>';
const cacheStore = new Map<string, Response>();
const fetchMock = vi.fn(async (input: string | Request) => {
  const path = new URL(typeof input === 'string' ? input : input.url, self.location.origin)
    .pathname;
  // The app chunk starts a worker, and the worker loads a chunk, as Vite emits them.
  if (path === '/_app/immutable/entry/app.js') {
    return new Response('new Worker(new URL("../workers/engine.worker-abc.js",import.meta.url))');
  }
  if (path === '/_app/immutable/workers/engine.worker-abc.js') {
    // A quoted path that is not a file (zip.js's default config), which the server 404s.
    return new Response('import("./chunks/schema-def.js");x={workerURI:"./core/not-a-file.js"}');
  }
  if (path === '/') return new Response(shellHtml);
  if (path.endsWith('/not-a-file.js')) return new Response('', { status: 404 });
  return new Response(`body of ${path}`, { status: 200 });
});

beforeAll(async () => {
  const listeners = new Map<string, EventListener>();
  vi.spyOn(self, 'addEventListener').mockImplementation(((type: string, cb: EventListener) => {
    listeners.set(type, cb);
  }) as typeof self.addEventListener);

  const cache = {
    addAll: vi.fn(async (paths: string[]) => {
      for (const path of paths) cacheStore.set(path, await fetchMock(path));
    }),
    match: vi.fn(async (key: string | Request) => {
      const k = typeof key === 'string' ? key : new URL(key.url).pathname;
      return cacheStore.get(k)?.clone();
    }),
    put: vi.fn(async (req: string | Request, res: Response) => {
      cacheStore.set(typeof req === 'string' ? req : new URL(req.url).pathname, res);
    })
  };
  vi.stubGlobal('caches', {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => []),
    delete: vi.fn(async () => true)
  });
  vi.stubGlobal('fetch', fetchMock);

  // Non-literal specifier: keeps service-worker.js out of the main TS program
  // (SvelteKit excludes it there because it needs the WebWorker lib), while
  // vitest still resolves it relative to this file at runtime.
  const swModule = './service-worker.js';
  await import(/* @vite-ignore */ swModule);
  fetchHandler = listeners.get('fetch') as unknown as FetchHandler;
  installHandler = listeners.get('install') as unknown as InstallHandler;
  expect(fetchHandler).toBeTypeOf('function');
});

async function install() {
  let done: Promise<unknown> = Promise.resolve();
  installHandler({ waitUntil: (p) => (done = p) });
  await done;
}

describe('service worker offline cache', () => {
  it('precaches the app shell, the workers the app starts and their chunks', async () => {
    await install();
    expect([...cacheStore.keys()]).toEqual(
      expect.arrayContaining([
        '/_app/immutable/entry/app.js',
        '/',
        '/_app/immutable/workers/engine.worker-abc.js',
        '/_app/immutable/workers/chunks/schema-def.js'
      ])
    );
    expect(cacheStore.has('/_app/immutable/workers/core/not-a-file.js')).toBe(false);
  });

  // A deploy landing mid-install would otherwise cache HTML whose scripts this version lacks.
  it('refuses to install a shell from another build', async () => {
    const own = shellHtml;
    shellHtml = '<script>import("./_app/immutable/entry/start.OTHER.js")</script>';
    try {
      await expect(install()).rejects.toThrow('App shell is not from this build');
    } finally {
      shellHtml = own;
    }
  });

  // A network with no real internet can hang a request instead of failing it:
  // opening the app must not wait on it.
  it('opens the app from the cached shell without touching the network', async () => {
    await install();
    fetchMock.mockClear();
    const respondWith = vi.fn();
    fetchHandler({
      request: { url: `${self.location.origin}/?x=1`, method: 'GET', mode: 'navigate' },
      respondWith
    });
    const response = await respondWith.mock.calls[0][0];
    expect(await response.text()).toBe(shellHtml);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function dispatch(url: string, method = 'GET') {
  const respondWith = vi.fn();
  fetchHandler({ request: new Request(url, { method }), respondWith });
  return respondWith;
}

describe('service worker fetch interception', () => {
  it('handles same-origin app asset requests', () => {
    const respondWith = dispatch(`${self.location.origin}/_app/immutable/entry/app.js`);
    expect(respondWith).toHaveBeenCalledTimes(1);
  });

  it('handles same-origin navigation requests', () => {
    const respondWith = dispatch(`${self.location.origin}/`);
    expect(respondWith).toHaveBeenCalledTimes(1);
  });

  // Google Fonts requests are small and fast, and the font files were the one
  // cross-origin resource the offline cache genuinely served — keep them.
  it.each([
    'https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;700&display=swap',
    'https://fonts.gstatic.com/s/notosansjp/v53/abc.woff2'
  ])('still handles allowlisted Google Fonts request %s', (url) => {
    const respondWith = dispatch(url);
    expect(respondWith).toHaveBeenCalledTimes(1);
  });

  it('ignores non-GET requests', () => {
    const respondWith = dispatch(`${self.location.origin}/api/x`, 'POST');
    expect(respondWith).not.toHaveBeenCalled();
  });

  // Cross-origin downloads (external catalogs, Google Drive alt=media, WebDAV,
  // OneDrive, MEGA) must NOT be proxied through the service worker. Firefox
  // terminates an idle service worker ~30s after respondWith() settles, which
  // aborts any response body still streaming through it ("Error in input
  // stream" / "A ServiceWorker intercepted the request and encountered an
  // unexpected error"). Not calling respondWith() lets the browser fetch
  // natively with the SW out of the data path.
  it.each([
    'https://catalog.example.net/manga/Foo/Vol%201.cbz',
    'https://www.googleapis.com/drive/v3/files/abc?alt=media',
    'https://www.googleapis.com/drive/v3/files/abc?fields=size',
    'https://cloud.example.com/remote.php/dav/files/u/manga/v1.cbz',
    'https://graph.microsoft.com/v1.0/me/drive/items/x/content',
    'https://g.api.mega.co.nz/cs'
  ])('does not intercept cross-origin request %s', (url) => {
    const respondWith = dispatch(url);
    expect(respondWith).not.toHaveBeenCalled();
  });
});
