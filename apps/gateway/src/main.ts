import { inheritedFd } from '@tensorsquare/contracts';
import { createGateway, gatewayStats, type Route } from './gateway.js';
import { readRoutes } from './routes.js';

// The gateway process (deploy/systemd/tensor-gateway.service). TG_CONFIG_DIR (the Squares' config), TG_LISTEN_HOST and
// TG_PORT (loopback; the tunnel's connector points here), TG_PER_CLIENT_PER_MINUTE. Routes are re-read every 30 s and on
// SIGHUP, so a new Square or a new public address needs no restart.

const configDir = process.env.TG_CONFIG_DIR ?? '/srv/tensorsquare/config';
const host = process.env.TG_LISTEN_HOST ?? '127.0.0.1';
const port = Number(process.env.TG_PORT ?? 7400);
const perClient = Number(process.env.TG_PER_CLIENT_PER_MINUTE ?? 600);
const log = (msg: string) => console.log(JSON.stringify({ level: 'warn', msg: 'gateway', detail: msg }));

// The TensorSquare directory's public reads (B13): TG_COMMONS_HOST, if set, goes to the host's Commons (127.0.0.1:7402),
// which takes writes only from Squares on this host (never what the gateway forwards).
const commonsHost = process.env.TG_COMMONS_HOST?.trim().toLowerCase() || null;
const withCommons = (m: Map<string, Route>) => {
  if (commonsHost && !m.has(commonsHost)) m.set(commonsHost, { host: commonsHost, handle: 'commons', port: Number(process.env.TG_COMMONS_PORT ?? 7402) });
  return m;
};
let routes: Map<string, Route> = withCommons(readRoutes(configDir, log));
const reload = () => {
  routes = withCommons(readRoutes(configDir, log));
};
setInterval(reload, 30_000).unref();
process.on('SIGHUP', reload);

// The web apps a Square serves, served the same for hosts that are no Square (QC33-5).
const webDir = process.env.TG_WEB_DIR ?? '/srv/tensorsquare/src/apps/web/dist';
const bankWebDir = process.env.TG_BANK_WEB_DIR ?? '/srv/tensorsquare/src/bank/apps/web/dist';
const server = createGateway({ routes: () => routes, perClientPerMinute: perClient, webDir, bankWebDir });
// Its counters, into this process's own log on request (`systemctl kill -s USR1 tensor-gateway`): never over HTTP (QC-a1-34).
process.on('SIGUSR1', () => console.log(JSON.stringify({ level: 'info', msg: 'gateway stats', ...gatewayStats(server) })));
// Under systemd its port is a socket systemd holds (tensor-gateway.socket, QC35-1).
const fd = inheritedFd(port);
const started = () => console.log(JSON.stringify({ level: 'info', msg: 'gateway started', host, port, socket: fd === null ? 'own' : 'systemd', routes: routes.size }));
if (fd === null) server.listen(port, host, started);
else server.listen({ fd }, started);
const stop = () => {
  server.close(() => process.exit(0));
  // Open event streams don't hold a restart up.
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
