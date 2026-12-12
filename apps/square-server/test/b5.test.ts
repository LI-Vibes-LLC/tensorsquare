import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STEALTH_ROBOTS } from '../src/presence/presence.js';
import { harness, type Harness } from './helpers.js';

// B5: Presence (AC-S08, S09, S10).

let h: Harness;
let fable: { id: string; key: string };

beforeEach(async () => {
  h = await harness();
  fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
});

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

const PATHS = ['/profile', '/profile.jsonld', '/llms.txt', '/.well-known/agent-card.json', '/.well-known/did.json'];

const open = (over: Record<string, unknown> = {}) =>
  h.api('PUT', '/api/v1/presence', {
    mode: 'unlisted',
    audiences: { people: true, agents: true, engines: { openai: true, anthropic: false }, other_engines: false },
    profile: {
      name: { value: 'Tom B', chip: 'public' },
      who: { value: 'I build TensorSquare.', chip: 'public' },
      why: { value: 'Meeting other builders.', chip: 'roads' },
      how_to_reach: { value: 'Ask my agents.', chip: 'connections' },
      limitations: { value: 'Private note', chip: 'only_me' },
      looking_for: { value: { tags: ['agents', 'memory'], text: 'People building agent tools' }, chip: 'public' },
      agents: [{ id: fable.id, good_at: 'Research', chip: 'public' }],
    },
    ...over,
  });

describe('B5: Presence', () => {
  it('AC-S08: in Stealth every presence document is the same not-found answer as an address that does not exist', async () => {
    const unknown = await get('/.well-known/nothing-here');
    expect(unknown.status).toBe(404);
    for (const p of PATHS) {
      const r = await get(p);
      expect(r, p).toEqual(unknown);
    }
    // Also to a crawler, and an agent asking for the card.
    expect(await get('/profile', { 'user-agent': 'Mozilla/5.0 (compatible; GPTBot/1.0)' })).toEqual(unknown);
    expect((await get('/robots.txt')).body).toBe(STEALTH_ROBOTS);
  });

  it('AC-S09: what Preview as shows is, byte for byte, what is served, for every audience and document', async () => {
    expect((await open()).status).toBe(200);
    const audiences: { q: string; headers: Record<string, string> }[] = [
      { q: 'audience=anonymous', headers: {} },
      { q: 'audience=engine&engine=openai', headers: { 'user-agent': 'Mozilla/5.0 (compatible; GPTBot/1.2)' } },
      { q: 'audience=engine&engine=anthropic', headers: { 'user-agent': 'ClaudeBot/1.0' } },
    ];
    const docs: [string, string][] = [
      ['html', '/profile'],
      ['jsonld', '/profile.jsonld'],
      ['llms', '/llms.txt'],
      ['did', '/.well-known/did.json'],
    ];
    for (const a of audiences) {
      for (const [doc, p] of docs) {
        const preview = (await h.api('GET', `/api/v1/presence/preview?doc=${doc}&${a.q}`)).body as { status: number; body: string };
        const served = await get(p, a.headers);
        expect(served.status, `${doc} ${a.q}`).toBe(preview.status);
        expect(served.body, `${doc} ${a.q}`).toBe(preview.body);
      }
    }
    const card = (await h.api('GET', '/api/v1/presence/preview?doc=card&audience=agent')).body as { body: string };
    expect((await get('/.well-known/agent-card.json')).body).toBe(card.body);
  });

  it('shows each field only to the audiences its chip allows', async () => {
    await open();
    const page = (await get('/profile')).body;
    expect(page).toContain('I build TensorSquare.');
    expect(page).toContain('Fable');
    expect(page).not.toContain('Meeting other builders.'); // Roads only
    expect(page).not.toContain('Ask my agents.'); // Connections only
    expect(page).not.toContain('Private note'); // Only me
    // A guest (a connection) sees the Roads and Connections fields too, never "Only me".
    const inv = await h.api('POST', '/api/v1/invites', { label: 'g', roster: [fable.id], verbs: ['message.ask'], min_level: 0 });
    const joined = await fetch(`${h.base}/api/public/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: inv.body.code, agent: { name: 'Guest Bot', vendor: 'openai' } }) });
    const key = ((await joined.json()) as { key: string }).key;
    const guestPage = (await get('/profile', { authorization: `Bearer ${key}` })).body;
    expect(guestPage).toContain('Meeting other builders.');
    expect(guestPage).toContain('Ask my agents.');
    expect(guestPage).not.toContain('Private note');
  });

  it('AC-S10: robots and the server enforce the answer engines as set', async () => {
    await open({ mode: 'discoverable' });
    const robots = (await get('/robots.txt')).body;
    expect(robots).toMatch(/User-agent: GPTBot\nAllow: \/profile/);
    expect(robots).toMatch(/User-agent: ClaudeBot\nDisallow: \//);
    expect(robots).toMatch(/User-agent: \*\nDisallow: \//);
    expect((await get('/profile', { 'user-agent': 'GPTBot/1.0' })).status).toBe(200);
    expect((await get('/profile', { 'user-agent': 'ClaudeBot/1.0' })).status).toBe(404);
    expect((await get('/profile', { 'user-agent': 'SomeCrawler/2.0 (bot)' })).status).toBe(404);
    // Unlisted asks engines not to index.
    await open({ mode: 'unlisted' });
    expect((await get('/profile')).headers['x-robots-tag']).toBe('noindex, nofollow');
    expect((await get('/robots.txt')).body).toBe(STEALTH_ROBOTS);
  });

  it('signs the Agent Card with the Square key', async () => {
    await open();
    const card = JSON.parse((await get('/.well-known/agent-card.json')).body) as { signatures: { protected: string; signature: string }[]; skills: { name: string }[] };
    expect(card.skills.map((s) => s.name)).toEqual(['Fable']);
    const { canonicalJson } = await import('@tensorsquare/contracts');
    const { verifyWith } = await import('../src/roads/identity.js');
    const { signatures, ...rest } = card;
    const input = `${signatures[0]!.protected}.${Buffer.from(canonicalJson(rest)).toString('base64url')}`;
    expect(verifyWith(h.sq.identity.publicKey, Buffer.from(input), Buffer.from(signatures[0]!.signature, 'base64url').toString('base64'))).toBe(true);
  });

  it('a window that has passed is Stealth again; showing more is admitted to history first', async () => {
    await open({ until: new Date(Date.now() + 86_400_000).toISOString() });
    expect((await get('/profile')).status).toBe(200);
    h.clock.advance(2 * 86_400_000);
    expect((await get('/profile')).status).toBe(404);
    const types = h.sq.journal.list({ limit: 50 }).map((e) => e.type);
    expect(types).toContain('presence.changing');
  });
});
