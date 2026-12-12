import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { recordLoop } from '../src/ops/metrics.js';
import { fullHealth } from '../src/ops/health.js';
import type { Square } from '../src/square.js';

// A2 (the image): with TS_HEALTH=full, /healthz is healthy only while the worker's newest heartbeat row is under a minute
// old (wall clock) and the Bank answers, checked on request; the answer is {ok} only (OS-6). Unset, the live answer
// (OS-7). No process restarts inside the container: a process that ends ends the container.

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

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-health-'));
  sq = openSquare(loadConfig({ ...base, TS_DATA_DIR: dir, TS_HEALTH: 'full', ...BANK }));
  let clock = Date.now();
  const bank = { ok: true, probes: 0 };
  const seen = new Map<string, number>();
  let loop = 0;
  // The production writer, as the worker calls it (each call a new loop name, so its own throttle never hides it).
  const beat = (at = clock) => recordLoop(sq!.db, `loop${loop++}`, at, seen);
  const handler = fullHealth(sq, {
    now: () => clock,
    probe: async () => {
      bank.probes++;
      return bank.ok;
    },
  });
  const ask = async () => {
    let status = 200;
    let body: unknown;
    const res = {
      set: () => res,
      status: (s: number) => ((status = s), res),
      json: (b: unknown) => ((body = b), res),
    };
    await handler({} as Request, res as unknown as Response);
    return { status, body };
  };
  return { ask, bank, beat, advance: (ms: number) => (clock += ms), now: () => clock };
}

describe('full health (TS_HEALTH=full), checked on request', () => {
  it('no heartbeat: 503; a heartbeat under a minute old and the Bank answering: 200; over a minute: 503', async () => {
    const h = setup();
    expect(await h.ask()).toEqual({ status: 503, body: { ok: false } });
    h.beat();
    h.advance(1_001);
    expect(await h.ask()).toEqual({ status: 200, body: { ok: true } });
    h.advance(61_000);
    expect((await h.ask()).status).toBe(503);
  });

  it('an old heartbeat is never fresh, however the requests are spaced (QC-a2-verify-11)', async () => {
    const h = setup();
    h.beat(h.now() - 120_000);
    expect((await h.ask()).status).toBe(503);
    h.advance(90_000);
    expect((await h.ask()).status).toBe(503);
  });

  it('the Bank is probed on each check (never a remembered answer); requests at once share one check', async () => {
    const h = setup();
    h.beat();
    const all = await Promise.all(Array.from({ length: 20 }, () => h.ask()));
    expect(all.every((a) => a.status === 200)).toBe(true);
    expect(h.bank.probes).toBe(1);
    h.bank.ok = false;
    h.advance(1_001);
    expect((await h.ask()).status).toBe(503);
    expect(h.bank.probes).toBe(2);
  });

  it('the log names the part that stopped answering and its return, from that check’s own evidence (QC-a2-verify-12)', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: string) => void lines.push(s));
    try {
      const h = setup();
      h.beat();
      await h.ask();
      h.bank.ok = false;
      h.advance(1_001);
      await h.ask();
      h.bank.ok = true;
      h.advance(61_000);
      await h.ask();
      expect(lines.map((l) => JSON.parse(l))).toEqual([
        { level: 'error', msg: 'health: not answering', part: 'bank' },
        { level: 'error', msg: 'health: not answering', part: 'worker' },
        { level: 'info', msg: 'health: back', part: 'bank' },
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('/healthz', () => {
  async function serve(env: Record<string, string>): Promise<number> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-healthz-'));
    sq = openSquare(loadConfig({ ...base, TS_DATA_DIR: dir, ...env }));
    const s = createApp(sq).listen(0, '127.0.0.1');
    servers.push(s);
    await new Promise((r) => s.once('listening', r));
    return (s.address() as AddressInfo).port;
  }
  const get = async (port: number) => {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    return { status: res.status, body: await res.text() };
  };

  it('full: {ok} only, no worker yet: 503', async () => {
    const port = await serve({ TS_HEALTH: 'full', ...BANK });
    const answers = await Promise.all(Array.from({ length: 50 }, () => get(port)));
    expect(answers.every((a) => a.status === 503 && a.body === '{"ok":false}')).toBe(true);
  });

  it('unset: the live answer, ok with no worker and no Bank', async () => {
    const port = await serve(BANK);
    expect(await get(port)).toEqual({ status: 200, body: '{"ok":true}' });
  });
});

describe('settings', () => {
  const b = { ...base, TS_DATA_DIR: os.tmpdir() };
  it('TS_HEALTH=full needs a Bank; TS_DATABASES is "existing" or unset', () => {
    expect(loadConfig(b).healthFull).toBe(false);
    expect(loadConfig({ ...b, ...BANK, TS_HEALTH: 'full' }).healthFull).toBe(true);
    expect(() => loadConfig({ ...b, TS_HEALTH: 'yes' })).toThrow(/TS_HEALTH must be "full" or unset/);
    expect(() => loadConfig({ ...b, TS_HEALTH: 'full' })).toThrow(/TS_HEALTH=full needs the Bank/);
    expect(loadConfig(b).databasesMustExist).toBe(false);
    expect(loadConfig({ ...b, TS_DATABASES: 'existing' }).databasesMustExist).toBe(true);
    expect(() => loadConfig({ ...b, TS_DATABASES: 'yes' })).toThrow(/TS_DATABASES must be "existing" or unset/);
  });

  it('TS_TRUST_PROXY is exactly 1, 2 or 3, or unset (loopback, as before)', () => {
    expect(loadConfig(b).trustProxy).toBe('loopback');
    expect(loadConfig({ ...b, TS_TRUST_PROXY: '1' }).trustProxy).toBe(1);
    for (const v of ['0', '4', ' ', 'toString', '__proto__', '1 ']) expect(() => loadConfig({ ...b, TS_TRUST_PROXY: v }), v).toThrow(/TS_TRUST_PROXY must be 1, 2 or 3/);
  });

  it('TS_EXTRA_ORIGINS in a container: as written, an http(s) origin with at most a trailing slash; value never echoed', () => {
    const c = { ...b, TS_KEYS: 'prepared', CREDENTIALS_DIRECTORY: '/dev/shm/x' };
    expect(loadConfig({ ...c, TS_EXTRA_ORIGINS: 'https://other.example.org/, http://127.0.0.1:7420, https://[2001:db8::1]:8443' }).extraOrigins).toEqual(['https://other.example.org', 'http://127.0.0.1:7420', 'https://[2001:db8::1]:8443']);
    for (const v of ['https://secret-value.example:99999', 'https://[secret-value]', 'data:text/plain,secret-value','https://u:secret-value@x.example', 'https://x.example/secret-value', 'https://x.example/?', 'https://x.example/#', 'https://x.example?q', 'https://x.example/./', 'https://x.example/%2e/', 'https://x.example//']) {
      expect(() => loadConfig({ ...c, TS_EXTRA_ORIGINS: v }), v).toThrow(/^TS_EXTRA_ORIGINS must list http\(s\) origins/);
      try {
        loadConfig({ ...c, TS_EXTRA_ORIGINS: v });
      } catch (e) {
        expect((e as Error).message).not.toContain('secret-value');
      }
    }
  });

  it('TS_EXTRA_ORIGINS outside a container: the live release’s parsing, unchanged (OS-7, QC-a2-rc2-11)', () => {
    expect(loadConfig({ ...b, TS_EXTRA_ORIGINS: 'https://x.example/path, https://y.example' }).extraOrigins).toEqual(['https://x.example', 'https://y.example']);
  });
});
