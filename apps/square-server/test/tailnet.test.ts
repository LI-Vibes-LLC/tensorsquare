import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createOwner } from '../src/auth/owner.js';
import { newTotpSecret } from '../src/auth/totp.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import type { Square } from '../src/square.js';

// The owner reaches the Square on a second name (for example the server's tailnet name via `tailscale serve`). A host from
// TS_EXTRA_ORIGINS is served like the public one, and sign-in from it passes the origin check; any other host is still
// refused.

const TAILNET = 'https://tensorbank.tail1234.ts.net';

let sq: Square | undefined;
let server: http.Server | undefined;

afterEach(async () => {
  if (server) await new Promise((r) => server!.close(r));
  if (sq) closeSquare(sq);
  server = sq = undefined;
});

async function start(extraOrigins?: string): Promise<number> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-tailnet-'));
  sq = openSquare(loadConfig({ TS_HANDLE: 'ada', TS_DATA_DIR: dir, TS_PORT: '7999', TS_PUBLIC_URL: 'https://ada.example.com', TS_CUSTODY: 'dev', ...(extraOrigins ? { TS_EXTRA_ORIGINS: extraOrigins } : {}) }));
  await createOwner(sq.db, sq.sealer, { username: 'ada', password: 'correct horse battery', totpSecret: newTotpSecret() });
  server = createApp(sq).listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  return (server.address() as AddressInfo).port;
}

function send(port: number, host: string, opts: { method?: string; path?: string; origin?: string; body?: string } = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = { host, 'content-type': 'application/json' };
    if (opts.origin) headers.origin = opts.origin;
    const req = http.request({ host: '127.0.0.1', port, path: opts.path ?? '/healthz', method: opts.method ?? 'GET', headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

describe('extra origin hosts', () => {
  it('serves the host of each extra origin and refuses others', async () => {
    const port = await start(`http://127.0.0.1:7420,${TAILNET}`);
    expect(await send(port, 'ada.example.com')).toBe(200);
    expect(await send(port, 'tensorbank.tail1234.ts.net')).toBe(200);
    expect(await send(port, 'tensorbank.tail1234.ts.net:443')).toBe(200);
    expect(await send(port, 'other.tail1234.ts.net')).toBe(403);
    expect(await send(port, 'evil.example')).toBe(403);
  });

  it('refuses the tailnet name when it is not an extra origin', async () => {
    const port = await start();
    expect(await send(port, 'tensorbank.tail1234.ts.net')).toBe(403);
  });

  it('lets sign-in from the tailnet origin past the origin check, and no other', async () => {
    const port = await start(TAILNET);
    const login = (origin: string) => send(port, 'tensorbank.tail1234.ts.net', { method: 'POST', path: '/api/v1/session', origin, body: JSON.stringify({ password: 'wrong password here', code: '000000' }) });
    const ok = await login(TAILNET);
    expect(ok).not.toBe(403);
    expect(ok).toBeLessThan(500);
    expect(await login('https://evil.example')).toBe(403);
  });
});
