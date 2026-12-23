// Runs in the phone's browser when a ping comes, also when the Square is closed. The ping is empty: the words come from the Square itself, over its private address.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => e.waitUntil((async () => {
  let title = 'An agent is waiting for you', body = 'Open the Square to answer.';
  try {
    const r = await fetch('/api/waiting', { signal: AbortSignal.timeout(6000) });
    if (r.ok) {
      const w = await r.json();
      // Answered meanwhile, somewhere else. A browser wants something to be shown all the same.
      if (!w.n) (title = 'Nothing waits any more'), (body = 'It was answered.');
      else (title = w.n > 1 ? `${w.n} agents are waiting for you` : title), (body = w.title ?? body);
    }
  } catch { /* the phone is not on the private network: the plain words do */ }
  await self.registration.showNotification(title, { body, tag: 'waiting', icon: '/icon-180.png', badge: '/icon-180.png' });
})()));
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((l) => (l[0] ? l[0].focus().then((c) => c.navigate?.('/#make')) : self.clients.openWindow('/#make'))));
});
