const scope = self.registration.scope;
const base = new URL(scope);
const cacheName = 'hv-83815-config-v2:' + scope;
const legacyCacheName = 'hv-83812-manual-v1:' + scope;
const configUrl = new URL('config.js', scope).href;
const shell = ['index.html', 'pilot.css', 'client.js', 'mqtt.js', 'manifest.webmanifest']
  .map(path => new URL(path, scope).href);

async function loadConfig(request) {
  const fresh = await fetch(request, { cache: 'no-store' }).catch(() => undefined);
  const cache = await caches.open(cacheName);
  if (fresh?.ok) {
    await cache.put(configUrl, fresh.clone()).catch(() => {});
    return fresh;
  }

  const current = await cache.match(configUrl);
  if (current) return current;
  const previous = await caches.match(configUrl, { cacheName: legacyCacheName });
  if (previous) {
    await cache.put(configUrl, previous.clone()).catch(() => {});
    return previous;
  }
  return fresh ?? Response.error();
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(shell);
    const config = await loadConfig(new Request(configUrl));
    if (!config.ok) throw Error('Pilot config unavailable');
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    if (await caches.match(configUrl, { cacheName })) await caches.delete(legacyCacheName);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== base.origin) return;
  if (url.href === configUrl) {
    event.respondWith(loadConfig(event.request));
  } else if (event.request.mode === 'navigate' && url.pathname === base.pathname) {
    event.respondWith(fetch(event.request).catch(() => caches.match(shell[0], { cacheName })));
  } else if (shell.includes(url.href)) {
    event.respondWith(caches.match(event.request, { cacheName }).then(response => response ?? fetch(event.request)));
  }
});

const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
function parseNotice(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).sort().join(',') !== 'conversationId,subscriptionId' ||
      typeof data.subscriptionId !== 'string' || !identifier.test(data.subscriptionId) ||
      typeof data.conversationId !== 'string' || !identifier.test(data.conversationId)) return null;
  return data;
}
function currentSubscriptionId() {
  return new Promise(resolve => {
    const open = indexedDB.open('hv-83812-manual-device', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('state');
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction('state').objectStore('state').get('subscription');
      request.onerror = () => { db.close(); resolve(null); };
      request.onsuccess = () => { db.close(); resolve(request.result ?? null); };
    };
  });
}
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let notice;
    try { notice = parseNotice(event.data?.json()); } catch { return; }
    if (!notice || notice.subscriptionId !== await currentSubscriptionId()) return;
    await self.registration.showNotification('幸福传声筒', {
      body: '你有一条新消息',
      data: notice,
      tag: 'hv:' + notice.subscriptionId + ':' + notice.conversationId,
    });
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const notice = parseNotice(event.notification.data);
    if (!notice || notice.subscriptionId !== await currentSubscriptionId()) return;
    const destination = new URL(scope);
    destination.searchParams.set('conversation', notice.conversationId);
    await self.clients.openWindow(destination.href);
  })());
});
