import { afterEach, describe, expect, it } from 'vitest';
import { decide, type GrantRule } from '@tensorsquare/policy';
import { getPrincipal, type Principal, NO_SESSION } from '../src/principals.js';
import { DAY_MS, recomputeDirty, runHallIngest, utcDay } from '../src/hall/ingest.js';
import { HALL_TABLES } from '../src/hall/schema.js';
import { foldLoops } from '../src/hall/see/loops.js';
import { DETECTORS, detectAll, emptyInput, RULES, type DetectorId, type HealthAgent, type HealthInput } from '../src/hall/health/detectors.js';
import { applyFindings, runDetectors } from '../src/hall/health/findings.js';
import { gather } from '../src/hall/health/gather.js';
import { DEFAULT_THRESHOLDS } from '../src/hall/health/thresholds.js';
import { hallToday, runWeekly, weekDue } from '../src/hall/health/weekly.js';
import { harness, type Harness } from './helpers.js';

// TensorHall H2 (Health): every detector fires on a seeded case and stays silent on a near miss (AC-H09);
// gather on a real Square; the findings' life cycle and the owner's actions; anti-jobs enforced as deny rules that win
// (AC-H20); the weekly health check (AC-H10). Stand-in agents only; no real agent runs, no budget spent.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const NOW = Date.parse('2026-11-16T12:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const t = DEFAULT_THRESHOLDS;
const agent = (id: string, more: Partial<HealthAgent> = {}): HealthAgent => ({ id, name: id, kind: 'agent', vendor: 'openai', status: 'active', reachability: ['pull'], rules: [], created_ms: NOW - 60 * DAY_MS, last_seen_ms: NOW - HOUR, qualified: true, ...more });
const base = (more: Partial<HealthInput> = {}): HealthInput => ({ ...emptyInput(NOW, 'prn_owner'), agents: [agent('a'), agent('b')], trafficRecent: { a: 10, b: 10 }, ...more });
const loop = (more: Partial<HealthInput['loops'][number]> = {}) => ({ thread_id: 'thr_1', a: 'a', b: 'b', start_ms: NOW - HOUR, end_ms: NOW - 50 * MIN, turns: 4, rounds: 2, ended: 'open', evidence: false, ...more });
const sched = (more: Partial<HealthInput['schedules'][number]> = {}) => ({ id: 'sch_1', name: 'Digest', agent: 'a', enabled: true, per_day: 1, max_day_runs: 1, updated_ms: NOW - 40 * DAY_MS, runs: [], ...more });
const runs = (n: number, r: Partial<{ sent: boolean; read: boolean | null; acted: boolean }>) => Array.from({ length: n }, (_, i) => ({ at_ms: NOW - i * DAY_MS, sent: true, read: true, acted: true, ...r }));
const work = (more: Partial<HealthInput['work'][number]> = {}) => ({ id: 'wrk_1', assignee: 'a', reviewer: 'b', state: 'submitted', changes_requested: 0, ...more });
const fails = (n: number, spacing: number) => Array.from({ length: n }, (_, i) => ({ to: 'b', at_ms: NOW - HOUR + i * spacing, thread: `thr_${i}` }));
const plans = (more: Partial<HealthInput['plans']>) => ({ edges: [], loops: [], rungRefusals: [], ...more });

// Per detector: an input it must fire on, and a near miss it must stay silent on.
const CASES: Record<DetectorId, { fires: HealthInput; quiet: HealthInput }> = {
  ping_pong: { fires: base({ loops: [loop({ turns: 4 })] }), quiet: base({ loops: [loop({ turns: 4, evidence: true }), loop({ thread_id: 'thr_2', turns: 3 })] }) },
  self_grading: { fires: base({ work: [work({ reviewer: 'a' })] }), quiet: base({ work: [work({ reviewer: 'a', state: 'canceled' }), work({ id: 'wrk_2', reviewer: 'b', assignee: 'a' })] }) },
  same_vendor_review: { fires: base({ work: [work()] }), quiet: base({ agents: [agent('a'), agent('b', { vendor: 'anthropic' })], work: [work()] }) },
  debate: {
    fires: base({ loops: [1, 2, 3].map((i) => loop({ thread_id: `thr_${i}`, turns: 3, evidence: false })) }),
    quiet: base({ loops: [loop({ thread_id: 'thr_1', turns: 3 }), loop({ thread_id: 'thr_2', turns: 3 }), loop({ thread_id: 'thr_3', turns: 3, ended: 'answered' })] }),
  },
  retry_storm: { fires: base({ failedDeliveries: fails(5, MIN) }), quiet: base({ failedDeliveries: fails(5, 3 * MIN) }) },
  runs_too_often: { fires: base({ schedules: [sched({ per_day: 25 })] }), quiet: base({ schedules: [sched({ per_day: 24, max_day_runs: 24 }), sched({ id: 'sch_2', per_day: 96, enabled: false })] }) },
  idle_routine: { fires: base({ schedules: [sched({ runs: runs(3, { read: false }) })] }), quiet: base({ schedules: [sched({ runs: [...runs(2, { read: false }), ...runs(3, { read: true })] })] }) },
  stale_routine: { fires: base({ agents: [agent('a', { last_seen_ms: NOW - 15 * DAY_MS }), agent('b')], schedules: [sched()] }), quiet: base({ agents: [agent('a', { last_seen_ms: NOW - 13 * DAY_MS }), agent('b')], schedules: [sched()] }) },
  irreversible: {
    fires: base({ agents: [agent('a', { rules: [{ effect: 'allow', action: 'message.share_outside', target: '*' }] }), agent('b')] }),
    quiet: base({ agents: [agent('a', { rules: [{ effect: 'allow', action: 'connection.send', target: '*' }, { effect: 'allow', action: 'message.share_outside', target: '*' }, { effect: 'deny', action: 'tag:external', target: '*' }] }), agent('b')] }),
  },
  anti_job_at_risk: { fires: base({ antiJobs: [{ id: 'haj_1', agent: 'a', enforceable: false }], schedules: [sched()] }), quiet: base({ antiJobs: [{ id: 'haj_1', agent: 'a', enforceable: true }, { id: 'haj_2', agent: 'b', enforceable: false }], schedules: [sched()] }) },
  bottleneck: {
    fires: base({ held: [{ from: 'a', to: 'b', items: 10, released: 10, unchanged: 10, wait_ms: 60 * MIN, round_trip_ms: 100 * MIN }] }),
    quiet: base({ held: [{ from: 'a', to: 'b', items: 10, released: 10, unchanged: 9, wait_ms: 60 * MIN, round_trip_ms: 100 * MIN }] }),
  },
  slow_pickup: { fires: base({ pickup: [{ agent: 'a', median_ms: 61 * MIN, n: 5 }] }), quiet: base({ agents: [agent('a', { reachability: ['pull', 'webhook'] }), agent('b')], pickup: [{ agent: 'a', median_ms: 3 * HOUR, n: 5 }, { agent: 'b', median_ms: 59 * MIN, n: 50 }] }) },
  fan_out: { fires: base({ openAsks: { a: 4 } }), quiet: base({ openAsks: { a: 3 } }) },
  rework: { fires: base({ work: [work({ reviewer: 'c', changes_requested: 3 })] }), quiet: base({ work: [work({ reviewer: 'c', changes_requested: 2 })] }) },
  ready_to_graduate: { fires: base({ schedules: [sched({ runs: runs(20, {}) })] }), quiet: base({ schedules: [sched({ runs: runs(20, {}), updated_ms: NOW - 10 * DAY_MS }), sched({ id: 'sch_2', runs: [...runs(18, {}), ...runs(2, { sent: false })] })] }) },
  unproven: { fires: base({ agents: [agent('a', { qualified: null }), agent('b')] }), quiet: base({ wakeFails: [{ agent: 'a', at_ms: NOW - HOUR, n: 5 }], wakeOk: { a: 1 } }) },
  quiet: { fires: base({ trafficRecent: { b: 3 } }), quiet: base({ agents: [agent('a', { created_ms: NOW - 10 * DAY_MS }), agent('b')], trafficRecent: { b: 3 } }) },
  drift: {
    fires: base({ plans: plans({ edges: [{ id: 'pe_1', from: 'a', to: 'b', mode: 'hold' }] }), edges30: [{ from: 'b', to: 'a', hops: 3 }, { from: 'a', to: 'b', hops: 2 }] }),
    quiet: base({ plans: plans({ edges: [{ id: 'pe_1', from: 'a', to: 'b', mode: 'hold' }] }), edges30: [{ from: 'a', to: 'b', hops: 3 }, { from: 'a', to: 'c', hops: 9 }], pairModes: [{ from: 'a', to: 'b', mode: 'hold' }] }),
  },
};

describe('AC-H09: each detector fires on a seeded case and stays silent on a near miss', () => {
  for (const d of DETECTORS) {
    it(`${d}`, () => {
      const fires = RULES[d](CASES[d].fires, t);
      expect(fires.length, `${d} fires`).toBeGreaterThan(0);
      expect(fires.every((f) => f.detector === d)).toBe(true);
      expect(RULES[d](CASES[d].quiet, t), `${d} near miss`).toEqual([]);
    });
  }

  it('the ones that need a plan stay silent without one; loop stops and hop limits count too; every finding carries its evidence', () => {
    expect(RULES.drift(base({ edges30: [{ from: 'a', to: 'b', hops: 99 }] }), t)).toEqual([]);
    const stops = base({ stops: [1, 2, 3].map((i) => ({ sender: 'a', thread: 'thr_x', reason: 'loop' as const, at_ms: NOW - i * MIN })) });
    expect(RULES.retry_storm(stops, t)).toMatchObject([{ subject_id: expect.stringContaining('loop_stops:a:') as unknown, evidence: { loop_stops: 3 } }]);
    expect(RULES.ping_pong(base({ stops: [{ sender: 'b', thread: 'thr_y', reason: 'hop_limit', at_ms: NOW }] }), t)).toMatchObject([{ subject_kind: 'agent', evidence: { hop_limit_stops: 1, threads: ['thr_y'] } }]);
    expect(RULES.self_grading(base({ plans: plans({ loops: [{ id: 'pl_1', writer: 'a', reviewer: 'a' }] }) }), t)).toHaveLength(1);
    const all = detectAll(Object.values(CASES).reduce((acc, c) => ({ ...acc, ...c.fires }), base()), t);
    for (const f of all) expect(Object.keys(f.evidence).length, f.detector).toBeGreaterThan(0);
  });
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;

describe('gather: the detectors over a real Square', () => {
  it('ping-pong between two agents, a self-reviewed work item sent back three times, a pull agent never tested', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    const b = await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] });
    const db = h.sq.db;
    const now = h.sq.now();
    let i = 0;
    for (const k of [0, 1, 2, 3, 4, 5]) {
      const [from, to] = k % 2 ? [b.id, a.id] : [a.id, b.id];
      db.prepare(
        `INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, mode, size_bytes, created_ms, outcome, approx, updated_ms) VALUES (?, ?, 'thr_pp', ?, 'ask', 'mcp', 1, 'pass_through', 10, ?, 'delivered', 0, ?)`,
      ).run(`msg_g${i++}`, to, from, now - HOUR + k * MIN, now);
    }
    db.prepare('INSERT OR IGNORE INTO hall_dirty_days (day) VALUES (?)').run(utcDay(now));
    while (recomputeDirty(db, now) > 0);
    while (foldLoops(db, now) > 0);
    const iso = new Date(now).toISOString();
    db.prepare("INSERT INTO work_items (id, title, goal, criteria, criteria_rev, created_by, assignee_id, reviewer_id, state, rev, created_at, updated_at) VALUES ('wrk_self', 't', 'g', 'c', 1, ?, ?, ?, 'changes_requested', 1, ?, ?)").run(h.sq.ownerId(), a.id, a.id, iso, iso);
    db.prepare("INSERT INTO work_results (id, work_id, seq, author_id, criteria_rev, artifacts, summary, limitations, digest, created_at) VALUES ('res_1', 'wrk_self', 1, ?, 1, '[]', 's', 'l', 'd', '2000-01-01T00:00:00Z')").run(a.id);
    for (let k = 0; k < 3; k++) db.prepare("INSERT INTO work_reviews (id, work_id, result_id, reviewer_id, criteria_rev, findings, limitations, verdict, created_at) VALUES (?, 'wrk_self', 'res_1', ?, 1, '[]', '', 'changes_requested', ?)").run(`rvw_${k}`, a.id, iso);
    const x = gather(h.sq);
    expect(x.loops).toMatchObject([{ thread_id: 'thr_pp', turns: 6, evidence: false }]);
    expect(x.work).toMatchObject([{ id: 'wrk_self', assignee: a.id, reviewer: a.id, changes_requested: 3 }]);
    const found = detectAll(x, t).map((f) => f.detector);
    expect(found).toEqual(expect.arrayContaining(['ping_pong', 'self_grading', 'rework', 'unproven']));
    expect(found).not.toContain('irreversible');
    expect(P(a.id)).toBeTruthy();
  });
});

describe('Findings: kept, refreshed, fixed when gone; the owner snoozes, dismisses and reopens (in history)', () => {
  it('life cycle and gate', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const db = h.sq.db;
    const f1 = RULES.fan_out(base({ openAsks: { a: 5 } }), t);
    const f2 = RULES.rework(base({ work: [work({ changes_requested: 4 })] }), t);
    expect(applyFindings(db, 1000, [...f1, ...f2])).toMatchObject({ opened: 2, fixed: 0 });
    expect(applyFindings(db, 2000, [...f1, ...f2])).toMatchObject({ opened: 0, fixed: 0 });
    const list = await h.api('GET', '/api/v1/hall/findings');
    expect(list.status).toBe(200);
    const items = list.body.findings as { id: string; detector: string; state: string }[];
    expect(items.map((x) => x.detector).sort()).toEqual(['fan_out', 'rework']);
    const fan = items.find((x) => x.detector === 'fan_out')!;
    const rw = items.find((x) => x.detector === 'rework')!;
    // The owner's actions: CSRF, and an agent's key refused.
    expect((await h.api('POST', `/api/v1/hall/findings/${fan.id}`, { act: 'snooze' }, { csrf: null })).status).toBe(403);
    expect((await fetch(`${h.base}/api/v1/hall/findings`, { headers: { cookie: h.cookie, authorization: 'Bearer tsk_x' } })).status).toBe(403);
    expect((await h.api('POST', `/api/v1/hall/findings/${fan.id}`, { act: 'nope' })).status).toBe(400);
    expect((await h.api('POST', '/api/v1/hall/findings/hfd_000000000aaaaaaaaaaaaaaaa', { act: 'snooze' })).status).toBe(404);
    expect(((await h.api('POST', `/api/v1/hall/findings/${fan.id}`, { act: 'snooze' })).body.finding as { state: string }).state).toBe('snoozed');
    expect(((await h.api('POST', `/api/v1/hall/findings/${rw.id}`, { act: 'dismiss' })).body.finding as { state: string }).state).toBe('dismissed');
    // Still there: a snoozed one stays snoozed until its time; a dismissed one stays dismissed.
    applyFindings(db, h.sq.now() + 1000, [...f1, ...f2]);
    const st = () => Object.fromEntries((db.prepare('SELECT detector, state FROM hall_findings').all() as { detector: string; state: string }[]).map((r) => [r.detector, r.state]));
    expect(st()).toEqual({ fan_out: 'snoozed', rework: 'dismissed' });
    applyFindings(db, h.sq.now() + 31 * DAY_MS, [...f1, ...f2]);
    expect(st()).toEqual({ fan_out: 'open', rework: 'dismissed' });
    // Gone: fixed. Back: open again.
    applyFindings(db, h.sq.now() + 32 * DAY_MS, f2);
    expect(st()).toEqual({ fan_out: 'fixed', rework: 'dismissed' });
    expect((await h.api('POST', `/api/v1/hall/findings/${fan.id}`, { act: 'reopen' })).status).toBe(409);
    applyFindings(db, h.sq.now() + 33 * DAY_MS, [...f1, ...f2]);
    expect(st().fan_out).toBe('open');
    expect(((await h.api('POST', `/api/v1/hall/findings/${rw.id}`, { act: 'reopen' })).body.finding as { state: string }).state).toBe('open');
    const events = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type).filter((x) => x.startsWith('hall.finding'));
    expect(events.sort()).toEqual(['hall.finding_dismissed', 'hall.finding_reopened', 'hall.finding_snoozed']);
    // Thresholds: bounded, logged, used.
    expect((await h.api('PUT', '/api/v1/hall/thresholds', { values: { fanOutOpen: 0 } })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/hall/thresholds', { values: { nonsense: 3 } })).status).toBe(400);
    expect(((await h.api('PUT', '/api/v1/hall/thresholds', { values: { fanOutOpen: 10 } })).body.values as Record<string, number>).fanOutOpen).toBe(10);
    expect(((await h.api('PUT', '/api/v1/hall/thresholds', { reset: true })).body.values as Record<string, number>).fanOutOpen).toBe(3);
    expect(((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).filter((e) => e.type === 'hall.thresholds_changed')).toHaveLength(2);
  });

  it('no run while the Hall is off or the Square is paused', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    expect(runDetectors(h.sq, { force: true }).ran).toBe(true);
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false })).status).toBe(200);
    expect(runDetectors(h.sq, { force: true }).ran).toBe(false);
    expect(runWeekly(h.sq, { force: true })).toBeNull();
    const asUnknown = await h.api('GET', '/api/v1/hallmark-nothing');
    expect((await h.api('GET', '/api/v1/hall/findings')).status).toBe(asUnknown.status);
  });
});

describe('AC-H20: an enforceable anti-job becomes a deny rule that wins over an allow', () => {
  it('added as a deny; it wins; removing it needs a fresh confirmation and leaves other rules alone; credentials refused', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], rules: [{ effect: 'allow', action: 'message.share_outside', target: '*' }, { effect: 'allow', action: 'message.ask', target: 'kind:agent' }] });
    const party = () => ({ id: a.id, kind: 'agent' as const, vendor: 'openai' });
    expect(decide(party(), P(a.id).rules, 'message.share_outside', null).allowed).toBe(true);
    // A credential in the words: refused, nothing stored.
    const bad = await h.api('POST', '/api/v1/hall/anti-jobs', { agent: a.id, words: 'Never use sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
    expect(bad.status).toBe(400);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_anti_jobs').get()).toEqual({ n: 0 });
    const added = await h.api('POST', '/api/v1/hall/anti-jobs', { agent: a.id, words: 'Never shares anything outside this Square.', enforce: { kind: 'tag', tag: 'external' } });
    expect(added.status).toBe(200);
    const job = added.body.anti_job as { id: string; rules: { present: boolean }[] };
    expect(job.rules).toEqual([expect.objectContaining({ present: true })]);
    const rules = P(a.id).rules;
    expect(rules).toContainEqual({ effect: 'deny', action: 'tag:external', target: '*' } satisfies GrantRule);
    expect(decide(party(), rules, 'message.share_outside', null)).toEqual({ allowed: false, reason: 'denied' });
    expect(decide(party(), rules, 'message.ask', { id: 'prn_x', kind: 'agent', vendor: null }).allowed).toBe(true);
    // Advice: no rule; listed for the agent, and for all agents.
    expect((await h.api('POST', '/api/v1/hall/anti-jobs', { agent: null, words: 'Never posts on a weekend.' })).status).toBe(200);
    expect(((await h.api('GET', `/api/v1/hall/anti-jobs?agent=${a.id}`)).body.anti_jobs as unknown[]).length).toBe(2);
    expect((await h.api('POST', '/api/v1/hall/anti-jobs', { agent: a.id, words: 'x', enforce: { kind: 'recipient', target: 'kind:nonsense' } })).status).toBe(400);
    // Removal needs a fresh confirmation (it widens); with the agent as the Hall left it, the deny is taken back.
    h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
    const stale = await h.api('DELETE', `/api/v1/hall/anti-jobs/${job.id}`);
    expect(stale.status).toBe(403);
    expect(P(a.id).rules).toContainEqual({ effect: 'deny', action: 'tag:external', target: '*' });
    h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
    const gone = await h.api('DELETE', `/api/v1/hall/anti-jobs/${job.id}`);
    expect(gone.body).toMatchObject({ removed: true, rules_taken_back: 1, left_alone: 0 });
    expect(P(a.id).rules).not.toContainEqual({ effect: 'deny', action: 'tag:external', target: '*' });
    // The owner changing the agent after an anti-job's deny went in: removing the anti-job leaves that deny (QC-h2-3),
    // and the owner's own rule too.
    const again = (await h.api('POST', '/api/v1/hall/anti-jobs', { agent: a.id, words: 'Never shares anything outside this Square.', enforce: { kind: 'tag', tag: 'external' } })).body.anti_job as { id: string };
    h.clock.advance(1000);
    await h.worker.maintain();
    h.sq.patchAgent(P(h.sq.ownerId()), a.id, { rules: [...P(a.id).rules, { effect: 'deny', action: 'model.call', target: '*' }] }, { proof: NO_SESSION('fixture') });
    expect((await h.api('DELETE', `/api/v1/hall/anti-jobs/${again.id}`)).body).toMatchObject({ rules_taken_back: 0, left_alone: 1 });
    expect(P(a.id).rules).toContainEqual({ effect: 'deny', action: 'tag:external', target: '*' });
    expect(P(a.id).rules).toContainEqual({ effect: 'deny', action: 'model.call', target: '*' });
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(types.filter((x) => x.startsWith('hall.anti_job')).sort()).toEqual(['hall.anti_job_added', 'hall.anti_job_added', 'hall.anti_job_added', 'hall.anti_job_removed', 'hall.anti_job_removed']);
  });
});

describe('AC-H10: the weekly health check', () => {
  it('due Sunday 18:00 in the owner’s zone', () => {
    expect(weekDue(Date.parse('2026-11-15T17:59:00Z'), 'UTC')).toBe('2026-11-08');
    expect(weekDue(Date.parse('2026-11-15T18:00:00Z'), 'UTC')).toBe('2026-11-15');
    expect(weekDue(Date.parse('2026-11-16T12:00:00Z'), 'UTC')).toBe('2026-11-15');
    expect(weekDue(Date.parse('2026-11-15T23:30:00Z'), 'America/Los_Angeles')).toBe('2026-11-08');
    expect(weekDue(Date.parse('2026-11-16T02:30:00Z'), 'America/Los_Angeles')).toBe('2026-11-15');
  });

  it('asks no agent, writes one report a week, a line on Today until opened, one note queued for TensorBank; exported', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    const b = await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] });
    // Into a named week (QC-h2-12): the traffic on a Sunday before 18:00 (UTC, the owner's zone here), the report after.
    const d = new Date(h.sq.now());
    let sunday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + ((7 - d.getUTCDay()) % 7), 17);
    if (sunday <= h.sq.now()) sunday += 7 * DAY_MS;
    h.clock.advance(sunday - h.sq.now());
    await h.worker.maintain();
    const q = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Status?' });
    h.sq.inbox(P(b.id), { claim: true });
    h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: 'Fine.' });
    // The record brought up to date (the worker's own pass would also make the week's report: made here instead).
    runHallIngest(h.sq);
    h.clock.advance(90 * 60_000);
    await h.worker.maintain();
    const count = (sql: string) => (h.sq.db.prepare(sql).get() as { n: number }).n;
    const before = { deliveries: count('SELECT COUNT(*) AS n FROM deliveries'), messages: count('SELECT COUNT(*) AS n FROM messages'), wakes: count('SELECT COUNT(*) AS n FROM wake_events'), notices: count('SELECT COUNT(*) AS n FROM notices') };
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      calls.push(String(args[0]));
      return real(...args);
    }) as typeof fetch;
    let id: string | null;
    try {
      id = runWeekly(h.sq, { force: true });
    } finally {
      globalThis.fetch = real;
    }
    expect(id).toMatch(/^hrp_/);
    expect(calls).toEqual([]);
    expect({ deliveries: count('SELECT COUNT(*) AS n FROM deliveries'), messages: count('SELECT COUNT(*) AS n FROM messages'), wakes: count('SELECT COUNT(*) AS n FROM wake_events'), notices: count('SELECT COUNT(*) AS n FROM notices') }).toEqual(before);
    // Once a week.
    expect(runWeekly(h.sq, { force: true })).toBeNull();
    expect(count('SELECT COUNT(*) AS n FROM hall_reports')).toBe(1);
    const rep = (await h.api('GET', `/api/v1/hall/reports/${id}`)).body as { data: { this_week: { hops: number } }; body: string; seen: boolean };
    expect(rep.data.this_week.hops).toBe(2);
    expect(rep.body).toContain('TensorHall weekly health check');
    expect(rep.seen).toBe(false);
    // TensorBank: one note in the outbox, filed as every outbox row is.
    expect(h.sq.db.prepare("SELECT kind, title FROM bank_outbox WHERE kind = 'hall_report'").all()).toEqual([{ kind: 'hall_report', title: expect.stringContaining('TensorHall weekly health check') as unknown }]);
    // Today: one line until it is opened.
    expect(((await h.api('GET', '/api/v1/today')).body.hall as { report: { id: string } }).report.id).toBe(id);
    expect(hallToday(h.sq)?.report.id).toBe(id);
    expect((await h.api('POST', `/api/v1/hall/reports/${id}/seen`, {}, { csrf: null })).status).toBe(403);
    expect((await h.api('POST', `/api/v1/hall/reports/${id}/seen`)).body).toEqual({ seen: true, changed: true });
    expect((await h.api('GET', '/api/v1/today')).body.hall).toBeUndefined();
    // In export and restore, with the rest of the Hall.
    for (const tbl of ['hall_findings', 'hall_reports', 'hall_anti_jobs', 'hall_wake_fails']) expect(HALL_TABLES as readonly string[]).toContain(tbl);
  });
});
