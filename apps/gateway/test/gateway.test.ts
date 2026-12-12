import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { NOT_FOUND_BODY } from '@tensorsquare/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGateway, gatewayStats, notFoundHeaders, type Route } from '../src/gateway.js';
import { readRoutes } from '../src/routes.js';

// tensor-gateway (B10): routing by host, the not-found answer for any other, the client's address, limits, streams.

let upstream: http.Server;
let gw: http.Server;
let gwPort = 0;
let upPort = 0;
let seen: { headers: http.IncomingHttpHeaders; url: string; body: string }[] = [];
let routes = new Map<string, Route>();
let now = 1_000_000;

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

beforeEach(async () => {
  seen = [];
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ headers: req.headers, url: req.url ?? '', body });
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        setTimeout(() => res.end('data: two\n\n'), 50);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-square': 'yes' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
  });
  upPort = await listen(upstream);
  routes = new Map([['square.example.com', { host: 'square.example.com', handle: 'tom', port: upPort }]]);
  gw = createGateway({ routes: () => routes, perClientPerMinute: 5, now: () => now });
  gwPort = await listen(gw);
});

afterEach(async () => {
  gw.closeAllConnections();
  upstream.closeAllConnections();
  await new Promise((r) => gw.close(r));
  await new Promise((r) => upstream.close(r));
});

function get(host: string, p: string, headers: Record<string, string> = {}, method = 'GET', body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gwPort, path: p, method, headers: { host, ...headers } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('B10: tensor-gateway', () => {
  it('hands a Square its own host, with the client as the only forwarded address', async () => {
    const r = await get('Square.Example.com', '/api/v1/session?x=1', { 'x-forwarded-for': '198.51.100.7', 'cf-connecting-ip': '203.0.113.9', cookie: 'ts=abc' }, 'POST', '{"a":1}');
    expect(r.status).toBe(200);
    expect(r.headers['x-square']).toBe('yes');
    expect(seen[0]!.url).toBe('/api/v1/session?x=1');
    expect(seen[0]!.body).toBe('{"a":1}');
    expect(seen[0]!.headers['x-forwarded-for']).toBe('203.0.113.9');
    expect(seen[0]!.headers['x-forwarded-proto']).toBe('https');
    expect(seen[0]!.headers.host).toBe('Square.Example.com');
    expect(seen[0]!.headers.cookie).toBe('ts=abc');
  });

  it('answers any other host exactly as a Square answers an unknown address', async () => {
    for (const host of ['other.example.com', 'bad host', '']) {
      const r = await get(host, '/nothing-here');
      expect(r.status).toBe(404);
      expect(r.body).toBe(NOT_FOUND_BODY);
      for (const [k, v] of Object.entries(notFoundHeaders())) expect(r.headers[k]).toBe(v);
    }
    expect(seen).toHaveLength(0);
  });

  it('limits each client per minute, across Squares, and lets it go again next minute', async () => {
    const ip = { 'cf-connecting-ip': '198.51.100.7' };
    for (let i = 0; i < 5; i++) expect((await get('square.example.com', '/', ip)).status).toBe(200);
    const limited = await get('other.example.com', '/', ip);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await get('square.example.com', '/', { 'cf-connecting-ip': '198.51.100.8' })).status).toBe(200);
    now += 60_000;
    expect((await get('square.example.com', '/', ip)).status).toBe(200);
  });

  it('streams an event stream as it comes', async () => {
    const r = await get('square.example.com', '/stream');
    expect(r.headers['content-type']).toBe('text/event-stream');
    expect(r.body).toBe('data: one\n\ndata: two\n\n');
  });

  it('a Square that is down, or too slow to answer a read, answers as no Square (QC46-4); its own health is on loopback only', async () => {
    routes = new Map([['square.example.com', { host: 'square.example.com', handle: 'tom', port: 1 }]]);
    const down = await get('square.example.com', '/nothing-here');
    const none = await get('nobody.example.com', '/nothing-here');
    expect({ status: down.status, body: down.body }).toEqual({ status: 404, body: NOT_FOUND_BODY });
    expect({ status: none.status, body: none.body }).toEqual({ status: 404, body: NOT_FOUND_BODY });
    const h = await get('127.0.0.1', '/__gateway/healthz');
    expect(h.status).toBe(200);
    // Only "healthy" on every ingress (QC-a1-34): the counters are the process's own, for its log (SIGUSR1).
    expect(JSON.parse(h.body)).toEqual({ ok: true });
    expect(gatewayStats(gw)).toMatchObject({ routes: 1, unavailable: 1 });
    expect((await get('square.example.com', '/__gateway/healthz', { 'cf-connecting-ip': '203.0.113.9' })).status).toBe(404);
    // A Square that takes the request and never answers it.
    const hung = http.createServer(() => undefined);
    const hungPort = await listen(hung);
    const g = createGateway({ routes: () => new Map([['slow.example.com', { host: 'slow.example.com', handle: 'slow', port: hungPort }]]), perClientPerMinute: 100, upstreamReadMs: 200 });
    const gPort = await listen(g);
    try {
      const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: gPort, path: '/profile', headers: { host: 'slow.example.com' } }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
        });
        req.on('error', reject);
        req.end();
      });
      expect(r).toEqual({ status: 404, body: NOT_FOUND_BODY });
    } finally {
      g.closeAllConnections();
      hung.closeAllConnections();
      await new Promise((r) => g.close(r));
      await new Promise((r) => hung.close(r));
    }
  });

  it('reads routes from the Squares’ config: public https hosts only, and never a host two Squares claim', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
    fs.writeFileSync(path.join(dir, 'tom.env'), 'TS_HANDLE=tom\nTS_PORT=7420\nTS_PUBLIC_URL=https://Square.Example.com\n');
    fs.writeFileSync(path.join(dir, 'ada.env'), 'TS_PORT=7430\nTS_PUBLIC_URL=http://127.0.0.1:7430\n');
    fs.writeFileSync(path.join(dir, 'eve.env'), 'TS_PORT=7440\nTS_PUBLIC_URL=https://twin.example.com\n');
    fs.writeFileSync(path.join(dir, 'mal.env'), 'TS_PORT=7450\nTS_PUBLIC_URL=https://twin.example.com\n');
    fs.writeFileSync(path.join(dir, 'Bad.env'), 'TS_PORT=7460\nTS_PUBLIC_URL=https://bad.example.com\n');
    const logged: string[] = [];
    const r = readRoutes(dir, (m) => logged.push(m));
    expect([...r.keys()]).toEqual(['square.example.com']);
    expect(r.get('square.example.com')).toEqual({ host: 'square.example.com', handle: 'tom', port: 7420 });
    expect(logged.join()).toMatch(/twin\.example\.com.*serving neither/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('QC5-2: one passkey domain per host', () => {
  it('serves Squares that agree on their passkey domain, and none under one some of them don’t use', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'));
    const conf = (name: string, lines: string[]) => fs.writeFileSync(path.join(dir, `${name}.env`), `${lines.join('\n')}\n`);
    conf('ada', ['TS_PORT=7420', 'TS_PUBLIC_URL=https://ada.good.example', 'TS_PASSKEY_RP_ID=good.example']);
    conf('bob', ['TS_PORT=7430', 'TS_PUBLIC_URL=https://bob.good.example', 'TS_PASSKEY_RP_ID=good.example']);
    conf('cat', ['TS_PORT=7440', 'TS_PUBLIC_URL=https://cat.mixed.example', 'TS_PASSKEY_RP_ID=mixed.example']);
    conf('dot', ['TS_PORT=7450', 'TS_PUBLIC_URL=https://dot.mixed.example']);
    conf('eve', ['TS_PORT=7460', 'TS_PUBLIC_URL=https://eve.elsewhere.example']);
    const logged: string[] = [];
    const r = readRoutes(dir, (m) => logged.push(m));
    expect([...r.keys()].sort()).toEqual(['ada.good.example', 'bob.good.example', 'eve.elsewhere.example']);
    expect(r.get('ada.good.example')?.passkeyRpId).toBe('good.example');
    expect(logged.join()).toMatch(/mixed\.example.*serving none/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('QC35-1: sockets systemd holds', () => {
  it('finds its socket by port, and only when systemd passed it to this process', async () => {
    const { inheritedFd } = await import('@tensorsquare/contracts');
    const pid = String(process.pid);
    expect(inheritedFd(7421, { LISTEN_PID: pid, LISTEN_FDS: '2', LISTEN_FDNAMES: '7421:7422' })).toBe(3);
    expect(inheritedFd(7422, { LISTEN_PID: pid, LISTEN_FDS: '2', LISTEN_FDNAMES: '7421:7422' })).toBe(4);
    expect(inheritedFd(7400, { LISTEN_PID: pid, LISTEN_FDS: '2', LISTEN_FDNAMES: '7421:7422' })).toBeNull();
    expect(inheritedFd(7421, { LISTEN_PID: '1', LISTEN_FDS: '2', LISTEN_FDNAMES: '7421:7422' })).toBeNull();
    expect(inheritedFd(7421, {})).toBeNull();
  });
});

describe('QC41-1: refused upgrades', () => {
  it('are closed by the gateway, even if the client keeps its side open', async () => {
    const net = await import('node:net');
    const closed = await new Promise<boolean>((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port: gwPort, allowHalfOpen: true }, () => {
        s.write('GET /ws HTTP/1.1\r\nHost: other.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      });
      s.on('data', () => undefined);
      // The server's side closing ('end': this client keeps its own open on purpose).
      s.on('end', () => resolve(true));
      s.on('close', () => resolve(true));
      setTimeout(() => {
        s.destroy();
        resolve(false);
      }, 3000);
    });
    expect(closed).toBe(true);
    // And the gateway holds nothing of it.
    await new Promise((r) => setTimeout(r, 100));
    expect(await new Promise<number>((r) => gw.getConnections((_e, n) => r(n)))).toBe(0);
  });
});
