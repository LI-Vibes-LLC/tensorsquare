import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { closeSquare, createApp, loadConfig, openSquare, type Square } from '@tensorsquare/square-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGateway, type Route } from '../src/gateway.js';

// QC33-5: to someone not signed in, a Square's address and an address that is no Square answer alike, path for path:
// a real Square behind the gateway, against the gateway's own answer for a host it doesn't serve.

let dir: string;
let sq: Square;
let square: http.Server;
let gw: http.Server;
let gwPort = 0;

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stealth-'));
  const web = path.join(dir, 'web');
  const bankWeb = path.join(dir, 'bank-web');
  fs.mkdirSync(path.join(web, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(bankWeb, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>TensorSquare</title>');
  fs.writeFileSync(path.join(web, 'sw.js'), 'self.addEventListener("fetch", () => {});');
  fs.writeFileSync(path.join(web, 'assets', 'app.js'), 'console.log(1);');
  fs.writeFileSync(path.join(bankWeb, 'index.html'), '<!doctype html><title>TensorBank</title>');
  fs.writeFileSync(path.join(bankWeb, 'assets', 'b.js'), 'console.log(2);');
  const port = await new Promise<number>((r) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => r(p));
    });
  });
  sq = openSquare(
    loadConfig({
      TS_HANDLE: 'hidden',
      TS_DATA_DIR: path.join(dir, 'data'),
      TS_PORT: String(port),
      TS_PUBLIC_URL: 'https://square.example.com',
      TS_WEB_DIR: web,
      TS_BANK_ADMIN_URL: 'http://127.0.0.1:9/',
      TS_BANK_MCP_URL: 'http://127.0.0.1:9/mcp',
      TS_BANK_WEB_DIR: bankWeb,
      TS_CUSTODY: 'dev',
    }),
  );
  square = createApp(sq).listen(port, '127.0.0.1');
  await new Promise((r) => square.once('listening', r));
  const routes = new Map<string, Route>([['square.example.com', { host: 'square.example.com', handle: 'hidden', port }]]);
  gw = createGateway({ routes: () => routes, perClientPerMinute: 10_000, webDir: web, bankWebDir: bankWeb });
  gwPort = await listen(gw);
});

afterAll(async () => {
  gw.closeAllConnections();
  square.closeAllConnections();
  await new Promise((r) => gw.close(r));
  await new Promise((r) => square.close(r));
  closeSquare(sq);
  fs.rmSync(dir, { recursive: true, force: true });
});

function ask(host: string, p: string, method = 'GET'): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gwPort, path: p, method, headers: { host } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (!['date', 'connection', 'keep-alive'].includes(k) && v !== undefined) headers[k] = String(v);
        resolve({ status: res.statusCode ?? 0, headers, body: b });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const PATHS = ['/', '/agents', '/settings', '/setup', '/sw.js', '/assets/app.js', '/assets/missing.js', '/bank', '/bank/library', '/bank/assets/b.js', '/bank/assets/missing.js', '/api/v1/session', '/api/v1/today', '/api/v1/nothing', '/bank/api/session', '/bank/api/records', '/healthz', '/nothing-here', '/.well-known/agent-card.json', '/robots.txt'];

describe('QC33-5: a Stealth Square and no Square answer alike before sign-in', () => {
  for (const p of PATHS) {
    it(`GET ${p}`, async () => {
      const real = await ask('square.example.com', p);
      const none = await ask('nobody.example.com', p);
      expect({ status: none.status, body: none.body }).toEqual({ status: real.status, body: real.body });
      expect(none.headers).toEqual(real.headers);
    });
  }

  it('HEAD / alike, and the signed-out session names nothing', async () => {
    const real = await ask('square.example.com', '/', 'HEAD');
    const none = await ask('nobody.example.com', '/', 'HEAD');
    expect(none.status).toBe(real.status);
    expect(none.headers).toEqual(real.headers);
    const s = JSON.parse((await ask('square.example.com', '/api/v1/session')).body) as Record<string, unknown>;
    expect(s.handle).toBeNull();
    expect(s.owner_exists).toBeNull();
  });
});

describe('QC34-3, QC35-5: a Square without a Bank answers as no Square, signed out: its Bank pages and APIs alike', () => {
  let d2: string;
  let sq2: Square;
  let s2: http.Server;
  let g2: http.Server;
  let g2Port = 0;
  beforeAll(async () => {
    d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nobank-'));
    const port = await new Promise<number>((r) => {
      const s = http.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => r(p));
      });
    });
    sq2 = openSquare(loadConfig({ TS_HANDLE: 'nobank', TS_DATA_DIR: path.join(d2, 'data'), TS_PORT: String(port), TS_PUBLIC_URL: 'https://plain.example.com', TS_CUSTODY: 'dev', TS_WEB_DIR: path.join(dir, 'web'), TS_BANK_WEB_DIR: path.join(dir, 'bank-web') }));
    s2 = createApp(sq2).listen(port, '127.0.0.1');
    await new Promise((r) => s2.once('listening', r));
    g2 = createGateway({ routes: () => new Map([['plain.example.com', { host: 'plain.example.com', handle: 'nobank', port }]]), perClientPerMinute: 10_000, webDir: path.join(dir, 'web'), bankWebDir: path.join(dir, 'bank-web') });
    g2Port = await listen(g2);
  });
  afterAll(async () => {
    g2.closeAllConnections();
    s2.closeAllConnections();
    await new Promise((r) => g2.close(r));
    await new Promise((r) => s2.close(r));
    closeSquare(sq2);
    fs.rmSync(d2, { recursive: true, force: true });
  });
  const ask2 = (host: string, p: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: g2Port, path: p, headers: { host } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
      });
      req.on('error', reject);
      req.end();
    });
  for (const p of ['/bank/api/session', '/bank/api/records', '/api/v1/session', '/api/v1/today', '/bank', '/bank/library', '/bank/assets/b.js', '/', '/setup']) {
    it(`GET ${p}`, async () => {
      expect(await ask2('nobody.example.com', p)).toEqual(await ask2('plain.example.com', p));
    });
  }
});
