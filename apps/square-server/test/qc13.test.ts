import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC13: the B5 Presence fixes (and the worker's retention loop).

let h: Harness;

afterEach(async () => {
  await h.close();
});

const get = async (p: string, headers: Record<string, string> = {}) => {
  const r = await fetch(`${h.base}${p}`, { headers });
  const body = await r.text();
  const hs: Record<string, string> = {};
  r.headers.forEach((v, k) => {
    if (k !== 'date' && !k.startsWith('ratelimit')) hs[k] = v;
  });
  return { status: r.status, headers: hs, body };
};

const types = () => h.sq.journal.list({ limit: 200 }).map((e) => e.type);

describe('QC13', () => {
  it('QC13-4: removing or extending a deadline is admitted first; adding one is not a widening', async () => {
    h = await harness();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    expect((await h.api('PUT', '/api/v1/presence', { mode: 'unlisted', until, audiences: { people: true } })).status).toBe(200);
    const before = types().filter((t) => t === 'presence.changing').length;
    // No end: forever, so more than before.
    expect((await h.api('PUT', '/api/v1/presence', { mode: 'unlisted', until: null, audiences: { people: true } })).status).toBe(200);
    expect(types().filter((t) => t === 'presence.changing').length).toBe(before + 1);
    // An end again: less.
    expect((await h.api('PUT', '/api/v1/presence', { mode: 'unlisted', until, audiences: { people: true } })).status).toBe(200);
    expect(types().filter((t) => t === 'presence.changing').length).toBe(before + 1);
    expect(types()).toContain('presence.changed');
  });

  it('QC13-5: an agent removed after it was featured never blocks a save, and is dropped', async () => {
    h = await harness();
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    expect((await h.api('PUT', '/api/v1/presence', { mode: 'unlisted', audiences: { people: true }, profile: { agents: [{ id: a.id, good_at: 'x', chip: 'public' }] } })).status).toBe(200);
    expect((await h.api('DELETE', `/api/v1/agents/${a.id}`)).status).toBe(200);
    const r = await h.api('PUT', '/api/v1/presence', { mode: 'stealth', profile: { agents: [{ id: a.id, good_at: 'x', chip: 'public' }] } });
    expect(r.status).toBe(200);
    expect((r.body.settings as { profile: { agents: unknown[] } }).profile.agents).toEqual([]);
    // An agent never featured, and not on the roster, is still refused.
    const bad = await h.api('PUT', '/api/v1/presence', { mode: 'stealth', profile: { agents: [{ id: 'prn_0000000000000000000000000z', good_at: '', chip: 'public' }] } });
    expect(bad.status).toBe(400);
  });

  it('QC13-6: a refused document answers before anything is written; hits are counted afterwards', async () => {
    h = await harness();
    await get('/profile');
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM presence_hits').get() as { n: number }).n).toBe(0);
    const stats = (await h.api('GET', '/api/v1/presence')).body.stats as { doc: string; served: boolean; n: number }[];
    expect(stats.find((s) => s.doc === 'html' && !s.served)?.n).toBe(1);
  });

  it('QC13-7: with the web app built, an unknown address is still the one not-found answer', async () => {
    const web = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-web-'));
    fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>Square</title>');
    h = await harness({ env: { TS_WEB_DIR: web } });
    const unknown = await get('/profile-missing');
    expect(unknown.status).toBe(404);
    expect(await get('/profile')).toEqual(unknown);
    expect(await get('/.well-known/nothing')).toEqual(unknown);
    expect((await get('/agents')).status).toBe(200);
    expect((await get('/agents/prn_0000000000000000000000000z')).status).toBe(200);
  });

  it('QC13-8, QC13-9, QC13-11, QC13-12: headers, card audience, the card itself', async () => {
    h = await harness();
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    await h.api('PUT', '/api/v1/presence', { mode: 'discoverable', audiences: { people: false, agents: true }, profile: { agents: [{ id: a.id, good_at: 'Research', chip: 'public' }] } });
    // People off, agents on: the visitor preview of the card is what a plain GET of the card gets.
    const preview = (await h.api('GET', '/api/v1/presence/preview?doc=card&audience=visitor')).body as { status: number; headers: Record<string, string>; body: string };
    const served = await get('/.well-known/agent-card.json');
    expect(preview.status).toBe(200);
    expect(served.status).toBe(200);
    expect(served.body).toBe(preview.body);
    // The indexing header served is the one previewed (not the server's default noindex).
    expect(served.headers['x-robots-tag']).toBe(preview.headers['x-robots-tag']);
    expect(served.headers['x-robots-tag']).toBe('all');
    // A card a client can use: an interface per agent shown, and the key to verify it in its signature.
    const card = JSON.parse(served.body) as { supportedInterfaces: { url: string; protocolBinding: string }[]; skills: { id: string }[]; signatures: { protected: string }[] };
    expect(card.supportedInterfaces).toEqual([{ url: `${h.base}/a2a/agents/${a.id}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
    expect(card.skills[0]!.id).toBe(a.id);
    const header = JSON.parse(Buffer.from(card.signatures[0]!.protected, 'base64url').toString('utf8')) as { jwk: { x: string } };
    expect(header.jwk.x).toBe(h.sq.identity.publicKey);
    // The profile page is not for people here: a visitor gets the not-found answer, in preview too.
    expect((await get('/profile')).status).toBe(404);
    expect(((await h.api('GET', '/api/v1/presence/preview?doc=html&audience=visitor')).body as { status: number }).status).toBe(404);
  }, 20_000); // Its own harness and many requests: the 5 s default can time out under load.

  it('QC13-9: a removed guest previews as a visitor; a Road that is not open previews as nothing', async () => {
    h = await harness();
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    await h.api('PUT', '/api/v1/presence', { mode: 'unlisted', audiences: { people: true }, profile: { who: { value: 'Hello', chip: 'public' }, why: { value: 'Connections only', chip: 'connections' } } });
    const inv = await h.api('POST', '/api/v1/invites', { label: 'g', roster: [a.id], verbs: ['message.ask'], min_level: 0 });
    const joined = (await (await fetch(`${h.base}/api/public/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: inv.body.code, agent: { name: 'Guest Bot', vendor: 'openai' } }) })).json()) as { key: string; principal: { id: string } };
    const guestId = (h.sq.db.prepare("SELECT id FROM principals WHERE kind = 'guest'").get() as { id: string }).id;
    const asGuest = (await h.api('GET', `/api/v1/presence/preview?doc=html&audience=guest&id=${guestId}`)).body as { body: string };
    expect(asGuest.body).toContain('Connections only');
    expect(asGuest.body).toBe((await get('/profile', { authorization: `Bearer ${joined.key}` })).body);
    await h.api('DELETE', `/api/v1/guests/${guestId}`);
    const after = (await h.api('GET', `/api/v1/presence/preview?doc=html&audience=guest&id=${guestId}`)).body as { body: string };
    expect(after.body).not.toContain('Connections only');
    expect(after.body).toBe((await get('/profile', { authorization: `Bearer ${joined.key}` })).body);
    const road = await h.api('GET', '/api/v1/presence/preview?doc=card&audience=road&id=rod_0000000000000000000000000z');
    expect(road.status).toBe(404);
  });

  it('QC13-2: retention runs in its own pass, not in custody maintenance', async () => {
    h = await harness();
    const m = await h.worker.maintain();
    expect(m.retention).toBeNull();
    const r = await h.worker.retention();
    expect(r.retention).not.toBeNull();
  });
});
