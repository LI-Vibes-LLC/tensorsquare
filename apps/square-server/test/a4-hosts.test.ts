import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { clientAddress } from '../src/ops/client-address.js';
import { securityHeaders } from '../src/headers.js';
import { isHealthPath } from '../src/ops/metrics.js';
import type { Square } from '../src/square.js';

// A4: the image on Railway and Fly.
// H1: a host's own health check arrives under its own name (Railway's Host is healthcheck.railway.app), so in the image
//     /healthz is answered before the Host check; everything else keeps it, and outside the image nothing changes.
// H2: TS_CLIENT_IP_HEADER, the one header a host's proxy sets to the visitor's address: never X-Forwarded-For.

let sq: Square | undefined;
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
  if (sq) closeSquare(sq);
  sq = undefined;
});

const BANK = { TS_BANK_ADMIN_URL: 'http://127.0.0.1:7422/', TS_BANK_MCP_URL: 'http://127.0.0.1:7421/mcp' };
const base = { TS_HANDLE: 'ada', TS_PUBLIC_URL: 'https://ada.example.com', TS_CUSTODY: 'dev' };

async function listen(app: express.Express): Promise<number> {
  const s = app.listen(0, '127.0.0.1');
  servers.push(s);
  await new Promise((r) => s.once('listening', r));
  return (s.address() as AddressInfo).port;
}

async function serve(env: Record<string, string>): Promise<number> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a4-hosts-'));
  sq = openSquare(loadConfig({ ...base, TS_DATA_DIR: dir, ...env }));
  return listen(createApp(sq));
}

/** A request with headers fetch won't send (Host). */
function call(port: number, p: string, headers: Record<string, string>, method = 'GET'): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('H1: the image answers a host’s health check under any Host', () => {
  it('TS_HEALTH=full: /healthz answers {ok} whatever the Host; every other path still refuses a foreign Host', async () => {
    const port = await serve({ TS_HEALTH: 'full', ...BANK });
    for (const host of ['healthcheck.railway.app', '[fdaa:0:1::2]:8080', '172.19.0.2:8080', 'ada.example.com']) {
      const r = await call(port, '/healthz', { host });
      expect(r.status, host).toBe(503); // no worker yet: unhealthy, but answered, not refused
      expect(r.body, host).toBe('{"ok":false}');
    }
    for (const p of ['/api/v1/session', '/', '/mcp', '/healthz/', '/healthz?x=1']) {
      const r = await call(port, p, { host: 'healthcheck.railway.app' });
      if (p.startsWith('/healthz')) expect(r.body, p).toBe('{"ok":false}'); // Express's own path matching: the same route
      else expect(r.status, p).toBe(403);
    }
    expect((await call(port, '/api/v1/session', { host: 'ada.example.com' })).status).toBe(200);
  });

  it('a4-10, a4-31: a health answer carries the security headers; every spelling Express routes is kept out of the numbers', async () => {
    const port = await serve({ TS_HEALTH: 'full', ...BANK });
    const want = Object.keys(securityHeaders({ publicUrl: base.TS_PUBLIC_URL }));
    expect(want.length).toBeGreaterThan(0);
    for (const p of ['/healthz', '/HealthZ', '/healthz/']) {
      const r = await call(port, p, { host: 'healthcheck.railway.app' });
      expect(r.body, p).toBe('{"ok":false}');
      for (const k of want) expect(r.headers[k.toLowerCase()], `${p} ${k}`).toBeDefined();
    }
    for (const p of ['/healthz', '/HEALTHZ', '/healthz/']) expect(isHealthPath(p), p).toBe(true);
    for (const p of ['/healthzx', '/x/healthz', '/healthz//']) expect(isHealthPath(p), p).toBe(false);
  });

  it('without TS_HEALTH (systemd, the live release): /healthz keeps the Host check (OS-7)', async () => {
    const port = await serve(BANK);
    expect((await call(port, '/healthz', { host: 'healthcheck.railway.app' })).status).toBe(403);
    expect(await call(port, '/healthz', { host: 'ada.example.com' })).toMatchObject({ status: 200, body: '{"ok":true}' });
  });
});

describe('H2: TS_CLIENT_IP_HEADER', () => {
  const b = { ...base, TS_DATA_DIR: os.tmpdir() };
  it('is fly-client-ip or x-real-ip, exactly, or unset; never beside TS_TRUST_PROXY', () => {
    expect(loadConfig(b).clientIpHeader).toBe(null);
    expect(loadConfig({ ...b, TS_CLIENT_IP_HEADER: 'fly-client-ip' }).clientIpHeader).toBe('fly-client-ip');
    expect(loadConfig({ ...b, TS_CLIENT_IP_HEADER: 'x-real-ip' }).clientIpHeader).toBe('x-real-ip');
    for (const v of ['', ' ', 'X-Real-IP', 'x-forwarded-for', 'cf-connecting-ip', 'forwarded', 'toString', '__proto__', 'x-real-ip ']) {
      expect(() => loadConfig({ ...b, TS_CLIENT_IP_HEADER: v }), v).toThrow(/TS_CLIENT_IP_HEADER must be fly-client-ip \(Fly\) or x-real-ip \(Railway\), or unset/);
    }
    expect(() => loadConfig({ ...b, TS_CLIENT_IP_HEADER: 'x-real-ip', TS_TRUST_PROXY: '1' })).toThrow(/set one, not both/);
  });

  /** An app with only the middleware, echoing what the rest of the app would see. */
  async function echo(header: 'fly-client-ip' | 'x-real-ip'): Promise<number> {
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use(clientAddress(header));
    app.get('/', (req, res) => void res.json({ ip: req.ip, protocol: req.protocol, secure: req.secure, xff: req.headers['x-forwarded-for'] ?? null, fwd: req.headers.forwarded ?? null }));
    return listen(app);
  }
  const seen = async (port: number, headers: Record<string, string>) => JSON.parse((await call(port, '/', headers)).body) as { ip: string; protocol: string; secure: boolean; xff: string | null; fwd: string | null };

  it("the visitor's address is that one header, never X-Forwarded-For; anything else is the connection's own address", async () => {
    const fly = await echo('fly-client-ip');
    expect(await seen(fly, { 'fly-client-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.9, 203.0.113.7, 192.0.2.1', 'x-forwarded-proto': 'https' })).toEqual({ ip: '203.0.113.7', protocol: 'https', secure: true, xff: null, fwd: null });
    expect((await seen(fly, { 'fly-client-ip': '2001:db8::7' })).ip).toBe('2001:db8::7');
    // A spoofed list, a name, two values, nothing: the connection's address (here loopback), never the visitor's choice.
    for (const h of <Record<string, string>[]>[{ 'x-forwarded-for': '198.51.100.9' }, { 'fly-client-ip': 'evil.example' }, { 'fly-client-ip': '203.0.113.7, 198.51.100.9' }, { 'fly-client-ip': '' }, { 'x-real-ip': '203.0.113.7' }, { forwarded: 'for=198.51.100.9' }]) {
      const s = await seen(fly, h);
      expect(s.ip, JSON.stringify(h)).toBe('127.0.0.1');
      expect(s.xff).toBe(null);
      expect(s.fwd).toBe(null);
    }
    const railway = await echo('x-real-ip');
    expect(await seen(railway, { 'x-real-ip': '203.0.113.8', 'fly-client-ip': '198.51.100.9', 'x-forwarded-for': '198.51.100.9', 'x-forwarded-proto': 'https' })).toMatchObject({ ip: '203.0.113.8', protocol: 'https' });
    expect((await seen(railway, { 'x-real-ip': '203.0.113.8' })).protocol).toBe('http');
  });

  it('in the Square: rate limits key on that header, not on a list a visitor wrote', async () => {
    const port = await serve({ TS_CLIENT_IP_HEADER: 'x-real-ip' });
    // /mcp without a key is limited per address (300 a minute); its draft-8 RateLimit header says what is left (r=).
    const left = async (h: Record<string, string>) => {
      const r = await call(port, '/mcp', { host: 'ada.example.com', 'content-type': 'application/json', ...h }, 'POST');
      const line = String(r.headers['ratelimit'] ?? '');
      const m = /;\s*r=(\d+)/.exec(line);
      expect(m, line).not.toBe(null);
      return Number(m![1]);
    };
    expect(await left({ 'x-real-ip': '203.0.113.7' })).toBe(299);
    expect(await left({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' })).toBe(298); // the same visitor
    expect(await left({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.2' })).toBe(297);
    expect(await left({ 'x-real-ip': '203.0.113.99' })).toBe(299); // another visitor: a bucket of its own
    expect(await left({ 'x-forwarded-for': '198.51.100.3' })).toBe(299); // no header: the connection's own bucket
    expect(await left({ 'x-forwarded-for': '198.51.100.4' })).toBe(298); // and a written list doesn't open another
  });
});
