const CACHE_NAME = 'krikbuzz-shell-v1'
const CACHE_PREFIX = 'krikbuzz-shell-'
const APP_ASSETS = ['/favicon.svg', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png']

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    const response = await fetch('/index.html', { cache: 'reload' })
    if (!response.ok) throw new Error(`Could not cache the app shell (${response.status}).`)
    await cache.put('/index.html', response.clone())
    const html = await response.text()
    const assets = [...html.matchAll(/(?:src|href)="([^"]*\/assets\/[^"]+)"/g)].map((match) => match[1])
    await Promise.all([...APP_ASSETS, ...assets].map(async (url) => {
      const asset = await fetch(url, { cache: 'reload' })
      if (!asset.ok) throw new Error(`Could not cache app asset ${url} (${asset.status}).`)
      await cache.put(url, asset)
    }))
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys()
    await Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
      .map((name) => caches.delete(name)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      url.pathname.startsWith('/api/') || url.pathname === '/ws' ||
      request.headers.has('authorization')) return

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(async (response) => {
      if (response.ok) {
        const cache = await caches.open(CACHE_NAME)
        await cache.put('/index.html', response.clone())
        return response
      }
      const cached = await caches.match('/index.html')
      if (cached) return cached
      return Response.error()
    }).catch(async () => {
      const cached = await caches.match('/index.html')
      if (cached) return cached
      return Response.error()
    }))
    return
  }

  if (!url.pathname.startsWith('/assets/') && !APP_ASSETS.includes(url.pathname)) return
  event.respondWith((async () => {
    const cached = await caches.match(request, { ignoreVary: true })
    if (cached) return cached
    const response = await fetch(request)
    if (response.ok && !response.headers.has('set-cookie')) {
      const cache = await caches.open(CACHE_NAME)
      await cache.put(request, response.clone())
    }
    return response
  })())
})
