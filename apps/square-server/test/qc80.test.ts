import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connectSettings } from '../src/guests/guests.js';
import { monitorSettings } from '../src/presence/monitor.js';
import { harness, type Harness } from './helpers.js';

// QC80: B25's second round. Three editors that saved a whole object read earlier (lost updates, as QC78-1 and QC79-1
// were), the phone Menu's landing and Customize's sections. QC80-1 (the Bank's package originals) is tested in the
// Bank's own suite (bank/apps/server/test/square-originals.test.ts); the web apps' parts are checked by their source.

const root = path.resolve(import.meta.dirname, '../../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC80-2: a stale answer-engine monitor editor', () => {
  it('can turn it off, but never leaves it on', async () => {
    const rev0 = (await h.api('GET', '/api/v1/presence/monitor')).body.rev as number;
    expect(Number.isSafeInteger(rev0)).toBe(true);
    // Another tab changes it (off, a new question).
    const other = await h.api('PUT', '/api/v1/presence/monitor', { enabled: false, questions: ['Who is Ada?'], expected_rev: rev0 });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(other.body.rev).toBe(rev0 + 1);
    // This tab, still on rev0, saves with it on: refused.
    const stale = await h.api('PUT', '/api/v1/presence/monitor', { enabled: true, connection_id: 'con_x', models: ['m1'], questions: ['Old question?'], expected_rev: rev0 });
    expect(stale.status).toBe(409);
    expect(monitorSettings(h.sq).questions).toEqual(['Who is Ada?']);
    // Turning it off from a stale editor still applies.
    const off = await h.api('PUT', '/api/v1/presence/monitor', { enabled: false, questions: ['Who is Ada?'], expected_rev: rev0 });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect((await h.api('PUT', '/api/v1/presence/monitor', { enabled: false, expected_rev: 'x' })).status).toBe(400);
    const screen = read('apps/web/src/screens/Presence.tsx');
    expect(screen).toContain('{ ...draft, ...(rev === null ? {} : { expected_rev: rev }) }');
  });
});

describe('QC80-3: changing one intake setting', () => {
  it('sends and keeps only what it changes, so a closed intake stays closed', async () => {
    const open = await h.api('PUT', '/api/v1/connect-settings', { open: true, min_level: 0, allow_domains: [], block_domains: [] });
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    // Tab A closes it; tab B (loaded open) raises the level.
    expect((await h.api('PUT', '/api/v1/connect-settings', { open: false })).status).toBe(200);
    const level = await h.api('PUT', '/api/v1/connect-settings', { min_level: 2 });
    expect(level.status, JSON.stringify(level.body)).toBe(200);
    expect(connectSettings(h.sq)).toMatchObject({ open: false, min_level: 2 });
    expect((await h.api('PUT', '/api/v1/connect-settings', { min_level: 9 })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/connect-settings', [true])).status).toBe(400);
    const screen = read('apps/web/src/screens/Invites.tsx');
    expect(screen).toContain('save({ open: e.target.checked })');
    expect(screen).toContain('save({ min_level: Number(e.target.value) })');
  });
});

describe('QC80-4: the navigation arrangement from another tab', () => {
  it('is never overwritten by a write made from an older one', async () => {
    const rev0 = (await h.api('GET', '/api/v1/ui/nav')).body.rev as string;
    const a = { daily: ['/', '/work'], order: ['/', '/work', '/conversations'], folded: [] };
    const saved = await h.api('PUT', '/api/v1/ui/nav', { nav: a, expected_rev: rev0 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const b = await h.api('PUT', '/api/v1/ui/nav', { nav: { daily: ['/'], order: ['/'], folded: ['admin'] }, expected_rev: rev0 });
    expect(b.status).toBe(409);
    expect((await h.api('GET', '/api/v1/ui/nav')).body).toMatchObject({ nav: { daily: ['/', '/work'] }, rev: saved.body.rev });
    // A fold refused that way is applied to the current arrangement.
    expect(read('apps/web/src/navQueue.ts')).toContain('return await io.put(io.fold(fresh.nav, op.fold), fresh.rev);');
  });
});

describe('QC80-5, QC80-6: the phone Menu and Customize', () => {
  it('a screen chosen in the Menu lands on its heading; Customize lists screens where the draft puts them', () => {
    const app = read('apps/web/src/App.tsx');
    expect(app).toContain("if (menu) landFromMenu(e.currentTarget.getAttribute('href') === loc.href);");
    const sidebar = read('apps/web/src/components/Sidebar.tsx');
    expect(sidebar).toContain('const effective = arrange(nav, toPrefs(draft.order, draft.pins, folded)).placed;');
    expect(sidebar).toContain('const sections = bySection(effective);');
  });
});
