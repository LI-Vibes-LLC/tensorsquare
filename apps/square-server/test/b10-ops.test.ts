import { afterEach, describe, expect, it } from 'vitest';
import { base32Decode, currentStep, hotp } from '../src/auth/totp.js';
import { createSetupLink } from '../src/ops/setup.js';
import { HttpStats, LOOP_STALE_MS, recordLoop, recordTask, workerLoops } from '../src/ops/metrics.js';
import { harness, type Harness } from './helpers.js';

// B10 (local parts): onboarding from a setup link, getting started, metrics.

let h: Harness;

afterEach(async () => {
  await h.close();
});

const anon = { cookie: null, csrf: null } as const;
const tokenOf = (url: string) => url.split('#')[1]!;
const codeFor = (secret: string, nowMs: number) => hotp(base32Decode(secret), currentStep(nowMs));

describe('B10: onboarding', () => {
  it('a setup link makes the owner account once, with a working authenticator, and then signs in as usual', async () => {
    h = await harness({ noOwner: true });
    const link = createSetupLink(h.sq);
    expect(link.url).toMatch(/\/setup#tssu_[A-Za-z0-9_-]{43}$/);
    const token = tokenOf(link.url);
    expect(JSON.stringify(h.sq.db.prepare('SELECT * FROM setup_tokens').all())).not.toContain(token);
    const begun = await h.api('POST', '/api/v1/setup/begin', { token }, anon);
    expect(begun.status, JSON.stringify(begun.body)).toBe(200);
    const secret = begun.body.totp_secret as string;
    const wrong = await h.api('POST', '/api/v1/setup/finish', { token, username: 'ada', password: 'a long enough password', code: '000000' }, anon);
    expect(wrong.status).toBe(401);
    const code = codeFor(secret, h.clock.now());
    const done = await h.api('POST', '/api/v1/setup/finish', { token, username: 'ada', password: 'a long enough password', code }, anon);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.recovery_codes as string[]).toHaveLength(10);
    // Used up: neither step works again, and the page is gone.
    expect((await h.api('POST', '/api/v1/setup/begin', { token }, anon)).status).toBe(401);
    expect((await h.api('POST', '/api/v1/setup/finish', { token, username: 'eve', password: 'a long enough password', code }, anon)).status).toBe(401);
    // The code used at setup can't sign in again; the next one does.
    expect((await h.api('POST', '/api/v1/session', { password: 'a long enough password', code }, anon)).status).toBe(401);
    h.clock.advance(30_000);
    const next = await h.api('POST', '/api/v1/session', { password: 'a long enough password', code: codeFor(secret, h.clock.now()) }, anon);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect(() => createSetupLink(h.sq)).toThrow(/already has an owner/);
    const cookie = (next.headers.get('set-cookie') ?? '').split(';')[0]!;
    const act = await h.api('GET', '/api/v1/activity', undefined, { cookie });
    expect((act.body.events as { type: string }[]).map((e) => e.type)).toEqual(expect.arrayContaining(['owner.setup_link', 'owner.created']));
  });

  it('a newer link replaces the older; links expire; ten wrong codes end one', async () => {
    h = await harness({ noOwner: true });
    const first = tokenOf(createSetupLink(h.sq).url);
    const second = tokenOf(createSetupLink(h.sq).url);
    expect((await h.api('POST', '/api/v1/setup/begin', { token: first }, anon)).status).toBe(401);
    expect((await h.api('POST', '/api/v1/setup/begin', { token: second }, anon)).status).toBe(200);
    for (let i = 0; i < 10; i++) await h.api('POST', '/api/v1/setup/finish', { token: second, username: 'ada', password: 'a long enough password', code: '000000' }, anon);
    expect((await h.api('POST', '/api/v1/setup/begin', { token: second }, anon)).status).toBe(401);
    const third = tokenOf(createSetupLink(h.sq).url);
    h.clock.advance(72 * 3_600_000 + 1);
    expect((await h.api('POST', '/api/v1/setup/begin', { token: third }, anon)).status).toBe(401);
  });

  it('the authenticator proven is the one the account gets (a second begin replaces the key)', async () => {
    h = await harness({ noOwner: true });
    const token = tokenOf(createSetupLink(h.sq).url);
    const a = (await h.api('POST', '/api/v1/setup/begin', { token }, anon)).body.totp_secret as string;
    const b = (await h.api('POST', '/api/v1/setup/begin', { token }, anon)).body.totp_secret as string;
    expect(a).not.toBe(b);
    const stale = await h.api('POST', '/api/v1/setup/finish', { token, username: 'ada', password: 'a long enough password', code: codeFor(a, h.clock.now()) }, anon);
    expect(stale.status).toBe(401);
    const ok = await h.api('POST', '/api/v1/setup/finish', { token, username: 'ada', password: 'a long enough password', code: codeFor(b, h.clock.now()) }, anon);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('only from the Square’s own page', async () => {
    h = await harness({ noOwner: true });
    const token = tokenOf(createSetupLink(h.sq).url);
    expect((await h.api('POST', '/api/v1/setup/begin', { token }, { ...anon, origin: 'https://evil.example' })).status).toBe(403);
  });
});

describe('B10: getting started', () => {
  it('reads each step from the Square and can be hidden', async () => {
    h = await harness();
    let g = (await h.api('GET', '/api/v1/getting-started')).body as { show: boolean; steps: { id: string; done: boolean }[] };
    expect(g.show).toBe(true);
    expect(g.steps.find((s) => s.id === 'agent')!.done).toBe(false);
    await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    g = (await h.api('GET', '/api/v1/getting-started')).body as typeof g;
    expect(g.steps.find((s) => s.id === 'agent')!.done).toBe(true);
    g = (await h.api('POST', '/api/v1/getting-started/dismiss')).body as typeof g;
    expect(g.show).toBe(false);
  });
});

describe('B10: metrics', () => {
  it('counts and times for the owner only', async () => {
    h = await harness();
    await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const m = await h.api('GET', '/api/v1/system');
    expect(m.status).toBe(200);
    expect(m.body.handle).toBe('test');
    expect((m.body.http_last_hour as { requests: number }).requests).toBeGreaterThan(0);
    expect((m.body.worker as { state: string }).state).toBe('never_started');
    expect((await h.api('GET', '/api/v1/system', undefined, anon)).status).toBe(401);
  });

  it('a worker loop not seen for a while is reported stopped, and a failing one as erroring', async () => {
    h = await harness();
    const seen = new Map<string, number>();
    recordLoop(h.sq.db, 'maintain', h.clock.now(), seen);
    recordLoop(h.sq.db, 'network', h.clock.now(), seen);
    expect(workerLoops(h.sq).state).toBe('running');
    h.clock.advance(20_000);
    recordTask(h.sq.db, 'push', h.clock.now(), 'refused');
    expect(workerLoops(h.sq).state).toBe('erroring');
    h.clock.advance(20_000);
    recordLoop(h.sq.db, 'network', h.clock.now(), seen);
    expect(workerLoops(h.sq).state).toBe('erroring');
    recordTask(h.sq.db, 'push', h.clock.now(), null);
    expect(workerLoops(h.sq).state).toBe('running');
    recordLoop(h.sq.db, 'maintain', h.clock.now(), seen);
    h.clock.advance(LOOP_STALE_MS + 1);
    expect(workerLoops(h.sq).state).toBe('stopped');
    expect(((await h.api('GET', '/api/v1/today')).body.worker as { state: string }).state).toBe('stopped');
  });

  it('HTTP figures cover the last hour only', () => {
    let now = 0;
    const s = new HttpStats(() => now);
    for (let i = 0; i < 100; i++) s.record(i === 0 ? 500 : 200, i);
    expect(s.lastHour()).toMatchObject({ requests: 100, server_errors: 1, p95_ms: 95 });
    now += 61 * 60_000;
    s.record(200, 5);
    expect(s.lastHour()).toMatchObject({ requests: 1, server_errors: 0, p50_ms: 5 });
  });
});
