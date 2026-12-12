import { inheritedFd } from '@tensorsquare/contracts';
import { createApp } from './app.js';
import { closeSquare, openSquare } from './boot.js';
import { startFeedDispatch } from './feeds/dispatch.js';

// The square process: the owner's app, /api/v1, /mcp and /a2a for one Square. Under systemd its port is a socket
// systemd holds (tensorsquare@.socket, QC35-1); run by hand, it binds the port itself.

const sq = openSquare();
const app = createApp(sq);
const fd = inheritedFd(sq.config.port);
const ready = () => {
  console.log(JSON.stringify({ level: 'info', msg: 'listening', handle: sq.config.handle, host: sq.config.listenHost, port: sq.config.port, socket: fd === null ? 'own' : 'systemd', custody: sq.journal.custody.kind }));
};
const server = fd === null ? app.listen(sq.config.port, sq.config.listenHost, ready) : app.listen({ fd }, ready);
// Each body has its own deadline (uploads.ts bodyDeadline, QC63-3: 60 s, or two hours for an export import); this is a
// backstop above both.
server.requestTimeout = 2 * 3_600_000 + 60_000;
server.headersTimeout = 20_000;

// The website update after a feed publishes (feeds/dispatch.ts): this process only, which holds the vault key.
const dispatch = startFeedDispatch(sq);

const stop = () => {
  dispatch.stop();
  server.close(() => {
    closeSquare(sq);
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
