const scope = self.registration.scope;
const base = new URL(scope);
const cacheName = 'hv-83812-manual-v1:' + scope;
const shell = ['index.html', 'pilot.css', 'client.js', 'config.js', 'mqtt.js', 'manifest.webmanifest']
  .map(path => new URL(path, scope).href);

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(shell)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== base.origin) return;
  if (event.request.mode === 'navigate' && url.pathname === base.pathname) {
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
