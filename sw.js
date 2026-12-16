// Temporary shutdown: remove Velvet's offline worker and its app-shell cache.
self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(key => key.startsWith('velvet-studio-'))
        .map(key => caches.delete(key))
    );
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: 'window' });
    for (const client of clients) {
      try {
        await client.navigate(client.url);
      } catch {
        // The page can be refreshed manually if navigation is unavailable.
      }
    }
  })());
});
