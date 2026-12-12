import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { canonicalJson } from '@tensorsquare/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCommons, ImpressionCounter, LISTING_TTL_MS, openStore, READS } from '../src/commons.js';

// tensor-commons (B13): signed listings, the handle registry, the directory and rendezvous.

let dir: string;
let server: http.Server;
let base = '';
let now = Date.parse('2026-11-02T12:00:00Z');

function square() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  return { privateKey, key };
}
const signed = (priv: KeyObject, s: object) => sign(null, Buffer.from(canonicalJson(s)), priv).toString('base64');
const listing = (handle: string, key: string, over: Record<string, unknown> = {}) => ({
  v: 1,
  handle,
  url: `https://${handle}.example.com`,
  did: `did:web:${handle}.example.com`,
  key,
  name: `${handle} the builder`,
  fields: { who: 'Builds agents' },
  tags: ['agents', 'design'],
  agents: [{ name: 'Fable', vendor: 'anthropic', good_at: 'writing' }],
  issued_at: new Date(now).toISOString(),
  ...over,
});
const post = async (p: string, body: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const get = async (p: string) => {
  const r = await fetch(`${base}${p}`);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-'));
  server = createCommons(openStore(path.join(dir, 'commons.db')), () => now);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('B13: tensor-commons', () => {
  it('lists a signed Square, finds it by word and tag, and gives its address by handle', async () => {
    const a = square();
    const l = listing('ada', a.key);
    expect((await post('/listings', { listing: l, signature: signed(a.privateKey, l) })).status).toBe(200);
    const found = (await get('/directory?q=builder&tag=agents')).body.squares as { handle: string }[];
    expect(found.map((s) => s.handle)).toEqual(['ada']);
    expect(((await get('/directory?q=nothing-like-it')).body.squares as unknown[]).length).toBe(0);
    expect((await get('/handles/ada')).body).toMatchObject({ handle: 'ada', url: 'https://ada.example.com', did: 'did:web:ada.example.com', key: a.key });
  });

  it('a handle is the first key’s: another key can’t list or unlist it', async () => {
    const a = square();
    const b = square();
    const l = listing('ada', a.key);
    await post('/listings', { listing: l, signature: signed(a.privateKey, l) });
    now += 1000;
    const forged = listing('ada', b.key, { url: 'https://evil.example.com', did: 'did:web:evil.example.com' });
    expect((await post('/listings', { listing: forged, signature: signed(b.privateKey, forged) })).status).toBe(409);
    const off = { v: 1, handle: 'ada', key: b.key, action: 'unlist', issued_at: new Date(now).toISOString() };
    expect((await post('/unlist', { statement: off, signature: signed(b.privateKey, off) })).status).toBe(409);
    expect((await get('/handles/ada')).body.url).toBe('https://ada.example.com');
  });

  it('refuses bad signatures, replays, stale times and identities that aren’t the address’s', async () => {
    const a = square();
    const l = listing('ada', a.key);
    expect((await post('/listings', { listing: l, signature: signed(square().privateKey, l) })).status).toBe(401);
    expect((await post('/listings', { listing: l, signature: signed(a.privateKey, l) })).status).toBe(200);
    expect((await post('/listings', { listing: l, signature: signed(a.privateKey, l) })).status).toBe(409);
    const old = listing('bob', a.key, { issued_at: new Date(now - 3_600_000).toISOString() });
    expect((await post('/listings', { listing: old, signature: signed(a.privateKey, old) })).status).toBe(400);
    const lying = listing('cy', a.key, { did: 'did:web:someone-else.example.com' });
    expect((await post('/listings', { listing: lying, signature: signed(a.privateKey, lying) })).status).toBe(400);
  });

  it('unlisting removes the listing but keeps the handle; an unrefreshed listing fades; the public can only read', async () => {
    const a = square();
    const l = listing('ada', a.key);
    await post('/listings', { listing: l, signature: signed(a.privateKey, l) });
    // Through the gateway (X-Forwarded-For): reads only.
    now += 1000;
    const again = listing('ada', a.key);
    expect((await post('/listings', { listing: again, signature: signed(a.privateKey, again) }, { 'x-forwarded-for': '203.0.113.9' })).status).toBe(403);
    const off = { v: 1, handle: 'ada', key: a.key, action: 'unlist', issued_at: new Date(now).toISOString() };
    expect((await post('/unlist', { statement: off, signature: signed(a.privateKey, off) })).status).toBe(200);
    expect((await get('/handles/ada')).status).toBe(404);
    now += 1000;
    const b = square();
    const take = listing('ada', b.key);
    expect((await post('/listings', { listing: take, signature: signed(b.privateKey, take) })).status).toBe(409);
    const back = listing('ada', a.key);
    expect((await post('/listings', { listing: back, signature: signed(a.privateKey, back) })).status).toBe(200);
    now += LISTING_TTL_MS + 1;
    expect((await get('/handles/ada')).status).toBe(404);
    expect(((await get('/directory')).body.squares as unknown[]).length).toBe(0);
  });
});

describe('QC42', () => {
  it('QC42-2: a request target that isn’t a URL is a 400, and the Commons lives on', async () => {
    const net = await import('node:net');
    const status = await new Promise<string>((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port: Number(new URL(base).port) }, () => s.write('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let b = '';
      s.on('data', (c) => (b += c));
      s.on('end', () => resolve(b.split('\r\n')[0] ?? ''));
      s.on('error', () => resolve('error'));
    });
    expect(status).toMatch(/ 400 /);
    expect((await get('/healthz')).status).toBe(200);
  });
});

describe('QC43', () => {
  it('QC43-3: one key holds one handle; listings keep only Presence’s fields; a page is what was asked', async () => {
    const a = square();
    const l = listing('ada', a.key, { fields: { who: 'x'.repeat(5000), secret_stuff: 'y'.repeat(100_000) } });
    expect((await post('/listings', { listing: l, signature: signed(a.privateKey, l) })).status).toBe(200);
    const shown = ((await get('/directory')).body.squares as { fields: Record<string, string> }[])[0]!;
    expect(shown.fields.who!.length).toBe(1000);
    expect(shown.fields).not.toHaveProperty('secret_stuff');
    now += 1000;
    const second = listing('ada-two', a.key, { url: 'https://ada-two.example.com', did: 'did:web:ada-two.example.com' });
    expect((await post('/listings', { listing: second, signature: signed(a.privateKey, second) })).status).toBe(409);
    for (const h of ['bo', 'cy', 'di']) {
      const k = square();
      now += 1000;
      const x = listing(h, k.key, { tags: [h === 'cy' ? 'Rare' : 'common'] });
      await post('/listings', { listing: x, signature: signed(k.privateKey, x) });
    }
    expect(((await get('/directory?limit=2')).body.squares as unknown[]).length).toBe(2);
    expect(((await get('/directory?tag=rare')).body.squares as { handle: string }[]).map((s) => s.handle)).toEqual(['cy']);
  });
});

describe('QC44', () => {
  it('QC44-1: unlisting a handle never listed takes no place in the registry', async () => {
    const a = square();
    for (const h of ['ghost-one', 'ghost-two']) {
      const off = { v: 1, handle: h, key: a.key, action: 'unlist', issued_at: new Date(now).toISOString() };
      expect((await post('/unlist', { statement: off, signature: signed(a.privateKey, off) })).status).toBe(200);
    }
    const l = listing('ada', a.key);
    expect((await post('/listings', { listing: l, signature: signed(a.privateKey, l) })).status).toBe(200);
  });

  it('QC44-3: a key written any way but its one canonical form is refused', async () => {
    const a = square();
    const l = listing('ada', `${a.key}=`);
    expect((await post('/listings', { listing: l, signature: signed(a.privateKey, l) })).status).toBe(401);
  });

  it('QC44-6: tags match whatever their case, in any script', async () => {
    const a = square();
    const l = listing('ada', a.key, { tags: ['Énergie'] });
    await post('/listings', { listing: l, signature: signed(a.privateKey, l) });
    expect(((await get(`/directory?tag=${encodeURIComponent('Énergie')}`)).body.squares as unknown[]).length).toBe(1);
    expect(((await get(`/directory?tag=${encodeURIComponent('énergie')}`)).body.squares as unknown[]).length).toBe(1);
  });
});

describe('B15: directory impressions', () => {
  it('counts each listing shown in the directory and each lookup, and tells only the handle’s own Square, once per statement', async () => {
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-imp-'));
    const s2 = createCommons(openStore(path.join(d2, 'commons.db')), () => now, 20);
    await new Promise<void>((r) => s2.listen(0, '127.0.0.1', r));
    const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
    const p2 = async (p: string, body: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(`${b2}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    try {
      const a = square();
      const b = square();
      const la = listing('ada', a.key);
      const lb = listing('bob', b.key);
      await p2('/listings', { listing: la, signature: signed(a.privateKey, la) });
      await p2('/listings', { listing: lb, signature: signed(b.privateKey, lb) });
      for (let i = 0; i < 3; i++) await fetch(`${b2}/directory?q=builder`);
      await fetch(`${b2}/directory?q=ada`);
      await fetch(`${b2}/handles/ada`);
      await fetch(`${b2}/handles/nobody`);
      await new Promise((r) => setTimeout(r, 100));
      const read = (key: string, priv: KeyObject, at = now) => {
        const statement = { v: 1, handle: 'ada', key, action: 'impressions', issued_at: new Date(at).toISOString() };
        return p2('/impressions', { statement, signature: signed(priv, statement) });
      };
      const mine = await read(a.key, a.privateKey);
      expect(mine.status).toBe(200);
      expect(mine.body.days).toEqual([
        { day: new Date(now).toISOString().slice(0, 10), kind: 'directory', n: 4 },
        { day: new Date(now).toISOString().slice(0, 10), kind: 'lookup', n: 1 },
      ]);
      // The same statement again, or an older one: refused (no replay).
      expect((await read(a.key, a.privateKey)).status).toBe(409);
      // Another Square's key: refused.
      expect((await read(b.key, b.privateKey, now + 1)).status).toBe(409);
      // Reading doesn't use up the listing's time: Ada can still list at the same moment.
      const again = listing('ada', a.key, { issued_at: new Date(now + 1).toISOString() });
      expect((await p2('/listings', { listing: again, signature: signed(a.privateKey, again) })).status).toBe(200);
      // Only from this host.
      const statement = { v: 1, handle: 'ada', key: a.key, action: 'impressions', issued_at: new Date(now + 2).toISOString() };
      expect((await p2('/impressions', { statement, signature: signed(a.privateKey, statement) }, { 'x-forwarded-for': '203.0.113.9' })).status).toBe(403);
      // A handle never listed has none, and takes no place.
      const c = square();
      const sc = { v: 1, handle: 'cyd', key: c.key, action: 'impressions', issued_at: new Date(now).toISOString() };
      expect((await p2('/impressions', { statement: sc, signature: signed(c.privateKey, sc) })).body).toEqual({ handle: 'cyd', days: [] });
      const sc2 = listing('cyd', c.key);
      expect((await p2('/listings', { listing: sc2, signature: signed(c.privateKey, sc2) })).status).toBe(200);
    } finally {
      s2.closeAllConnections();
      await new Promise((r) => s2.close(r));
      fs.rmSync(d2, { recursive: true, force: true });
    }
  });
});

describe('QC48-4: impressions not written wait for the next write', () => {
  it('a failed write keeps its counts', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-flush-'));
    const db = openStore(path.join(d, 'commons.db'));
    try {
      const c = new ImpressionCounter(db);
      const at = Date.parse('2026-11-02T12:00:00Z');
      c.count(['ada', 'bob'], 'directory', at);
      db.exec('ALTER TABLE impressions RENAME TO impressions_away');
      expect(() => c.flush(at)).toThrow();
      db.exec('ALTER TABLE impressions_away RENAME TO impressions');
      c.count(['ada'], 'directory', at);
      c.flush(at);
      expect(db.prepare('SELECT handle, n FROM impressions ORDER BY handle').all()).toEqual([
        { handle: 'ada', n: 2 },
        { handle: 'bob', n: 1 },
      ]);
    } finally {
      db.close();
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('QC49-1: public reads are bounded', () => {
  it('a directory page holds what fits, says there is more, and past the bound on answers a read is refused at once', async () => {
    const keep = { ...READS };
    try {
      for (const h of ['ada', 'bob', 'cyd']) {
        const k = square();
        const l = listing(h, k.key);
        expect((await post('/listings', { listing: l, signature: signed(k.privateKey, l) })).status).toBe(200);
      }
      READS.pageBytes = 500;
      const page = await get('/directory');
      expect((page.body.squares as unknown[]).length).toBeLessThan(3);
      expect(page.body.more).toBe(true);
      READS.maxAnswers = 0;
      expect((await get('/directory')).status).toBe(503);
      expect((await get('/handles/ada')).status).toBe(503);
    } finally {
      Object.assign(READS, keep);
    }
  });
});

describe('QC50-4: a refused read shows nothing, so counts nothing', () => {
  it('reads refused at the bound leave the counts as they were', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-q50-'));
    const db = openStore(path.join(d, 'commons.db'));
    const s = createCommons(db, () => now, 20);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const keep = { ...READS };
    try {
      const k = square();
      const l = listing('ada', k.key);
      await fetch(`${b}/listings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ listing: l, signature: signed(k.privateKey, l) }) });
      READS.maxAnswers = 0;
      expect((await fetch(`${b}/directory`)).status).toBe(503);
      expect((await fetch(`${b}/handles/ada`)).status).toBe(503);
      await new Promise((r) => setTimeout(r, 100));
      expect(db.prepare('SELECT COUNT(*) AS n FROM impressions').get()).toEqual({ n: 0 });
    } finally {
      Object.assign(READS, keep);
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('End-to-end QC round 2 (M2-20): the directory’s page size', () => {
  it('a fractional limit is refused with 400, never a 500; whole numbers still work', async () => {
    const k = square();
    const l = listing('ada', k.key);
    expect((await post('/listings', { listing: l, signature: signed(k.privateKey, l) })).status).toBe(200);
    expect((await get('/directory?limit=1.5')).status).toBe(400);
    const ok = await get('/directory?limit=1');
    expect([ok.status, (ok.body.squares as unknown[]).length]).toEqual([200, 1]);
  });
});
