import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// Broad QC round 1, QC1-2: the older routes that widen access take a fresh proof of who is signed in
// (N1 item 8), as every newer one does: a Road's settings and a pair's mediation. Narrowing never asks.

const staleAll = (h: Harness) => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
const freshAll = (h: Harness) => h.sq.db.prepare("UPDATE sessions SET auth_at = CAST(strftime('%s','now') AS INTEGER)").run();
const confirmRequired = (r: { status: number; body: { error?: string } }) => [r.status, r.body.error];

describe('QC1-2: a Road’s settings', () => {
  let a: Harness;
  let b: Harness;
  beforeEach(async () => {
    a = await harness();
    b = await harness();
  });
  afterEach(async () => {
    await a.close();
    await b.close();
  });

  type Road = { id: string; settings: Record<string, unknown>; settings_rev: number };
  const roadOf = async (h: Harness): Promise<Road> => ((await h.api('GET', '/api/v1/roads')).body.roads as Road[])[0]!;
  const settings = (expose: string[], over: Record<string, unknown> = {}) => ({ expose, accept: 'all', verbs: ['message.ask'], mediation: 'hold', per_min: 30, ...over });

  it('widening with a stale session is refused and changes nothing; narrowing goes through; a fresh proof widens', async () => {
    const fable = await a.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const sonnet = await a.addAgent({ name: 'Sonnet', vendor: 'anthropic', reachability: ['pull'] });
    const inv = await a.api('POST', '/api/v1/roads/invites', { label: 'Bob' });
    expect((await b.api('POST', '/api/v1/roads/connect', { code: inv.body.code })).status).toBe(200);
    const road = await roadOf(a);
    expect((await a.api('POST', `/api/v1/roads/${road.id}/approve`)).status).toBe(200);
    expect((await a.api('PUT', `/api/v1/roads/${road.id}/settings`, settings([fable.id]))).status).toBe(200);
    const put = (s: Record<string, unknown>) => a.api('PUT', `/api/v1/roads/${road.id}/settings`, s);

    staleAll(a);
    const before = await roadOf(a);
    // Each way of widening (an agent exposed, a verb, a looser mediation, a higher rate), alone, asks first.
    for (const wider of [settings([fable.id, sonnet.id]), settings([fable.id], { verbs: ['message.ask', 'message.reply'] }), settings([fable.id], { mediation: 'pass_through' }), settings([fable.id], { per_min: 60 })]) {
      const r = await put(wider);
      expect([JSON.stringify(wider), ...confirmRequired(r)]).toEqual([JSON.stringify(wider), 403, 'CONFIRM_REQUIRED']);
    }
    const unchanged = await roadOf(a);
    expect([unchanged.settings_rev, unchanged.settings]).toEqual([before.settings_rev, before.settings]);
    expect(a.sq.db.prepare("SELECT COUNT(*) AS n FROM roads WHERE id = ? AND settings LIKE '%pass_through%'").get(road.id)).toEqual({ n: 0 });

    // Narrowing, still stale: at once.
    const narrower = await put(settings([], { per_min: 10 }));
    expect(narrower.status, JSON.stringify(narrower.body)).toBe(200);
    expect((await roadOf(a)).settings).toMatchObject({ expose: [], per_min: 10 });

    // With a fresh proof the widening goes through.
    freshAll(a);
    const wider = await put(settings([fable.id], { mediation: 'pass_through', per_min: 60 }));
    expect(wider.status, JSON.stringify(wider.body)).toBe(200);
    expect((await roadOf(a)).settings).toMatchObject({ expose: [fable.id], mediation: 'pass_through', per_min: 60 });
  });
});

describe('QC1-2: a pair’s mediation', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness();
  });
  afterEach(async () => {
    await h.close();
  });

  it('a looser mode with a stale session is refused and changes nothing; a stricter one goes through; a fresh proof loosens', async () => {
    // Across vendors the default holds.
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const grok = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const put = (mode: string | null) => h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode });
    const now = () => h.sq.effectiveMediation(fable.id, grok.id)!.mode;
    expect(now()).toBe('hold');
    const pairs = () => (h.sq.db.prepare("SELECT COUNT(*) AS n FROM relationships WHERE from_id = ?").get(fable.id) as { n: number }).n;

    staleAll(h);
    for (const looser of ['pass_through', 'auto_redact']) {
      expect([looser, ...confirmRequired(await put(looser))]).toEqual([looser, 403, 'CONFIRM_REQUIRED']);
    }
    expect([now(), pairs()]).toEqual(['hold', 0]);
    // As strict (owner_edits holds too) or the same: no proof needed.
    expect((await put('owner_edits')).status).toBe(200);
    expect(now()).toBe('owner_edits');

    freshAll(h);
    expect((await put('pass_through')).status).toBe(200);
    expect(now()).toBe('pass_through');

    // Tighter again, stale: at once, step by step and back to the default (which holds).
    staleAll(h);
    expect((await put('auto_redact')).status).toBe(200);
    expect(now()).toBe('auto_redact');
    // auto_redact to pass_through loosens: asks.
    expect(confirmRequired(await put('pass_through'))).toEqual([403, 'CONFIRM_REQUIRED']);
    expect(now()).toBe('auto_redact');
    expect((await put(null)).status).toBe(200);
    expect(now()).toBe('hold');
  });

  it('clearing a pair whose default is looser than the set mode asks too', async () => {
    // Same vendor: the default passes through.
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const sonnet = await h.addAgent({ name: 'Sonnet', vendor: 'anthropic', reachability: ['pull'] });
    const put = (mode: string | null) => h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode });
    expect(h.sq.effectiveMediation(fable.id, sonnet.id)!.mode).toBe('pass_through');
    staleAll(h);
    expect((await put('hold')).status).toBe(200);
    expect(confirmRequired(await put(null))).toEqual([403, 'CONFIRM_REQUIRED']);
    expect(h.sq.effectiveMediation(fable.id, sonnet.id)!.mode).toBe('hold');
  });
});
