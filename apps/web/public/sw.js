// TensorSquare's service worker: present so the app can be installed (PWA from day one).
// It caches nothing: every page and API call goes to the server as usual.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
