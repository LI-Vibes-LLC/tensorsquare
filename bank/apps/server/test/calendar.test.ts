import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { availableCalendars, CALENDAR_LIMITS, CANCELLED_LINE, markEarlierCancellations, saveCalendar, syncCalendar, upcomingEvents } from '../src/google/calendar.js';
import { GoogleApi, parseClientJson, saveClient } from '../src/google/client.js';
import { loadSealKey, seal } from '../src/google/seal.js';
import { readable } from '../src/memory.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy, setReadLimits } from '../src/principals.js';
import { addEdge, getRecord, getTags, ingestSourceItem, insertRecord, ownerEditRecord } from '../src/records.js';
import { createWorkItem, recordFingerprint } from '../src/work.js';
import { renderThread } from '../src/google/gmail.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { makeDeps } from './helpers.js';

const CLIENT_JSON = JSON.stringify({ installed: { client_id: '1234-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-test-secret-value', redirect_uris: ['http://localhost'] } });
const REFRESH = '1//refresh-token-from-google-abcdefghijklmnop';
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

function setup() {
  const deps = makeDeps();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-cal-'));
  fs.writeFileSync(path.join(dir, 'connectors.key'), 'c2VjcmV0LWtleS1mb3ItdGVzdHMtb25seS0xMjM0NTY3OA==\n');
  deps.config.connectorsKeyFile = path.join(dir, 'connectors.key');
  const key = loadSealKey(deps.config.connectorsKeyFile);
  saveClient(deps.db, key, parseClientJson(CLIENT_JSON));
  deps.db
    .prepare("UPDATE google_connection SET token_sealed = ?, account_email = 'owner@example.test', scopes = ? WHERE id = 1")
    .run(seal(REFRESH, key, 'google-refresh-token'), 'https://www.googleapis.com/auth/calendar.readonly');
  const chatgpt = createPrincipal(deps.db, { kind: 'chatgpt', name: 'ChatGPT' });
  const bot = createPrincipal(deps.db, { kind: 'agent', name: 'Scout' });
  setPrincipalPolicy(deps.db, bot.id, null, JSON.stringify(presetPolicy('personal', 'Scout inbox', true)));
  return { ...deps, key, chatgpt, bot: getPrincipal(deps.db, bot.id)! };
}

describe('Google Calendar', () => {
  it('collects events as owner-only records, follows changes and cancellations, and shows what is coming up', async () => {
    const { db, key, chatgpt, bot } = setup();
    const soon = new Date(Date.now() + 3 * 3600_000);
    const end = new Date(soon.getTime() + 3600_000);
    let events: Record<string, unknown>[] = [
      {
        id: 'ev1',
        status: 'confirmed',
        summary: 'Acme renewal call',
        description: '<p>Agenda: pricing<br>Dial-in <a href="https://x.test/j">join</a></p><p>password=Hunter2Secret99</p><p>sk&#45;abcdefghijklmnopqrstuvwxyz123456 and sk&#x2d;zyxwvutsrqponmlkjihgfe654321</p>',
        location: 'Room 4',
        htmlLink: 'https://www.google.com/calendar/event?eid=abc123',
        updated: '2026-10-20T10:00:00.000Z',
        start: { dateTime: soon.toISOString().replace('Z', '+00:00'), timeZone: 'America/New_York' },
        end: { dateTime: end.toISOString() },
        attendees: [{ email: 'ana@acme.test', displayName: 'Ana Ruiz', responseStatus: 'accepted' }, { email: 'owner@example.test', self: true, responseStatus: 'accepted' }, { email: 'room@resource.test', resource: true }],
      },
      { id: 'ev2', status: 'confirmed', summary: 'Offsite', updated: '2026-10-20T10:00:00.000Z', start: { date: '2026-12-01' }, end: { date: '2026-12-03' } },
    ];
    const calls: string[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push(url.pathname + url.search);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      if (url.pathname === '/calendar/v3/users/me/calendarList') return json({ items: [{ id: 'owner@example.test', summary: 'Owner', primary: true }] });
      if (url.pathname === '/calendar/v3/calendars/owner%40example.test/events') return json({ items: events });
      return json({ error: { message: `no route ${url.pathname} ${init?.method ?? ''}` } }, 404);
    }) as typeof fetch;
    const api = new GoogleApi(db, key, f, 1);
    expect(await availableCalendars(api)).toEqual([{ id: 'owner@example.test', name: 'Owner', primary: true }]);
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: 'Acme', collect: true, bots: false });
    expect(await syncCalendar(db, api)).toMatchObject({ created: 2, failed: 0 });
    const rec = db.prepare("SELECT * FROM records WHERE source = 'gcal' AND source_ref = 'owner@example.test/ev1'").get() as { id: string; body_md: string; project: string; type: string };
    expect(rec).toMatchObject({ project: 'Acme', type: 'event' });
    expect(rec.body_md).toContain('**Where:** Room 4');
    expect(rec.body_md).toContain('Ana Ruiz <ana@acme.test>: accepted');
    expect(rec.body_md).toContain('[join](https://x.test/j)');
    expect(rec.body_md).not.toContain('room@resource.test');
    expect(rec.body_md).not.toContain('Hunter2Secret99');
    expect(rec.body_md).not.toMatch(/abcdefghijklmnopqrstuvwxyz123456|zyxwvutsrqponmlkjihgfe654321/);
    // Owner-only until bots are allowed.
    expect(readable(db, chatgpt, rec.id)).toBe(true);
    expect(readable(db, bot, rec.id)).toBe(false);
    expect(upcomingEvents(db).map((e) => e.title)).toEqual(['Acme renewal call']);

    // The next look asks only for changes; a cancelled event's record is archived.
    events = [{ id: 'ev1', status: 'cancelled' }];
    expect(await syncCalendar(db, api)).toMatchObject({ cancelled: 1 });
    expect(calls.at(-1)).toContain('updatedMin=');
    expect(getRecord(db, rec.id)!.lifecycle_state).toBe('archived');
    expect(upcomingEvents(db)).toEqual([]);

    // Letting bots read the calendar re-tags its events.
    const offsite = (db.prepare("SELECT id FROM records WHERE source_ref = 'owner@example.test/ev2'").get() as { id: string }).id;
    expect(getTags(db, offsite).map((t) => t.tag)).toContain('owner-only');
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: 'Acme', collect: true, bots: true });
    expect(getTags(db, offsite).map((t) => t.tag)).not.toContain('owner-only');
  });
});

describe('Google Calendar: settings and paging', () => {
  it('applies the calendar settings as they are when each event is stored, and resumes a long look where it stopped', async () => {
    const { db, key, bot } = setup();
    const ev = (id: string) => ({ id, status: 'confirmed', summary: `Event ${id}`, updated: '2026-10-20T10:00:00.000Z', start: { dateTime: new Date(Date.now() + 86400_000).toISOString() }, end: { dateTime: new Date(Date.now() + 90000_000).toISOString() } });
    const pages: Record<string, { items: unknown[]; nextPageToken?: string }> = { '': { items: [ev('a')], nextPageToken: 'p2' }, p2: { items: [ev('b')], nextPageToken: 'p3' }, p3: { items: [ev('c')] } };
    const asked: string[] = [];
    let onRequest = () => {};
    const f = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      const t = url.searchParams.get('pageToken') ?? '';
      asked.push(t || 'first');
      onRequest();
      return json(pages[t]);
    }) as typeof fetch;
    const api = new GoogleApi(db, key, f, 1);
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: null, collect: true, bots: true });
    // The owner turns bots off while the request is in flight: the events stored are owner-only.
    onRequest = () => saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: null, collect: true, bots: false });
    CALENDAR_LIMITS.eventsPerRun = 1;
    try {
      expect(await syncCalendar(db, api)).toMatchObject({ created: 1, more: true });
      expect(db.prepare('SELECT synced_at FROM calendars').get()).toEqual({ synced_at: null });
      await syncCalendar(db, api);
      await syncCalendar(db, api);
    } finally {
      CALENDAR_LIMITS.eventsPerRun = 500;
    }
    expect(asked).toEqual(['first', 'p2', 'p3']);
    expect(db.prepare('SELECT synced_at IS NOT NULL AS done, cursor FROM calendars').get()).toEqual({ done: 1, cursor: null });
    const ids = (db.prepare("SELECT id FROM records WHERE source = 'gcal'").all() as { id: string }[]).map((r) => r.id);
    expect(ids).toHaveLength(3);
    for (const id of ids) expect(readable(db, bot, id)).toBe(false);
  });
});

describe('Google Calendar: reschedules', () => {
  it('a rescheduled event takes its new date; one moved out of the window is fetched by ID; all-day events end at their calendar\'s midnight', async () => {
    const { db, key } = setup();
    const tomorrow = new Date(Date.now() + 86400_000);
    const far = new Date(Date.now() + 120 * 86400_000);
    let items: Record<string, unknown>[] = [{ id: 'm1', status: 'confirmed', summary: 'Moving meeting', updated: '2026-10-20T10:00:00.000Z', start: { dateTime: tomorrow.toISOString() }, end: { dateTime: new Date(tomorrow.getTime() + 3600_000).toISOString() } }];
    const byId: Record<string, unknown> = {};
    const f = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      const one = /\/events\/([^/]+)$/.exec(url.pathname);
      if (one) return byId[one[1]!] ? json(byId[one[1]!]) : json({ error: { message: 'Not Found' } }, 404);
      return json({ timeZone: 'America/New_York', items });
    }) as typeof fetch;
    const api = new GoogleApi(db, key, f, 1);
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: null, collect: true, bots: false });
    await syncCalendar(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source_ref = 'owner@example.test/m1'").get() as { id: string }).id;
    expect(upcomingEvents(db).map((e) => e.title)).toEqual(['Moving meeting']);
    // Moved four months ahead: no longer in the window, so a full look doesn't return it.
    items = [];
    byId.m1 = { id: 'm1', status: 'confirmed', summary: 'Moving meeting', updated: '2026-10-21T10:00:00.000Z', start: { dateTime: far.toISOString() }, end: { dateTime: new Date(far.getTime() + 3600_000).toISOString() } };
    db.prepare("UPDATE calendars SET full_at = '2026-01-01T00:00:00.000Z'").run();
    await syncCalendar(db, api);
    expect(upcomingEvents(db)).toEqual([]);
    expect(getRecord(db, id)!.source_created_at).toBe(far.toISOString());
    expect(db.prepare('SELECT time_zone FROM calendars').get()).toEqual({ time_zone: 'America/New_York' });
    // An all-day event on 24 October in New York is still on at 9 pm there (01:00 UTC on the 25th).
    db.prepare("INSERT INTO calendar_events (event_key, calendar_id, record_id, start_at, end_at, all_day, status, updated_at) VALUES ('owner@example.test/d1', 'owner@example.test', ?, '2026-10-24', '2026-10-25', 1, 'confirmed', 'x')").run(id);
    db.prepare("UPDATE records SET lifecycle_state = 'active' WHERE id = ?").run(id);
    expect(upcomingEvents(db, new Date('2026-10-25T01:00:00.000Z')).filter((e) => e.all_day).length).toBe(1);
    expect(upcomingEvents(db, new Date('2026-10-25T05:00:00.000Z')).filter((e) => e.all_day).length).toBe(0);
  });
});

describe('Google Calendar: limits', () => {
  it('expired all-day events never crowd out what is coming up', () => {
    const { db } = setup();
    saveCalendar(db, { calendar_id: 'c@example.test', name: 'C', project: null, collect: true, bots: true });
    db.prepare("UPDATE calendars SET time_zone = 'America/New_York'").run();
    const rec = ingestSourceItem(db, { source: 'gcal', sourceRef: 'c@example.test/x', type: 'event', title: 'Meeting', bodyMd: 'x' }).recordId;
    const ins = db.prepare("INSERT INTO calendar_events (event_key, calendar_id, record_id, start_at, end_at, all_day, status, updated_at) VALUES (?, 'c@example.test', ?, ?, ?, ?, 'confirmed', 'x')");
    for (let i = 0; i < 80; i++) ins.run(`c@example.test/d${i}`, rec, '2026-10-24', '2026-10-25', 1);
    ins.run('c@example.test/m', rec, '2026-10-25T20:00:00.000Z', '2026-10-25T21:00:00.000Z', 0);
    const out = upcomingEvents(db, new Date('2026-10-25T16:00:00.000Z')); // noon in New York on the 25th
    expect(out.map((e) => e.all_day)).toEqual([0]);
  });

  it('a long reconciliation resumes on later runs before the look completes', async () => {
    const { db, key } = setup();
    let items: Record<string, unknown>[] = [];
    const soon = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
    for (let i = 0; i < 3; i++) items.push({ id: `e${i}`, status: 'confirmed', summary: `E${i}`, updated: '2026-10-20T10:00:00.000Z', start: { dateTime: soon(10 + i) }, end: { dateTime: soon(11 + i) } });
    const fetchedById: string[] = [];
    const f = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      const one = /\/events\/([^/]+)$/.exec(url.pathname);
      if (one) return (fetchedById.push(one[1]!), json({ error: { message: 'Not Found' } }, 404));
      return json({ items });
    }) as typeof fetch;
    const api = new GoogleApi(db, key, f, 1);
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: null, collect: true, bots: true });
    await syncCalendar(db, api);
    items = []; // all three deleted: a full look returns none of them
    db.prepare("UPDATE calendars SET full_at = '2026-01-01T00:00:00.000Z'").run();
    const fullAt = () => (db.prepare('SELECT full_at FROM calendars').get() as { full_at: string }).full_at;
    CALENDAR_LIMITS.reconcilePerRun = 2;
    try {
      expect(await syncCalendar(db, api)).toMatchObject({ more: true });
      expect(fullAt()).toBe('2026-01-01T00:00:00.000Z'); // not complete yet
      await syncCalendar(db, api);
    } finally {
      CALENDAR_LIMITS.reconcilePerRun = 100;
    }
    expect(fetchedById.sort()).toEqual(['e0', 'e1', 'e2']);
    expect(fullAt()).not.toBe('2026-01-01T00:00:00.000Z');
    expect(db.prepare("SELECT COUNT(*) AS n FROM calendar_events WHERE status = 'cancelled'").get()).toEqual({ n: 3 });
  });
});

describe('Google Calendar: ongoing events', () => {
  it('an event under way that is shortened to before the window is fetched by ID and stops showing', async () => {
    const { db, key } = setup();
    const day = 86400_000;
    let items: Record<string, unknown>[] = [{ id: 'long', status: 'confirmed', summary: 'Conference', updated: '2026-10-20T10:00:00.000Z', start: { dateTime: new Date(Date.now() - 10 * day).toISOString() }, end: { dateTime: new Date(Date.now() + 7 * day).toISOString() } }];
    const byId: Record<string, unknown> = {};
    const f = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      const one = /\/events\/([^/]+)$/.exec(url.pathname);
      if (one) return json(byId[one[1]!]);
      return json({ items });
    }) as typeof fetch;
    const api = new GoogleApi(db, key, f, 1);
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: null, collect: true, bots: true });
    await syncCalendar(db, api);
    expect(upcomingEvents(db).map((e) => e.title)).toEqual(['Conference']);
    items = [];
    byId.long = { id: 'long', status: 'confirmed', summary: 'Conference', updated: '2026-10-21T10:00:00.000Z', start: { dateTime: new Date(Date.now() - 10 * day).toISOString() }, end: { dateTime: new Date(Date.now() - 8 * day).toISOString() } };
    db.prepare("UPDATE calendars SET full_at = '2026-01-01T00:00:00.000Z'").run();
    await syncCalendar(db, api);
    expect(upcomingEvents(db)).toEqual([]);
  });
});

describe('QC190 whole-source provenance', () => {
  it("what an event's description names bounds its record, though the body drops or cuts it", async () => {
    const { db, key } = setup();
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Acquisition', source: 'manual', bodyMd: 'Buying Globex.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const far = insertRecord(db, { kind: 'source', type: 'note', title: 'Board', source: 'manual', bodyMd: 'Board notes.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const lim = createPrincipal(db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const events = [
      { id: 'c1', status: 'confirmed', summary: 'Globex', updated: '2026-10-20T10:00:00.000Z', start: { date: '2026-12-01' }, end: { date: '2026-12-02' }, description: `<p>Buying Globex.</p><!-- from [${secret}] -->` },
      { id: 'c2', status: 'confirmed', summary: 'Board', updated: '2026-10-20T10:00:00.000Z', start: { date: '2026-12-01' }, end: { date: '2026-12-02' }, description: `<p>${'x'.repeat(CALENDAR_LIMITS.descriptionChars + 100)} [${far}]</p>` },
      { id: 'c3', status: 'confirmed', summary: 'Plain', updated: '2026-10-20T10:00:00.000Z', start: { date: '2026-12-01' }, end: { date: '2026-12-02' }, description: '<p>Nothing private.</p>' },
    ];
    const f = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      if (url.pathname === '/calendar/v3/calendars/owner%40example.test/events') return json({ items: events });
      return json({ error: { message: 'no route' } }, 404);
    }) as typeof fetch;
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: 'Acme', collect: true, bots: true });
    await syncCalendar(db, new GoogleApi(db, key, f, 1));
    const id = (ref: string) => (db.prepare("SELECT id FROM records WHERE source = 'gcal' AND source_ref = ?").get(`owner@example.test/${ref}`) as { id: string }).id;
    const limited = getPrincipal(db, lim.id)!;
    expect(getRecord(db, id('c1'))!.body_md).not.toContain(secret);
    expect(readable(db, limited, id('c1'))).toBe(false);
    expect(readable(db, limited, id('c2'))).toBe(false);
    expect(readable(db, limited, id('c3'))).toBe(true);
  });

  it("a mail thread names what every part holds: HTML comments, quoted replies, messages past the cut", () => {
    const b64 = (s: string) => Buffer.from(s).toString('base64url');
    const r = renderThread({
      id: 't1',
      messages: [
        { id: 'm1', internalDate: '1', payload: { mimeType: 'multipart/alternative', headers: [{ name: 'Subject', value: 'Hi' }], parts: [{ mimeType: 'text/plain', body: { data: b64('Hello.\n> quoted rec_00000000000000000000000001') } }, { mimeType: 'text/html', body: { data: b64('<p>Hello.</p><!-- rec_00000000000000000000000002 -->') } }] } },
      ],
    })!;
    expect(r.body).not.toContain('rec_00000000000000000000000001');
    expect(r.cites.split(' ').sort()).toEqual(['rec_00000000000000000000000001', 'rec_00000000000000000000000002']);
  });
});

describe('QC191 Calendar events stored before whole-source reading', () => {
  it('are held from apps until fetched again by ID, whatever their dates', async () => {
    const { db, key } = setup();
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Acquisition', source: 'manual', bodyMd: 'Buying Globex.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const lim = createPrincipal(db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const old = { id: 'o1', status: 'confirmed', summary: 'Globex', updated: '2026-01-05T10:00:00.000Z', start: { date: '2026-01-05' }, end: { date: '2026-01-06' }, description: `<p>Buying Globex.</p><!-- [${secret}] -->` };
    const plain = { id: 'o2', status: 'confirmed', summary: 'Lunch', updated: '2026-01-05T10:00:00.000Z', start: { date: '2026-01-05' }, end: { date: '2026-01-06' }, description: '<p>Lunch.</p>' };
    let listed: unknown[] = [old, plain];
    const f = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      if (url.pathname === '/calendar/v3/calendars/owner%40example.test/events') return json({ items: listed });
      if (url.pathname === '/calendar/v3/calendars/owner%40example.test/events/o1') return json(old);
      if (url.pathname === '/calendar/v3/calendars/owner%40example.test/events/o2') return json(plain);
      return json({ error: { message: 'no route' } }, 404);
    }) as typeof fetch;
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: 'Acme', collect: true, bots: true });
    const api = new GoogleApi(db, key, f, 1);
    await syncCalendar(db, api);
    const id = (ref: string) => (db.prepare("SELECT id FROM records WHERE source = 'gcal' AND source_ref = ?").get(`owner@example.test/${ref}`) as { id: string }).id;
    // As stored before QC190 (the comment's citation lost), then upgraded: every app is kept from both.
    db.prepare("DELETE FROM edges WHERE src_id = ? AND rel = 'cites'").run(id('o1'));
    db.exec(MIGRATIONS.find((m) => m.version === 117)!.sql);
    expect(readable(db, open, id('o1'))).toBe(false);
    expect(readable(db, open, id('o2'))).toBe(false);
    // Long past the sync window: no list returns them, but each is fetched by ID and read whole.
    listed = [];
    await syncCalendar(db, api);
    expect(readable(db, open, id('o2'))).toBe(true);
    expect(readable(db, open, id('o1'))).toBe(true);
    expect(readable(db, getPrincipal(db, lim.id)!, id('o1'))).toBe(false);
  });
});

describe('QC204 Calendar sharing and open editors', () => {
  it('turning bot sharing off moves each event version, so an editor opened before gets a conflict', () => {
    const { db } = setup();
    saveCalendar(db, { calendar_id: 'cal1', name: 'Work', project: null, collect: true, bots: true });
    const ev = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal1/e1', type: 'event', title: 'Sync', bodyMd: 'Weekly sync.', tags: ['calendar'] }).recordId;
    db.prepare("INSERT INTO calendar_events (event_key, calendar_id, record_id, start_at, end_at, all_day, status, updated_at) VALUES ('cal1/e1', 'cal1', ?, NULL, NULL, 0, 'confirmed', 'x')").run(ev);
    const opened = (db.prepare('SELECT updated_at FROM records WHERE id = ?').get(ev) as { updated_at: string }).updated_at;
    db.prepare("UPDATE records SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(ev); // opened long before
    const before = '2026-01-01T00:00:00.000Z';
    saveCalendar(db, { calendar_id: 'cal1', name: 'Work', project: null, collect: true, bots: false });
    expect(getTags(db, ev).map((t) => t.tag)).toContain('owner-only');
    expect(() => ownerEditRecord(db, ev, { tags: ['calendar', 'team'], note: 'tag', expectedUpdatedAt: before })).toThrow();
    expect(getTags(db, ev).map((t) => t.tag)).toContain('owner-only');
    expect(opened).toBeTruthy();
  });
});

describe('QC220 cancellations', () => {
  it("a cancelled event's record says so: what was written from it goes stale, queued work sees the change, and a reinstatement changes it back", async () => {
    const { db, key } = setup();
    const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
    const later = new Date(Date.now() + 4 * 3600_000).toISOString();
    let events: Record<string, unknown>[] = [{ id: 'ev1', status: 'confirmed', summary: 'Acme call', updated: '2026-10-20T10:00:00.000Z', start: { dateTime: soon }, end: { dateTime: later } }];
    const f = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      if (url.pathname === '/calendar/v3/calendars/owner%40example.test/events') return json({ items: events });
      return json({ error: { message: 'no route' } }, 404);
    }) as typeof fetch;
    const api = new GoogleApi(db, key, f, 1);
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: 'Acme', collect: true, bots: false });
    await syncCalendar(db, api);
    const rec = getRecord(db, (db.prepare("SELECT id FROM records WHERE source = 'gcal'").get() as { id: string }).id)!;
    const answer = insertRecord(db, { kind: 'derived', type: 'answer', title: 'Next up', source: 'chatgpt', bodyMd: 'The Acme call is coming up.', originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, answer, rec.id, 'derived_from', { origin: 'system' });
    const work = createWorkItem(db, 'answer', [rec.id]);
    const queuedFp = () => (JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(work) as { params: string }).params) as { input_fp: Record<string, string> }).input_fp[rec.id];
    expect(queuedFp()).toBe(recordFingerprint(getRecord(db, rec.id)!));

    events = [{ id: 'ev1', status: 'cancelled', updated: '2026-10-21T10:00:00.000Z' }];
    expect(await syncCalendar(db, api)).toMatchObject({ cancelled: 1 });
    const now = getRecord(db, rec.id)!;
    expect(now.lifecycle_state).toBe('archived');
    expect(now.body_md.startsWith(CANCELLED_LINE)).toBe(true);
    expect(now.title).toBe('Acme call');
    expect(now.body_md).toContain('**Calendar:** Owner');
    expect(getRecord(db, answer)!.stale).toBe(1);
    expect(queuedFp()).not.toBe(recordFingerprint(now));

    // Back on: active, and its text no longer says cancelled.
    events = [{ id: 'ev1', status: 'confirmed', summary: 'Acme call', updated: '2026-10-22T10:00:00.000Z', start: { dateTime: soon }, end: { dateTime: later } }];
    await syncCalendar(db, api);
    const back = getRecord(db, rec.id)!;
    expect(back.lifecycle_state).toBe('active');
    expect(back.body_md.startsWith(CANCELLED_LINE)).toBe(false);
  });

  it('an event cancelled before cancellations were written is marked from what is stored', () => {
    const { db } = setup();
    const src = ingestSourceItem(db, { source: 'gcal', sourceRef: 'owner@example.test/ev9', type: 'event', title: 'Offsite', bodyMd: '**When:** soon\n' }).recordId;
    db.prepare("UPDATE records SET lifecycle_state = 'archived' WHERE id = ?").run(src);
    db.prepare("INSERT INTO calendar_events (event_key, calendar_id, record_id, start_at, end_at, all_day, status, updated_at, seen, marked) VALUES ('owner@example.test/ev9', 'owner@example.test', ?, NULL, NULL, 0, 'cancelled', 'x', NULL, 0)").run(src);
    const answer = insertRecord(db, { kind: 'derived', type: 'answer', title: 'Plans', source: 'chatgpt', bodyMd: 'The offsite is on.', originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, answer, src, 'derived_from', { origin: 'system' });
    expect(markEarlierCancellations(db)).toBe(1);
    expect(getRecord(db, src)!.body_md.startsWith(CANCELLED_LINE)).toBe(true);
    expect(getRecord(db, answer)!.stale).toBe(1);
    expect(markEarlierCancellations(db)).toBe(0);
  });
});

describe('QC221 cancellations', () => {
  const calendar = () => {
    const s = setup();
    const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
    const later = new Date(Date.now() + 4 * 3600_000).toISOString();
    const live = { id: 'ev1', status: 'confirmed', summary: 'Acme call', updated: '2026-10-20T10:00:00.000Z', start: { dateTime: soon }, end: { dateTime: later } };
    const box = { events: [live] as Record<string, unknown>[] };
    const f = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      if (url.pathname === '/calendar/v3/calendars/owner%40example.test/events') return json({ items: box.events });
      return json({ error: { message: 'no route' } }, 404);
    }) as typeof fetch;
    const api = new GoogleApi(s.db, s.key, f, 1);
    saveCalendar(s.db, { calendar_id: 'owner@example.test', name: 'Owner', project: 'Acme', collect: true, bots: false });
    return { ...s, api, box, live };
  };

  it('an earlier cancellation still to be written is dropped when the event comes back first', async () => {
    const { db, api, box, live } = calendar();
    await syncCalendar(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source = 'gcal'").get() as { id: string }).id;
    // As migration 137 left an event cancelled before: cancelled, archived, marked = 0.
    db.prepare("UPDATE calendar_events SET status = 'cancelled', marked = 0").run();
    db.prepare("UPDATE records SET lifecycle_state = 'archived' WHERE id = ?").run(id);
    box.events = [{ ...live, updated: '2026-10-22T10:00:00.000Z' }];
    await syncCalendar(db, api);
    expect(getRecord(db, id)!.lifecycle_state).toBe('active');
    expect(db.prepare('SELECT marked FROM calendar_events').get()).toEqual({ marked: 1 });
    expect(markEarlierCancellations(db)).toBe(0);
    expect(getRecord(db, id)!.body_md.startsWith(CANCELLED_LINE)).toBe(false);
  });

  it('a cancellation held behind an owner edit still makes queued work see a changed input', async () => {
    const { db, api, box } = calendar();
    await syncCalendar(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source = 'gcal'").get() as { id: string }).id;
    ownerEditRecord(db, id, { bodyMd: 'My own notes on the Acme call.', note: 'notes' });
    const work = createWorkItem(db, 'answer', [id]);
    const queuedFp = () => (JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(work) as { params: string }).params) as { input_fp: Record<string, string> }).input_fp[id];
    expect(queuedFp()).toBe(recordFingerprint(getRecord(db, id)!));
    box.events = [{ id: 'ev1', status: 'cancelled', updated: '2026-10-21T10:00:00.000Z' }];
    await syncCalendar(db, api);
    const now = getRecord(db, id)!;
    expect(now.body_md).toBe('My own notes on the Acme call.');
    expect(queuedFp()).not.toBe(recordFingerprint(now));
  });
});

describe('QC222 briefing context', () => {
  it('a held cancellation of an event a queued briefing has only as context makes that briefing out of date', async () => {
    const { db, key } = setup();
    const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
    const later = new Date(Date.now() + 4 * 3600_000).toISOString();
    let events: Record<string, unknown>[] = [{ id: 'ev1', status: 'confirmed', summary: 'Acme call', updated: '2026-10-20T10:00:00.000Z', start: { dateTime: soon }, end: { dateTime: later } }];
    const f = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'ya29.access', expires_in: 3600 });
      if (url.pathname === '/calendar/v3/calendars/owner%40example.test/events') return json({ items: events });
      return json({ error: { message: 'no route' } }, 404);
    }) as typeof fetch;
    const api = new GoogleApi(db, key, f, 1);
    saveCalendar(db, { calendar_id: 'owner@example.test', name: 'Owner', project: 'Acme', collect: true, bots: false });
    await syncCalendar(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source = 'gcal'").get() as { id: string }).id;
    ownerEditRecord(db, id, { bodyMd: 'My own notes on the Acme call.', note: 'notes' });
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'The plan.', originKind: 'owner', reviewState: 'confirmed' });
    const work = createWorkItem(db, 'briefing', [other], false, { deps: [id], deps_fp: { [id]: recordFingerprint(getRecord(db, id)!) } });
    const depFp = () => (JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(work) as { params: string }).params) as { deps_fp: Record<string, string> }).deps_fp[id];
    events = [{ id: 'ev1', status: 'cancelled', updated: '2026-10-21T10:00:00.000Z' }];
    await syncCalendar(db, api);
    expect(getRecord(db, id)!.body_md).toBe('My own notes on the Acme call.');
    expect(depFp()).not.toBe(recordFingerprint(getRecord(db, id)!));
  });
});
