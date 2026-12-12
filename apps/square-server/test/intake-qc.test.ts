import { afterEach, describe, expect, it } from 'vitest';
import { applyIntakeRetention } from '../src/intake/intake.js';
import { loadConfig } from '../src/config.js';
import { harness, type Harness } from './helpers.js';
import { v7 } from './intake-helpers.js';

// Round b3's fixes to the site intake (QC-b3-6 to b3-32). Each case fails if its finding comes back.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function makeIntake(name = 'Support form') {
  const r = await h.api('POST', '/api/v1/intakes', { name });
  return { id: (r.body.intake as { id: string }).id, key: r.body.key as string };
}
const post = (key: string | null, body: unknown, headers: Record<string, string> = {}, raw?: string) =>
  fetch(`${h.base}/api/v1/intake/submissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: raw ?? JSON.stringify(body),
  });
const sid = () => ({ 'idempotency-key': v7(h.sq.now()) });
const count = (sql: string, ...a: unknown[]) => (h.sq.db.prepare(sql).get(...a) as { n: number }).n;
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();

describe('round b3 fixes', () => {
  it('QC-b3-15: a post without a sender id (Idempotency-Key) is refused', async () => {
    h = await harness();
    const a = await makeIntake();
    expect((await post(a.key, { m: 'x' })).status).toBe(400);
    expect(count('SELECT COUNT(*) AS n FROM intake_submissions')).toBe(0);
  });

  it('QC-b3-13, b3-14: the sender id is kept as a digest; deleting keeps a content-free receipt, so a retry stores nothing and the quota still counts it', async () => {
    h = await harness({ env: { TS_INTAKE_PER_MINUTE: '2' } });
    const a = await makeIntake();
    const form77 = v7(h.sq.now());
    const first = await post(a.key, { message: 'please forget me' }, { 'idempotency-key': form77 });
    expect(first.status).toBe(201);
    const rows = JSON.stringify(h.sq.db.prepare('SELECT * FROM intake_submissions').all());
    expect(rows).not.toContain(form77);
    expect(rows).not.toContain(form77.replace(/-/g, ''));
    const { id } = (await first.json()) as { id: string };
    expect((await h.api('DELETE', `/api/v1/intakes/${a.id}/submissions/${id}`)).status).toBe(200);
    const again = await post(a.key, { message: 'please forget me' }, { 'idempotency-key': form77 });
    expect(again.status).toBe(200);
    expect(JSON.stringify(h.sq.db.prepare('SELECT * FROM intake_submissions').all())).not.toContain('forget me');
    expect((await post(a.key, { m: 'two' }, sid())).status).toBe(201);
    expect((await post(a.key, { m: 'three' }, sid())).status).toBe(429);
  });

  it('QC-b3-16: a known receipt or an exhausted quota is answered before the body is read', async () => {
    h = await harness({ env: { TS_INTAKE_MAX_BYTES: '1024', TS_INTAKE_PER_MINUTE: '1' } });
    const a = await makeIntake();
    const k1 = v7(h.sq.now());
    expect((await post(a.key, { m: 'one' }, { 'idempotency-key': k1 })).status).toBe(201);
    const big = JSON.stringify({ m: 'x'.repeat(5000) });
    expect((await post(a.key, null, { 'idempotency-key': k1 }, big)).status).toBe(200);
    // Over the wire cap, or over the minute's quota: refused before the body is read.
    expect((await post(a.key, null, sid(), big)).status).toBe(413);
    expect((await post(a.key, { m: 'two' }, sid())).status).toBe(429);
  });

  it('QC-b3-12, b3-24, b3-25: credentials found with their field names (an intake key too), final values bounded, inherited names kept as sent', async () => {
    h = await harness();
    const a = await makeIntake();
    const b = await makeIntake('Other');
    expect((await post(a.key, { password: 'hunter2-correct-horse', note: b.key, __proto__x: 'p', constructor: 'c', toString: 't' }, sid())).status).toBe(201);
    const f = JSON.parse((h.sq.db.prepare('SELECT fields FROM intake_submissions').get() as { fields: string }).fields) as Record<string, string>;
    // Field names decide nothing (b3-v4): a short password is stored as typed; a real key shape is removed.
    expect(f.password).toBe('hunter2-correct-horse');
    expect(f.note).toMatch(/removed/);
    expect([f.constructor, f.toString, f.__proto__x]).toEqual(['c', 't', 'p']);
    const many = new URLSearchParams();
    for (let i = 0; i < 3; i++) many.append('choice', 'y'.repeat(3000));
    const r = await fetch(`${h.base}/api/v1/intake/submissions`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${a.key}`, ...sid() }, body: many.toString() });
    expect(r.status).toBe(413);
  });

  it('QC-b3-17: a Square-wide budget for stored submissions is checked before storing', async () => {
    h = await harness({ env: { TS_INTAKE_MAX_STORED_BYTES: '1048576', TS_INTAKE_MAX_BYTES: '65536', TS_INTAKE_PER_MINUTE: '600', TS_INTAKE_PER_DAY: '100000' } });
    const a = await makeIntake();
    let refused = 0;
    for (let i = 0; i < 25; i++) {
      const r = await post(a.key, Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((k) => [k, 'z'.repeat(7_500)])), sid());
      if (r.status !== 201) refused++;
    }
    expect(refused).toBeGreaterThan(0);
    expect(count('SELECT COALESCE(SUM(bytes), 0) AS n FROM intake_submissions')).toBeLessThanOrEqual(1048576);
  });

  it('QC-b3-6: each form\'s retention applies before the batch limit; expired rows are never listed', async () => {
    h = await harness();
    const long = await makeIntake('Long');
    const short = await makeIntake('Short');
    await h.api('PATCH', `/api/v1/intakes/${long.id}`, { retention_days: 3650 });
    await h.api('PATCH', `/api/v1/intakes/${short.id}`, { retention_days: 1 });
    const old = new Date(h.sq.now() - 400 * 24 * 3600_000).toISOString();
    const ins = h.sq.db.prepare("INSERT INTO intake_submissions (id, intake_id, sender_digest, received_at, fields, bytes) VALUES (?, ?, ?, ?, '{\"m\":\"x\"}', 9)");
    for (let i = 0; i < 520; i++) ins.run(`isb_${String(i).padStart(26, '0')}`, long.id, `d${i}`, old);
    ins.run(`isb_${'z'.repeat(26)}`, short.id, 'dz', new Date(h.sq.now() - 2 * 24 * 3600_000).toISOString());
    expect(((await h.api('GET', `/api/v1/intakes/${short.id}/submissions`)).body.submissions as unknown[]).length).toBe(0);
    applyIntakeRetention(h.sq);
    expect(count("SELECT COUNT(*) AS n FROM intake_submissions WHERE intake_id = ? AND fields IS NOT NULL", short.id)).toBe(0);
  });

  it('QC-b3-9: deleting, removing, or shortening retention needs a fresh proof', async () => {
    h = await harness();
    const a = await makeIntake();
    const r = await post(a.key, { m: 'x' }, sid());
    const { id } = (await r.json()) as { id: string };
    stale();
    expect((await h.api('DELETE', `/api/v1/intakes/${a.id}/submissions/${id}`)).body.error).toBe('CONFIRM_REQUIRED');
    expect((await h.api('PATCH', `/api/v1/intakes/${a.id}`, { retention_days: 7 })).body.error).toBe('CONFIRM_REQUIRED');
    expect((await h.api('PATCH', `/api/v1/intakes/${a.id}`, { retention_days: 365 })).status).toBe(200);
    expect((await h.api('DELETE', `/api/v1/intakes/${a.id}`)).body.error).toBe('CONFIRM_REQUIRED');
  });

  it('QC-b3-21: the list pages by (time, id), ties included', async () => {
    h = await harness();
    const a = await makeIntake();
    const at = new Date(h.sq.now()).toISOString();
    const ins = h.sq.db.prepare("INSERT INTO intake_submissions (id, intake_id, sender_digest, received_at, fields, bytes) VALUES (?, ?, ?, ?, '{\"m\":\"x\"}', 9)");
    for (let i = 0; i < 150; i++) ins.run(`isb_${String(i).padStart(26, '0')}`, a.id, `d${i}`, at);
    const one = (await h.api('GET', `/api/v1/intakes/${a.id}/submissions`)).body as { submissions: { id: string }[]; next: string | null };
    const two = (await h.api('GET', `/api/v1/intakes/${a.id}/submissions?before=${encodeURIComponent(one.next!)}`)).body as { submissions: { id: string }[]; next: string | null };
    expect(new Set([...one.submissions, ...two.submissions].map((s) => s.id)).size).toBe(150);
    expect(two.next).toBeNull();
  });

  it('QC-b3-18: export is streamed and ends with a completeness mark', async () => {
    h = await harness();
    const a = await makeIntake();
    for (let i = 0; i < 3; i++) await post(a.key, { m: `n${i}` }, sid());
    const r = await fetch(`${h.base}/api/v1/intakes/${a.id}/export`, { headers: { cookie: h.cookie } });
    const j = (await r.json()) as { submissions: unknown[]; complete: boolean };
    expect([j.submissions.length, j.complete]).toEqual([3, true]);
  });

  it('QC-b3-28: an anonymous caller gets the signed-out shell\'s own answer, with no limiter headers', async () => {
    h = await harness();
    const r = await post('tsi_nope', { m: 'x' }, sid());
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
    expect([...r.headers.keys()].filter((k) => k.toLowerCase().startsWith('ratelimit'))).toEqual([]);
    const owner = await fetch(`${h.base}/api/v1/intakes`, { headers: { authorization: 'Bearer x' } });
    expect(owner.status).toBe(401);
  });

  it('QC-b3-29: a closed cutover refuses public submissions', async () => {
    h = await harness({ env: { TS_CUTOVER_CLOSED: '1' } });
    h.sq.db.prepare("INSERT INTO intakes (id, name, key_hash, created_at) VALUES ('itk_x', 'X', ?, 'x')").run((await import('@tensorsquare/contracts')).sha256hex('tsi_cutoverkey'));
    const r = await post('tsi_cutoverkey', { m: 'x' }, sid());
    expect(r.status).toBe(503);
    expect(count('SELECT COUNT(*) AS n FROM intake_submissions')).toBe(0);
  });

  it('QC-b3-30: a history write failing after a stored submission still answers stored', async () => {
    h = await harness();
    const a = await makeIntake();
    const j = h.sq.journal as unknown as { append: (e: unknown) => void };
    const real = j.append.bind(j);
    j.append = () => {
      throw new Error('history unavailable');
    };
    try {
      expect((await post(a.key, { m: 'x' }, sid())).status).toBe(201);
    } finally {
      j.append = real;
    }
  });

  it('QC-b3-19: the size setting stops at 64 KiB', () => {
    expect(() => loadConfig({ TS_HANDLE: 'demo', TS_DATA_DIR: '/tmp/x', TS_INTAKE_MAX_BYTES: '262144' })).toThrow(/TS_INTAKE_MAX_BYTES/);
    expect(loadConfig({ TS_HANDLE: 'demo', TS_DATA_DIR: '/tmp/x', TS_INTAKE_MAX_BYTES: '65536' }).intake.maxBytes).toBe(65536);
  });
});
