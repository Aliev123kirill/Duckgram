import pause from '@helpers/schedulers/pause';

const ctx = self as any as ServiceWorkerGlobalScope;
export const CACHE_ASSETS_NAME = 'cachedAssets';
export const DUCKGRAM_ASSETS_CACHE = 'duckgram-assets-__DG_ASSET_STAMP__';

function isCorrectResponse(response: Response) {
  return response.ok && response.status === 200;
}

function timeoutRace<T extends Promise<any>>(promise: T) {
  return Promise.race([
    promise,
    pause(5000).then(() => Promise.reject())
  ]);
}

function dgHashed(event: FetchEvent) {
  try {
    const t = new URL(event.request.url);
    if(t.origin !== ctx.location.origin || /\/index\.worker-/.test(t.pathname)) return false;
    const n = t.pathname.match(/\/([^/]+)-([A-Za-z0-9_-]{8})\.(?:js|css|woff2?|ttf|otf|png|jpe?g|gif|svg|webp|avif|wasm)$/i);
    return !!n && /[A-Z0-9]/.test(n[2]);
  } catch(e) {
    return false;
  }
}

async function dgCacheMatch(event: FetchEvent) {
  try {
    const t = await timeoutRace(ctx.caches.open(DUCKGRAM_ASSETS_CACHE));
    const n = await timeoutRace(t.match(event.request, {ignoreVary: true}));
    if(n && isCorrectResponse(n)) return n;
  } catch(e) {}
  return null;
}

async function dgCachePut(event: FetchEvent, response: Response) {
  try {
    const n = await timeoutRace(ctx.caches.open(DUCKGRAM_ASSETS_CACHE));
    await timeoutRace(n.put(event.request, response.clone()));
  } catch(e) {}
}

function dgNoCache(event: FetchEvent) {
  try {
    return /\/index\.worker-/.test(new URL(event.request.url).pathname);
  } catch(e) {
    return false;
  }
}

export async function requestCache(event: FetchEvent) {
  if(dgNoCache(event)) return fetch(event.request);

  if(dgHashed(event)) {
    const t = await dgCacheMatch(event);
    if(t) return t;
    try {
      const n = await fetch(event.request);
      if(isCorrectResponse(n)) {
        await dgCachePut(event, n);
        return n;
      }
      const r = await dgCacheMatch(event);
      if(r) return r;
      return n;
    } catch(e) {
      const r = await dgCacheMatch(event);
      if(r) return r;
      throw e;
    }
  }

  try {
    const t = await timeoutRace(fetch(event.request));
    if(isCorrectResponse(t)) {
      await dgCachePut(event, t);
      return t;
    }
    const n = await dgCacheMatch(event);
    if(n) return n;
    return t;
  } catch(e) {
    const n = await dgCacheMatch(event);
    if(n) return n;
    return fetch(event.request);
  }
}
