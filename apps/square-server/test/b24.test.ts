import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NAV_FOLDABLE, NAV_SCREENS } from '../src/ops/nav.js';
import { APP_SCREENS } from '../src/shell.js';
import { harness, type Harness } from './helpers.js';

// B24: TensorBank's navigation redesign, as the Square takes it. The owner's arrangement of the navigation (ops/nav.ts,
// /api/v1/ui/nav), the Bank's places in the Square's palette (dev/bank-destinations.mjs, generated from the Bank's own
// registry), and server links that open the exact place.

const root = path.resolve(import.meta.dirname, '../../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('B24: the owner’s navigation', () => {
  it('is as shipped until saved; a saved one is kept, cleaned, and Reset goes back', async () => {
    expect((await h.api('GET', '/api/v1/ui/nav')).body).toMatchObject({ nav: null });
    const saved = await h.api('PUT', '/api/v1/ui/nav', {
      nav: {
        // Unknown screens and sections are dropped, duplicates kept once, and Today is always in Daily.
        daily: ['/presence', '/presence', '/nowhere', '/conversations'],
        order: ['/settings', '/', '/settings', '/bank/library', '/agents'],
        folded: ['admin', 'daily', 'reach', 'admin', 'elsewhere'],
      },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const want = { daily: ['/', '/presence', '/conversations'], order: ['/settings', '/', '/agents'], folded: ['admin', 'reach'] };
    expect(saved.body).toMatchObject({ nav: want });
    expect((await h.api('GET', '/api/v1/ui/nav')).body).toMatchObject({ nav: want });
    const reset = await h.api('PUT', '/api/v1/ui/nav', { nav: null });
    expect(reset.body).toMatchObject({ nav: null });
    expect((await h.api('GET', '/api/v1/ui/nav')).body).toMatchObject({ nav: null });
  });

  it('refuses what isn’t an arrangement, and needs the owner (with CSRF for a change)', async () => {
    for (const bad of [{}, { nav: { daily: '/' } }, { nav: { daily: [], order: [], folded: [1] } }, { nav: { daily: [], order: Array(65).fill('/'), folded: [] } }]) {
      const r = await h.api('PUT', '/api/v1/ui/nav', bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    expect((await h.api('GET', '/api/v1/ui/nav', undefined, { cookie: null, csrf: null })).status).toBe(401);
    expect((await h.api('PUT', '/api/v1/ui/nav', { nav: null }, { csrf: null })).status).toBe(403);
  });

  it('a stored arrangement that can’t be read is as shipped', async () => {
    h.sq.db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('ui_nav', '{not json', ?)").run(new Date().toISOString());
    expect((await h.api('GET', '/api/v1/ui/nav')).body).toMatchObject({ nav: null });
  });

  it('knows the web app’s screens, every one of which the Square serves its page at', () => {
    // apps/web destinations.ts SCREENS, by address, in order.
    const src = read('apps/web/src/destinations.ts');
    const block = src.slice(src.indexOf('export const SCREENS'), src.indexOf('// ---- Destinations'));
    const tos = [...block.matchAll(/^ {4}to: '([^']+)',$/gm)].map((m) => m[1]);
    expect(tos).toEqual([...NAV_SCREENS]);
    for (const to of tos) expect(APP_SCREENS.test(to!), to).toBe(true);
    const sections = src.slice(src.indexOf('export const SECTIONS'), src.indexOf('export const sectionLabel'));
    expect([...sections.matchAll(/id: '([a-z]+)'/g)].map((m) => m[1]).filter((id) => id !== 'daily')).toEqual([...NAV_FOLDABLE]);
  });
});

describe('B24: TensorBank’s places', () => {
  it('the committed list is the Bank’s registry as it is now (run node dev/bank-destinations.mjs after a Bank pull)', () => {
    const now = execFileSync(process.execPath, [path.join(root, 'dev/bank-destinations.mjs'), '--print'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    expect(now).toBe(read('apps/web/src/bank-destinations.json'));
  });

  it('leaves out every place the Square owns, and names each place as the Bank does', () => {
    const { places } = JSON.parse(read('apps/web/src/bank-destinations.json')) as { places: { id: string; to: string; label: string; kind: string; section: string }[] };
    const owned = ['/', '/connections', '/agents', '/access', '/setup', '/start'];
    expect(places.length).toBeGreaterThan(20);
    for (const p of places) expect(owned, p.to).not.toContain(p.to.split(/[?#]/)[0] || '/');
    expect(places.find((p) => p.id === 'ops:workers')).toMatchObject({ label: 'Workers', kind: 'tab' });
    // Cards whose changes the Square refuses (its triggers, its account) aren't offered (QC76-4, QC76-5).
    expect(places.map((p) => p.id)).not.toEqual(expect.arrayContaining(['ops:workers:wake']));
    expect(places.map((p) => p.id)).not.toEqual(expect.arrayContaining(['settings:account']));
    // Nor restoring over the Bank (the proxy refuses /restore): its Backups and restore tab and its cards (QC77-4).
    for (const p of places) expect(p.to, p.id).not.toMatch(/[?&]tab=restore(?:&|$)/);
    // Nor its time zone, the Square's (QC78-2): Time and quiet hours.
    expect(places.map((p) => p.id)).not.toContain('settings:time');
    expect(places.find((p) => p.id === 's:/library')).toMatchObject({ kind: 'screen', section: 'Daily' });
  });

  it('is left out by one rule, the fork’s, which the Bank’s own registry reads too (QC77-2)', () => {
    const gen = read('dev/bank-destinations.mjs');
    expect(gen).toContain('bank/apps/web/src/square/places.ts');
    expect(gen).not.toMatch(/SQUARE_OWNED|SQUARE_REFUSED/);
    // The Bank's registry, its palette and recents all read DESTINATIONS, filtered by places.ts through square.tsx.
    expect(read('bank/apps/web/src/destinations.ts')).toContain('].filter((d) => inSquarePlace(d.to)); // TensorSquare fork');
    expect(read('bank/apps/web/src/square/square.tsx')).toContain("export { BASE, SQUARE, inSquareNav, inSquarePlace, squareTabBar } from './places';");
    const rule = read('bank/apps/web/src/square/places.ts');
    for (const refused of ["{ tab: 'restore' }", "{ tab: 'workers', show: 'Wake a worker' }", "{ show: 'Account' }", "{ show: 'Time and quiet hours' }"]) expect(rule).toContain(refused);
    // Where the Bank still draws a refused control, a Square gets the way to its own place instead.
    expect(read('bank/apps/web/src/screens/Workers.tsx')).toContain('SQUARE ? <SquareTriggersNote />');
    expect(read('bank/apps/web/src/screens/Settings.tsx')).toContain('SQUARE ? <SquareAccountNote />');
    expect(read('bank/apps/web/src/screens/Settings.tsx')).toContain('SQUARE ? <SquareRestoreLink />');
    expect(read('bank/apps/web/src/screens/Operations.tsx')).toContain('SQUARE ? <SquareRestoreNote />');
  });
});

describe('B24: server links open the exact place', () => {
  it('getting started names each step’s wizard or card, as the app’s navigation names the place', async () => {
    const g = (await h.api('GET', '/api/v1/getting-started')).body as { steps: { id: string; to: string; where: string; phrase: string }[] };
    expect(Object.fromEntries(g.steps.map((s) => [s.id, s.to]))).toEqual({ agent: '/agents?add=1', conversation: '/conversations?new=1', connection: '/connections?add=1', presence: '/presence?show=presence-mode' });
    for (const s of g.steps) expect(s.phrase.length, s.id).toBeGreaterThan(0);
    // Each place a link shows with ?show= is an id the screen draws (destinations.ts reveal).
    expect(read('apps/web/src/screens/Presence.tsx')).toContain('id="presence-mode"');
  });

  it('Today counts the requests to connect waiting', async () => {
    const t = (await h.api('GET', '/api/v1/today')).body as { connect_requests: number };
    expect(t.connect_requests).toBe(0);
  });
});
