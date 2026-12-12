// TensorBank's service worker: present so the GUI can be installed as an app (and receive shares).
// It caches nothing: every page and API call goes to the server as usual.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});