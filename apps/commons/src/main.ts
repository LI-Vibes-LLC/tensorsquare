import path from 'node:path';
import { inheritedFd } from '@tensorsquare/contracts';
import { createCommons, openStore } from './commons.js';

// The Commons process (deploy/systemd/tensor-commons.service). TC_STATE_DIR (its state directory: commons.db),
// TC_LISTEN_HOST and TC_PORT (loopback, 7402; a socket systemd holds). The gateway may route a public hostname here
// (TG_COMMONS_HOST) for the directory's reads.

const stateDir = process.env.TC_STATE_DIR ?? '/var/lib/tensor-commons';
const host = process.env.TC_LISTEN_HOST ?? '127.0.0.1';
const port = Number(process.env.TC_PORT ?? 7402);
const db = openStore(path.join(stateDir, 'commons.db'));
const server = createCommons(db);
const fd = inheritedFd(port);
const started = () => console.log(JSON.stringify({ level: 'info', msg: 'commons started', host, port, socket: fd === null ? 'own' : 'systemd' }));
if (fd === null) server.listen(port, host, started);
else server.listen({ fd }, started);
const stop = () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
