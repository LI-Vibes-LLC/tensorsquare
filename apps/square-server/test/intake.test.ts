import { afterEach, describe, expect, it } from 'vitest';
import { sha256hex } from '@tensorsquare/contracts';
import { applyIntakeRetention, intakeAfterRestore } from '../src/intake/intake.js';
import { harness, type Harness } from './helpers.js';
import { v7 } from './intake-helpers.js';

// The site intake (B3): a write-only key per intake, one public endpoint, limits before storage, outside text kept as
// text, deletion, retention, export, and keys voided after a restore.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function makeIntake(name = 'Support form') {
  const r = await h.api('POST', '/api/v1/intakes', { name });
  expect(r.status).toBe(201);
  return { id: (r.body.intake as { id: string }).id, key: r.body.key as string, address: r.body.address as string };
}

function post(key: string | null, body: string, type = 'application/json', headers: Record<string, string> = {}, query = '') {
  return fetch(`${h.base}/api/v1/intake/submissions${query}`, {
    method: 'POST',
    // A fresh sender id per post unless the test gives one (required since QC-b3-15; a UUIDv7 since design-19).
    headers: { 'content-type': type, 'idempotency-key': v7(h.sq.now()), ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body,
  });
}

// Submissions still holding content (a deleted one stays as a content-free receipt: QC-b3-14).
const stored = (id?: string) => (h.sq.db.prepare(`SELECT COUNT(*) AS n FROM intake_submissions WHERE fields IS NOT NULL${id ? ' AND intake_id = ?' : ''}`).get(...(id ? [id] : [])) as { n: number }).n;

describe('the site intake', () => {
  it('an intake has a write-only key shown once; a post with it becomes a dated submission, as sent', async () => {
    h = await harness();
    const it1 = await makeIntake();
    expect(it1.key).toMatch(/^tsi_[A-Za-z0-9_-]{40,}$/);
    expect(it1.address).toBe(`${h.sq.config.publicUrl}/api/v1/intake/submissions`);
    // Only its hash is kept, and the list never shows the key again.
    expect(h.sq.db.prepare('SELECT key_hash FROM intakes WHERE id = ?').get(it1.id)).toEqual({ key_hash: sha256hex(it1.key) });
    const list = await h.api('GET', '/api/v1/intakes');
    expect(JSON.stringify(list.body)).not.toContain(it1.key);
    const r = await post(it1.key, JSON.stringify({ name: 'Ana', email: 'ana@example.com', topics: ['billing', 'login'], urgent: true }));
    expect(r.status).toBe(201);
    const f = await post(it1.key, 'name=Ben&message=Hello%20there&choice=a&choice=b', 'application/x-www-form-urlencoded');
    expect(f.status).toBe(201);
    const subs = await h.api('GET', `/api/v1/intakes/${it1.id}/submissions`);
    const got = (subs.body.submissions as { fields: Record<string, string>; untrusted: boolean }[]).map((s) => s.fields);
    expect(got).toEqual([
      { name: 'Ben', message: 'Hello there', choice: 'a, b' },
      { name: 'Ana', email: 'ana@example.com', topics: 'billing, login', urgent: 'true' },
    ]);
    expect((subs.body.submissions as { untrusted: boolean }[]).every((s) => s.untrusted)).toBe(true);
  });

  it('a key can only add to its own intake: no key, a wrong or revoked key, or a key in the address is refused and nothing is stored', async () => {
    h = await harness();
    const a = await makeIntake('A');
    const b = await makeIntake('B');
    const body = JSON.stringify({ message: 'hi' });
    expect((await post(null, body)).status).toBe(401);
    expect((await post('tsi_wrong', body)).status).toBe(401);
    expect((await post(a.key, body, 'application/json', {}, `?key=${a.key}`)).status).toBe(400);
    expect((await post(a.key, body)).status).toBe(201);
    expect([stored(a.id), stored(b.id)]).toEqual([1, 0]);
    // The key reads nothing: the owner's routes need the owner's session.
    const read = await fetch(`${h.base}/api/v1/intakes/${a.id}/submissions`, { headers: { authorization: `Bearer ${a.key}` } });
    expect([401, 403]).toContain(read.status);
    // Revoked: refused at once. A new key: the old one stops.
    expect((await h.api('DELETE', `/api/v1/intakes/${a.id}/key`)).status).toBe(200);
    expect((await post(a.key, body)).status).toBe(401);
    const fresh = await h.api('POST', `/api/v1/intakes/${b.id}/key`);
    expect((await post(b.key, body)).status).toBe(401);
    expect((await post(fresh.body.key as string, body)).status).toBe(201);
    expect([stored(a.id), stored(b.id)]).toEqual([1, 1]);
  });

  it('limits are checked before anything is stored: size, shape, a minute, a day; a retried post is stored once', async () => {
    h = await harness({ env: { TS_INTAKE_MAX_BYTES: '1024', TS_INTAKE_PER_MINUTE: '3', TS_INTAKE_PER_DAY: '4' } });
    const a = await makeIntake();
    expect((await post(a.key, JSON.stringify({ message: 'x'.repeat(2000) }))).status).toBe(413);
    expect((await post(a.key, JSON.stringify({ nested: { no: 1 } }))).status).toBe(400);
    expect((await post(a.key, '{}')).status).toBe(400);
    expect((await post(a.key, 'plain text', 'text/plain')).status).toBe(400);
    expect(stored()).toBe(0);
    const form1 = v7(h.sq.now());
    const once = await post(a.key, JSON.stringify({ message: 'one' }), 'application/json', { 'idempotency-key': form1 });
    const again = await post(a.key, JSON.stringify({ message: 'one' }), 'application/json', { 'idempotency-key': form1 });
    expect([once.status, again.status]).toEqual([201, 200]);
    expect(((await again.json()) as { id: string }).id).toBe(((await once.json()) as { id: string }).id);
    expect((await post(a.key, JSON.stringify({ message: 'two' }))).status).toBe(201);
    expect((await post(a.key, JSON.stringify({ message: 'three' }))).status).toBe(201);
    expect((await post(a.key, JSON.stringify({ message: 'four' }))).status).toBe(429);
    expect(stored()).toBe(3);
    h.clock.advance(61_000);
    expect((await post(a.key, JSON.stringify({ message: 'four' }))).status).toBe(201);
    h.clock.advance(61_000);
    expect((await post(a.key, JSON.stringify({ message: 'five' }))).status).toBe(429);
    expect(stored()).toBe(4);
  });

  it('a submission is outside text: credential-looking values are not kept, and history holds ids and counts only', async () => {
    h = await harness();
    const a = await makeIntake();
    const secret = 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    expect((await post(a.key, JSON.stringify({ message: 'Please call me back about the invoice', token: secret }))).status).toBe(201);
    const row = h.sq.db.prepare('SELECT fields FROM intake_submissions').get() as { fields: string };
    expect(row.fields).not.toContain(secret);
    expect(JSON.parse(row.fields).token).toMatch(/removed/);
    expect((await post(a.key, JSON.stringify({ [secret]: 'x' }))).status).toBe(400);
    const events = JSON.stringify(h.sq.journal.list({ limit: 200 }));
    expect(events).toContain('intake.submission_received');
    expect(events).not.toContain('invoice');
    expect(events).not.toContain(a.key);
  });

  it('the owner can delete a submission, export them, set retention, and remove the intake', async () => {
    h = await harness();
    const a = await makeIntake();
    for (const m of ['one', 'two', 'three']) expect((await post(a.key, JSON.stringify({ message: m }))).status).toBe(201);
    const subs = (await h.api('GET', `/api/v1/intakes/${a.id}/submissions`)).body.submissions as { id: string }[];
    expect((await h.api('DELETE', `/api/v1/intakes/${a.id}/submissions/${subs[0]!.id}`)).status).toBe(200);
    expect(stored(a.id)).toBe(2);
    const exp = await h.api('GET', `/api/v1/intakes/${a.id}/export`);
    expect(exp.headers.get('content-disposition')).toMatch(/attachment/);
    expect((exp.body.submissions as { fields: { message: string } }[]).map((s) => s.fields.message)).toEqual(['one', 'two']);
    // Retention: older than its days, gone.
    expect((await h.api('PATCH', `/api/v1/intakes/${a.id}`, { retention_days: 1 })).status).toBe(200);
    h.clock.advance(2 * 24 * 3600_000);
    expect((await post(a.key, JSON.stringify({ message: 'new' }))).status).toBe(201);
    expect(applyIntakeRetention(h.sq)).toBe(2);
    expect(stored(a.id)).toBe(1);
    expect((await h.api('DELETE', `/api/v1/intakes/${a.id}`)).status).toBe(200);
    expect(stored(a.id)).toBe(0);
    expect((await post(a.key, JSON.stringify({ message: 'after' }))).status).toBe(401);
  });

  it('the owner API is the owner\'s: no session, no intake', async () => {
    h = await harness();
    expect((await h.api('GET', '/api/v1/intakes', undefined, { cookie: null })).status).toBe(401);
    expect((await h.api('POST', '/api/v1/intakes', { name: 'X' }, { csrf: null })).status).toBe(403);
    expect((await h.api('POST', '/api/v1/intakes', { name: 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8' })).status).toBe(400);
  });

  it('after a restore every intake key is void: the owner makes new ones', async () => {
    h = await harness();
    const a = await makeIntake();
    expect(intakeAfterRestore(h.sq).keys).toBe(1);
    expect((await post(a.key, JSON.stringify({ message: 'hi' }))).status).toBe(401);
    expect(intakeAfterRestore(h.sq).keys).toBe(0);
  });
});
