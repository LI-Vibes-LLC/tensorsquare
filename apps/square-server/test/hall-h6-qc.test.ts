import { afterEach, describe, expect, it } from 'vitest';
import type { GrantRule } from '@tensorsquare/policy';
import { getPrincipal, type Principal, NO_SESSION } from '../src/principals.js';
import { DAY_MS } from '../src/hall/ingest.js';
import { applyFindings } from '../src/hall/health/findings.js';
import { LEGACY_NEEDS } from '../src/hall/improve/schema.js';
import { readMetric, verdict, type Reading } from '../src/hall/improve/measure.js';
import { makeSuggestions, proposeSuggestion, watchApplied } from '../src/hall/improve/suggestions.js';
import { harness, type Harness } from './helpers.js';

// TensorHall QC round h6: a test per server finding, each failing if its finding comes back. QC-h6-4, -5
// and -6 (unbounded scans and writes) are proved by the bound matrix's test, hall-bounds.test.ts; QC-h6-19 (evidence on
// the card) is the web app's, checked in the e2e pages.

let h: Harness;
afterEach(async () => h?.close());

const MIN = 60_000;
const HOUR = 3_600_000;
const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const has = (id: string, r: GrantRule) => P(id).rules.some((x) => x.effect === r.effect && x.action === r.action && x.target === r.target);
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const act = (id: string, a: string) => h.api('POST', `/api/v1/hall/suggestions/${id}`, { act: a });
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};
const SHARE: GrantRule = { effect: 'deny', action: 'message.share_outside', target: '*' };

async function setup() {
  found = [];
  h = await harness({ env: { TS_HALL: 'on' } });
  const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
  const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
  const c = (await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] })).id;
  const sched = (await h.api('POST', '/api/v1/schedules', { agent_id: a, name: 'Morning digest', prompt: 'Summarise the night.', rule: { type: 'daily', at: '07:30' } })).body as { id?: string; schedule?: { id: string } };
  return { a, b, c, schedule: sched.schedule?.id ?? sched.id! };
}
let found: Parameters<typeof applyFindings>[2] = [];
const KIND = { ping_pong: ['pair', 'autonomy'], bottleneck: ['edge', 'autonomy'], irreversible: ['agent', 'deny_rule'], retry_storm: ['agent', 'wake_route'], slow_pickup: ['agent', 'wake_route'] } as const;
function card(detector: keyof typeof KIND, subject: string, evidence: Record<string, unknown>) {
  found = [...found.filter((f) => !(f.detector === detector && f.subject_id === subject)), { detector, severity: 'act', subject_kind: KIND[detector][0], subject_id: subject, evidence }];
  applyFindings(h.sq.db, h.sq.now(), found);
  makeSuggestions(h.sq);
  return h.sq.db.prepare("SELECT id, card FROM hall_suggestions WHERE subject_id = ? AND kind = ? AND state = 'new' ORDER BY created_ms DESC").get(subject, KIND[detector][1]) as { id: string; card: string };
}
const events = async () => ((await h.api('GET', '/api/v1/activity')).body.events as { type: string; payload?: Record<string, unknown> }[]).map((e) => e.type);
const failHistory = () => {
  const j = h.sq.journal as unknown as { append: (e: unknown) => unknown };
  const orig = j.append.bind(j);
  j.append = () => {
    throw new Error('history unavailable');
  };
  return () => {
    j.append = orig;
  };
};

describe('QC-h6-1: restrictive Apply and Undo take effect even when history can’t be written', () => {
  it('a hold, a deny and an Undo that narrows: applied first, logged after', async () => {
    const { a, b, c } = await setup();
    const pp = card('ping_pong', `${a}~${b}`, { a, b, turns: 6 });
    const ir = card('irreversible', a, { agent: a, actions: ['message.share_outside'] });
    const bt = card('bottleneck', `${a}>${c}`, { from: a, to: c, items: 12, wait_share: 70, unchanged: 12 });
    fresh();
    expect((await act(bt.id, 'apply')).status).toBe(200); // widening: history works
    const restore = failHistory();
    try {
      expect((await act(pp.id, 'apply')).status).toBe(200);
      expect(h.sq.relationshipMode(a, b)).toBe('hold');
      expect((await act(ir.id, 'apply')).status).toBe(200);
      expect(has(a, SHARE)).toBe(true);
      // Undo of "let them through with secrets removed": back to held, a narrowing.
      expect((await act(bt.id, 'undo')).status).toBe(200);
      expect(h.sq.relationshipMode(a, c)).toBeNull();
    } finally {
      restore();
    }
    // The gaps are counted for Activity, as for every restrictive control.
    expect(Number(h.sq.db.prepare("SELECT v FROM settings WHERE k = 'unlogged_controls'").pluck().get())).toBeGreaterThan(0);
  });
});

describe('QC-h6-2, -3: denies know who needs them', () => {
  it('Undo of a suggestion keeps a deny a newer anti-job needs; removing the anti-job then takes it back', async () => {
    const { a } = await setup();
    const ir = card('irreversible', a, { agent: a, actions: ['message.share_outside'] });
    expect((await act(ir.id, 'apply')).status).toBe(200);
    const aj = (await h.api('POST', '/api/v1/hall/anti-jobs', { agent: a, words: 'Never shares anything outside.', enforce: { kind: 'action', action: 'message.share_outside' } })).body.anti_job as { id: string };
    fresh();
    const undone = await act(ir.id, 'undo');
    expect(undone.status).toBe(200);
    expect(undone.body.suggestion).toMatchObject({ still_needed: 1 });
    expect(has(a, SHARE)).toBe(true);
    fresh();
    expect((await h.api('DELETE', `/api/v1/hall/anti-jobs/${aj.id}`)).body).toMatchObject({ rules_taken_back: 1 });
    expect(has(a, SHARE)).toBe(false);
  });

  it('an unrelated anti-job never makes a stale deny look as the Hall left it; the owner’s re-made deny survives', async () => {
    const { a } = await setup();
    const add = async (words: string, enforce: unknown) => (await h.api('POST', '/api/v1/hall/anti-jobs', { agent: a, words, enforce })).body.anti_job as { id: string };
    const ja = await add('Never shares outside.', { kind: 'action', action: 'message.share_outside' });
    // The owner takes the deny away and puts it back themselves: the Hall no longer manages it as it left it.
    await later(1000);
    h.sq.patchAgent(owner(), a, { rules: P(a).rules.filter((r) => r.action !== SHARE.action) }, { proof: NO_SESSION('fixture') });
    await later(1000);
    h.sq.patchAgent(owner(), a, { rules: [...P(a).rules, SHARE] }, { proof: NO_SESSION('fixture') });
    // An unrelated anti-job changes the agent again through the Hall.
    await add('Never uses TensorBank.', { kind: 'tag', tag: 'bank' });
    fresh();
    expect((await h.api('DELETE', `/api/v1/hall/anti-jobs/${ja.id}`)).body).toMatchObject({ rules_taken_back: 0, left_alone: 1 });
    expect(has(a, SHARE)).toBe(true);
  });
});

describe('QC-h6-7: an analyst’s evidence is screened whole, names included', () => {
  it('a credential-shaped name, or a name that says credential, is refused and nothing is stored', async () => {
    const { a } = await setup();
    const base = { kind: 'note' as const, subject_id: a, saw: 'It answers slowly.', suggest: 'Look at its setup.' };
    expect(() => proposeSuggestion(h.sq, { ...base, evidence: { [`ghp_${'A1b2C3d4'.repeat(5)}`.slice(0, 40).toLowerCase()]: 1 } })).toThrow();
    expect(() => proposeSuggestion(h.sq, { ...base, evidence: { api_key: 'abc' } })).toThrow(/credential/);
    expect(() => proposeSuggestion(h.sq, { ...base, evidence: { note: 'Bearer sk-ant-api03-' + 'A'.repeat(60) } })).toThrow(/credential/);
    expect(() => proposeSuggestion(h.sq, { ...base, evidence: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, i])) })).toThrow();
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_suggestions').get()).toEqual({ n: 0 });
    expect(proposeSuggestion(h.sq, { ...base, evidence: { median_minutes: 74 } })).toMatch(/^hsg_/);
  });
});

describe('QC-h6-8: a card that can’t be applied whole changes nothing and leaves nothing in history', () => {
  it('two denies for an agent with 199 rules: refused before anything is written', async () => {
    const { a } = await setup();
    h.sq.patchAgent(owner(), a, { rules: Array.from({ length: 199 }, (_, i) => ({ effect: 'allow' as const, action: 'roster.read' as const, target: `vendor:v${i}` as const })) }, { proof: NO_SESSION('fixture') });
    const ir = card('irreversible', a, { agent: a, actions: ['message.share_outside', 'connection.write'] });
    expect((JSON.parse(ir.card) as { changes: unknown[] }).changes).toHaveLength(2);
    const before = await events();
    const r = await act(ir.id, 'apply');
    expect(r.status).toBe(400);
    expect(P(a).rules).toHaveLength(199);
    const after = await events();
    expect(after.length).toBe(before.length);
  });
});

describe('QC-h6-9: anti-jobs made on H2 keep their denies tracked after an upgrade or a restore', () => {
  it('rules_added becomes needs: shown, and removal leaves the deny and says so', async () => {
    const { a } = await setup();
    h.sq.patchAgent(owner(), a, { rules: [...P(a).rules, SHARE] }, { proof: NO_SESSION('fixture') });
    h.sq.db.prepare("INSERT INTO hall_anti_jobs (id, agent_id, words, enforce, rules_added, created_ms) VALUES ('haj_000000000aaaaaaaaaaaaaaaa', ?, 'Never shares outside.', ?, ?, ?)").run(a, JSON.stringify({ kind: 'action', action: SHARE.action }), JSON.stringify([{ agent_id: a, rule: SHARE }]), h.sq.now());
    h.sq.db.exec(LEGACY_NEEDS);
    const list = (await h.api('GET', `/api/v1/hall/anti-jobs?agent=${a}`)).body.anti_jobs as { id: string; rules: { rule: GrantRule; present: boolean }[] }[];
    expect(list.find((j) => j.id === 'haj_000000000aaaaaaaaaaaaaaaa')!.rules).toEqual([expect.objectContaining({ rule: SHARE, present: true })]);
    expect((await h.api('DELETE', '/api/v1/hall/anti-jobs/haj_000000000aaaaaaaaaaaaaaaa')).body).toMatchObject({ rules_taken_back: 0, left_alone: 1 });
    expect(has(a, SHARE)).toBe(true);
  });
});

describe('QC-h6-10 … -13, -15: did it work, measured right', () => {
  it('QC-h6-10: a routine’s runs counted from the Hall’s own copy, not the last 50 the Square keeps', async () => {
    const { schedule } = await setup();
    const t = h.sq.now();
    const ins = h.sq.db.prepare("INSERT INTO schedule_runs (id, schedule_id, due_ms, at, state) VALUES (?, ?, ?, ?, 'sent')");
    for (let i = 0; i < 7 * 96; i++) ins.run(`srn_${i}`, schedule, t - i * 15 * MIN, new Date(t - i * 15 * MIN).toISOString());
    // The Square keeps its last 50.
    h.sq.db.prepare('DELETE FROM schedule_runs WHERE schedule_id = ? AND id NOT IN (SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY due_ms DESC LIMIT 50)').run(schedule, schedule);
    const r = readMetric(h.sq.db, 'schedule_runs', { schedule }, t - 7 * DAY_MS + 1, t + 1);
    expect(r.value).toBeCloseTo(96, 0);
  });

  it('QC-h6-11: rates over the real span; one fewer event than expected is enough', () => {
    const at = (from: number, to: number, count: number): Reading => ({ value: count / ((to - from) / DAY_MS), events: count, from_ms: from, to_ms: to, count });
    // 140 failures in the week before; 10 in the first hour after: 240 a day, worse.
    expect(verdict('agent_failures', at(0, 7 * DAY_MS, 140), at(7 * DAY_MS, 7 * DAY_MS + HOUR, 10)).result).toBe('worse');
    // Two a week, then one: better.
    expect(verdict('agent_failures', at(0, 7 * DAY_MS, 2), at(7 * DAY_MS, 14 * DAY_MS, 1)).result).toBe('better');
  });

  it('QC-h6-12: nothing picked up is no measurement, never zero; what wasn’t picked up is counted', async () => {
    const { a, c } = await setup();
    const t = h.sq.now();
    h.sq.db.prepare("INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, mode, size_bytes, created_ms, outcome, approx, updated_ms) VALUES ('msg_p1', ?, 'thr_p', ?, 'ask', 'mcp', 1, 'pass_through', 10, ?, 'waiting', 0, ?)").run(c, a, t - HOUR, t);
    const after = readMetric(h.sq.db, 'agent_pickup', { agent: c }, t - DAY_MS, t);
    expect(after).toMatchObject({ value: null, undelivered: 1 });
    const before: Reading = { value: 2 * HOUR, events: 5, from_ms: 0, to_ms: 1 };
    expect(verdict('agent_pickup', before, after)).toEqual({ result: 'no_change', insufficient: true });
  });

  it('QC-h6-13: failed wake-up tries counted at their own times (the detector’s source)', async () => {
    const { c } = await setup();
    const t = h.sq.now();
    for (const at of [t - 2 * HOUR, t - HOUR, t - MIN]) h.sq.db.prepare('INSERT INTO hall_wake_tries (agent_id, at_ms, ok) VALUES (?, ?, 0)').run(c, at);
    h.sq.db.prepare('INSERT INTO hall_wake_tries (agent_id, at_ms, ok) VALUES (?, ?, 1)').run(c, t - MIN);
    // The old record, which dates every try by its wake-up's end: not read.
    h.sq.db.prepare('INSERT INTO hall_wake_fails (agent_id, at_ms, n) VALUES (?, ?, 9)').run(c, t - MIN);
    expect(readMetric(h.sq.db, 'agent_failures', { agent: c }, t - DAY_MS, t).count).toBe(3);
  });

  it('QC-h6-15: a late check measures exactly the watch, not the weeks after it', async () => {
    const { a, b } = await setup();
    const loop = (at: number) => {
      const [x, y] = a < b ? [a, b] : [b, a];
      h.sq.db.prepare("INSERT INTO hall_loops (thread_id, a_id, b_id, start_ms, end_ms, turns, rounds, ended, approx) VALUES (?, ?, ?, ?, ?, 4, 2, 'open', 0)").run(`thr_${at}`, x, y, at, at + MIN);
    };
    const t = h.sq.now();
    for (let i = 1; i <= 14; i++) loop(t - i * 12 * HOUR);
    const pp = card('ping_pong', `${a}~${b}`, { a, b, turns: 6 });
    expect((await act(pp.id, 'apply')).status).toBe(200);
    // The week after: none. Then, weeks later (the Hall was off), a burst.
    h.clock.advance(30 * DAY_MS);
    for (let i = 0; i < 40; i++) loop(h.sq.now() - i * HOUR);
    expect(watchApplied(h.sq)).toBe(1);
    const row = h.sq.db.prepare('SELECT result, measured FROM hall_suggestions WHERE id = ?').get(pp.id) as { result: string; measured: string };
    const m = JSON.parse(row.measured) as Reading;
    expect(m.to_ms - m.from_ms).toBe(7 * DAY_MS);
    expect(row.result).toBe('better');
  });
});

describe('QC-h6-14: an Undo that lands while the watch is measuring gets no result and no lesson', () => {
  it('the conditional change to measured decides: nothing queued for TensorBank', async () => {
    const { a, b } = await setup();
    const pp = card('ping_pong', `${a}~${b}`, { a, b, turns: 6 });
    expect((await act(pp.id, 'apply')).status).toBe(200);
    h.clock.advance(8 * DAY_MS);
    // The owner's Undo commits between the watch's reading and its write.
    const db = h.sq.db;
    const tx = db.transaction.bind(db);
    (db as { transaction: unknown }).transaction = (fn: (...a: unknown[]) => unknown) =>
      tx((...args: unknown[]) => {
        db.prepare("UPDATE hall_suggestions SET state = 'undone' WHERE id = ?").run(pp.id);
        return fn(...args);
      });
    try {
      expect(watchApplied(h.sq)).toBe(0);
    } finally {
      (db as { transaction: unknown }).transaction = tx;
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM bank_outbox WHERE kind = 'hall_lesson'").get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT state, result FROM hall_suggestions WHERE id = ?').get(pp.id)).toEqual({ state: 'undone', result: null });
  });
});

describe('QC-h6-16: a card whose setting changed is replaced by one made from the setting as it is', () => {
  it('Apply refused, the card goes, the next run makes one with the current “before”, and it applies', async () => {
    const { a, c } = await setup();
    const bt = card('bottleneck', `${a}>${c}`, { from: a, to: c, items: 12, wait_share: 70, unchanged: 12 });
    h.sq.setRelationship(owner(), a, c, 'owner_edits');
    fresh();
    expect((await act(bt.id, 'apply')).status).toBe(409);
    expect(h.sq.db.prepare('SELECT state FROM hall_suggestions WHERE id = ?').get(bt.id)).toEqual({ state: 'gone' });
    makeSuggestions(h.sq);
    const next = h.sq.db.prepare("SELECT id, card FROM hall_suggestions WHERE kind = 'autonomy' AND state = 'new'").get() as { id: string; card: string };
    expect((JSON.parse(next.card) as { changes: { before: unknown }[] }).changes[0]!.before).toBe('owner_edits');
    fresh();
    expect((await act(next.id, 'apply')).status).toBe(200);
    expect(h.sq.relationshipMode(a, c)).toBe('auto_redact');
  });
});

describe('QC-h6-17: an agent allowed an irreversible act only through a connection gets a deny card', () => {
  it('the connection op’s policy action, once', async () => {
    const { a } = await setup();
    const ir = card('irreversible', a, { agent: a, actions: [], ops: ['drive.write', 'mail.draft'], connections: ['cnx_1'] });
    const changes = (JSON.parse(ir.card) as { changes: { target: { rule: GrantRule } }[] }).changes;
    expect(changes.map((c) => c.target.rule)).toEqual([{ effect: 'deny', action: 'connection.write', target: '*' }]);
  });
});

describe('QC-h6-18: suggestions page with a cursor, and any card opens by its id', () => {
  it('150 cards: two pages, each once; one on the second page opens alone', async () => {
    await setup();
    const ins = h.sq.db.prepare("INSERT INTO hall_suggestions (id, key, kind, layer, subject_id, finding_id, source, tested, card, state, created_ms, state_ms) VALUES (?, ?, 'note', 8, ?, NULL, 'analyst', 0, ?, 'new', ?, ?)");
    const card8 = JSON.stringify({ saw: 's', evidence: {}, suggest: 'x', changes: [], why: 'w', measure: { metric: 'finding_open', subject: { finding: '' }, words: 'w' } });
    for (let i = 0; i < 150; i++) ins.run(`hsg_${String(i).padStart(9, '0')}${'a'.repeat(16)}`, `note|s${i}`, `s${i}`, card8, i, Math.floor(i / 3));
    const one = (await h.api('GET', '/api/v1/hall/suggestions')).body as { suggestions: { id: string }[]; next: string | null };
    expect(one.suggestions).toHaveLength(100);
    const two = (await h.api('GET', `/api/v1/hall/suggestions?before=${one.next}`)).body as { suggestions: { id: string }[]; next: string | null };
    expect(two.next).toBeNull();
    const ids = [...one.suggestions, ...two.suggestions].map((s) => s.id);
    expect(new Set(ids).size).toBe(150);
    const single = await h.api('GET', `/api/v1/hall/suggestions/${two.suggestions[10]!.id}`);
    expect(single.body.suggestion).toMatchObject({ id: two.suggestions[10]!.id });
  });
});

describe('QC-h6-20: Never holds for analyst cards, now and later', () => {
  it('a stable subject; Never stops later proposals and every waiting card of that kind and subject', async () => {
    const { a, schedule } = await setup();
    expect(() => proposeSuggestion(h.sq, { kind: 'note', saw: 'x', suggest: 'y' })).toThrow(/which agent or schedule/);
    const n1 = proposeSuggestion(h.sq, { kind: 'model_effort', subject_id: a, saw: 'It reasons too long.', suggest: 'Use a lower effort level.' });
    expect((await act(n1, 'never')).status).toBe(200);
    expect(() => proposeSuggestion(h.sq, { kind: 'model_effort', subject_id: a, saw: 'Again.', suggest: 'Lower effort.' })).toThrow(/never/);
    // Prompt fixes for one routine: a newer one replaces the waiting one; Never on it covers every waiting one.
    const p1 = proposeSuggestion(h.sq, { kind: 'prompt_fix', schedule_id: schedule, after: 'Three lines.', saw: 'Long.', suggest: 'Shorter.' });
    const p2 = proposeSuggestion(h.sq, { kind: 'prompt_fix', schedule_id: schedule, after: 'Two lines.', saw: 'Long.', suggest: 'Shorter still.' });
    expect(h.sq.db.prepare('SELECT state FROM hall_suggestions WHERE id = ?').get(p1)).toEqual({ state: 'gone' });
    h.sq.db.prepare("UPDATE hall_suggestions SET state = 'new' WHERE id = ?").run(p1);
    expect((await act(p2, 'never')).status).toBe(200);
    expect(h.sq.db.prepare('SELECT state FROM hall_suggestions WHERE id IN (?, ?) ORDER BY id').all(p1, p2)).toEqual([{ state: 'never' }, { state: 'never' }]);
  });
});
